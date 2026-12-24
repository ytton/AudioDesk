//! 软件自身的更新：检查 GitHub Releases 上的 latest.json，下载安装包，校验签名后交给安装程序。
//!
//! 引擎（audio.cpp）的更新在 `engine.rs`，和这里无关。

use crate::error::{CmdResult, CommandError};
use crate::{mirrors, paths, AppState};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(12);
/// 这么久没收到数据就换下一个地址
const STALL_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Default)]
pub struct AppUpdateState {
    /// 查到的新版，以及已经下载并通过校验的安装包
    pending: Mutex<Option<(Update, Option<Vec<u8>>)>>,
    /// 这次启动是更新后的重启：更新前的版本号
    updated_from: Mutex<Option<String>>,
}

impl AppUpdateState {
    /// 启动时调用一次；返回这次启动是否是更新后的重启
    pub fn note_restart(&self, current: &str) -> bool {
        let previous = take_marker(current);
        let updated = previous.is_some();
        *self.updated_from.lock().unwrap() = previous;
        updated
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    version: String,
    current_version: String,
    notes: String,
    published_at: Option<String>,
    downloaded: bool,
}

fn info(update: &Update, downloaded: bool) -> AppUpdateInfo {
    AppUpdateInfo {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone().unwrap_or_default(),
        published_at: update.raw_json.get("pub_date").and_then(|v| v.as_str()).map(str::to_string),
        downloaded,
    }
}

fn failed(message: impl Into<String>, operation: &str) -> CommandError {
    CommandError::operational("app_update", message, operation)
}

/// 常见的失败换成用户看得懂的话，其余保留原文便于排查
fn explain(error: Error) -> String {
    match error {
        Error::ReleaseNotFound => "发布页上还没有更新信息".into(),
        Error::Reqwest(e) if e.is_timeout() || e.is_connect() => "网络连接超时或被拒绝，请检查网络后重试".into(),
        Error::Minisign(_) | Error::Base64(_) | Error::SignatureUtf8(_) | Error::MissingSignedVersion | Error::SignedVersionMismatch { .. } => {
            "安装包没有通过校验，已丢弃".into()
        }
        other => other.to_string(),
    }
}

/// 三段数字版本号，用来在多个地址的结果里挑最新的
fn version_key(version: &str) -> (u64, u64, u64) {
    let core = version.trim_start_matches('v').split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.').map(|part| part.parse().unwrap_or(0));
    (parts.next().unwrap_or(0), parts.next().unwrap_or(0), parts.next().unwrap_or(0))
}

fn endpoints(app: &AppHandle) -> Vec<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("endpoints"))
        .and_then(|list| list.as_array())
        .map(|list| list.iter().filter_map(|url| url.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

async fn check_one(app: &AppHandle, endpoint: String) -> Result<Option<Update>, String> {
    let url = endpoint.parse().map_err(|e| format!("{endpoint}：{e}"))?;
    let hook = app.clone();
    app.updater_builder()
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| client.connect_timeout(CONNECT_TIMEOUT).read_timeout(STALL_TIMEOUT))
        // 安装程序启动前由插件调用，随后进程直接退出，不会再走 RunEvent::ExitRequested
        .on_before_exit(move || shut_down(&hook))
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(explain)
}

/// 同时问官方地址和镜像，取最新的结果：镜像可能缓存着旧的 latest.json，单问一个会误报「已是最新」。
#[tauri::command]
pub async fn check_app_update(app: AppHandle, state: State<'_, AppUpdateState>) -> CmdResult<Option<AppUpdateInfo>> {
    let prefer_mirror = app.state::<AppState>().settings.lock().unwrap().prefer_china_mirror;
    let urls: Vec<String> = endpoints(&app)
        .iter()
        .flat_map(|url| mirrors::candidate_download_urls(url, prefer_mirror))
        .collect();
    let results = futures_util::future::join_all(urls.into_iter().map(|url| check_one(&app, url))).await;
    if !results.iter().any(Result::is_ok) {
        let reason = results.into_iter().find_map(Result::err).unwrap_or_else(|| "没有可用的更新地址".into());
        return Err(failed(format!("检查更新失败：{reason}"), "check_app_update"));
    }
    let newest = results
        .into_iter()
        .filter_map(|result| result.ok().flatten())
        .max_by_key(|update| version_key(&update.version));

    let mut pending = state.pending.lock().unwrap();
    let Some(update) = newest else {
        *pending = None;
        return Ok(None);
    };
    // 同一版已经下载好就留着，不用重下
    if let Some((old, Some(_))) = pending.as_ref() {
        if old.version == update.version {
            return Ok(Some(info(old, true)));
        }
    }
    let result = info(&update, false);
    *pending = Some((update, None));
    Ok(Some(result))
}

#[tauri::command]
pub async fn download_app_update(app: AppHandle, state: State<'_, AppUpdateState>) -> CmdResult<()> {
    let update = match state.pending.lock().unwrap().as_ref() {
        Some((_, Some(_))) => return Ok(()),
        Some((update, None)) => update.clone(),
        None => return Err(failed("请先检查更新", "download_app_update")),
    };
    let prefer_mirror = app.state::<AppState>().settings.lock().unwrap().prefer_china_mirror;
    let mut last_error = String::new();
    for url in mirrors::candidate_download_urls(update.download_url.as_str(), prefer_mirror) {
        let mut attempt = update.clone();
        attempt.download_url = match url.parse() {
            Ok(parsed) => parsed,
            Err(_) => continue,
        };
        // 检查用的是总时长限制；下载只看有没有卡住（read_timeout）
        attempt.timeout = None;
        let mut received = 0u64;
        let mut reported = 0u64;
        let progress = app.clone();
        let result = attempt
            .download(
                move |chunk, total| {
                    received += chunk as u64;
                    let total = total.unwrap_or(0);
                    if received - reported >= 64 * 1024 || received == total {
                        reported = received;
                        let _ = progress.emit("app-update-progress", serde_json::json!({ "received": received, "total": total }));
                    }
                },
                || {},
            )
            .await;
        match result {
            // download 内部已校验签名，镜像给的内容不对会在这里报错并换下一个地址
            Ok(bytes) => {
                let mut pending = state.pending.lock().unwrap();
                if pending.as_ref().is_some_and(|(current, _)| current.version == update.version) {
                    *pending = Some((update, Some(bytes)));
                }
                return Ok(());
            }
            Err(err) => last_error = explain(err),
        }
    }
    Err(failed(format!("下载更新失败：{last_error}"), "download_app_update"))
}

/// 启动安装程序并退出本进程，装好后由安装程序重新打开软件。
#[tauri::command]
pub async fn install_app_update(app: AppHandle, state: State<'_, AppUpdateState>) -> CmdResult<()> {
    if app.state::<AppState>().lora_train.is_running() {
        return Err(failed("LoRA 训练还在进行，结束后再更新", "install_app_update"));
    }
    let (update, bytes) = match state.pending.lock().unwrap().as_ref() {
        Some((update, Some(bytes))) => (update.clone(), bytes.clone()),
        _ => return Err(failed("更新还没有下载完成", "install_app_update")),
    };
    let marker = marker_path();
    let _ = std::fs::write(&marker, &update.current_version);
    // 成功时不会返回：进程已经退出
    let result = update.install(bytes);
    let _ = std::fs::remove_file(&marker);
    app.state::<AppState>().exiting.store(false, Ordering::Relaxed);
    result.map_err(|e| failed(format!("无法启动安装程序：{e}"), "install_app_update"))
}

/// 更新后第一次启动时返回更新前的版本号，只返回一次
#[tauri::command]
pub fn take_app_updated_from(state: State<'_, AppUpdateState>) -> Option<String> {
    state.updated_from.lock().unwrap().take()
}

fn shut_down(app: &AppHandle) {
    let state = app.state::<AppState>();
    state.exiting.store(true, Ordering::Relaxed);
    state.mcp_tunnel.stop_now();
    state.local_llm.stop(None);
    let _ = state.service.stop(app);
    app.cleanup_before_exit();
}

fn marker_path() -> PathBuf {
    paths::default_app_data().join("updated-from")
}

/// 读取并清除更新标记。安装被取消时版本没变，不算更新过。
fn take_marker(current: &str) -> Option<String> {
    let path = marker_path();
    let previous = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    let previous = previous.trim().to_string();
    (!previous.is_empty() && previous != current).then_some(previous)
}

#[cfg(test)]
mod tests {
    use super::version_key;

    #[test]
    fn picks_the_newest_version_numerically() {
        assert!(version_key("0.10.0") > version_key("0.9.9"));
        assert!(version_key("v1.0.0") > version_key("0.99.99"));
        assert_eq!(version_key("0.2.1-beta.1"), (0, 2, 1));
        assert_eq!(version_key("not a version"), (0, 0, 0));
    }
}
