//! 手动开启的临时 HTTPS MCP 连接。独立监听器只接受本次私密路径，
//! 不复用本机 MCP 的回环免密规则；停止后私密路径与隧道一起销毁。
use crate::mcp::{self, AppBridge};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

const EVENT: &str = "mcp-tunnel-status";
const RELEASE_API: &str = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
const MAX_DOWNLOAD: u64 = 120 * 1024 * 1024;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub phase: TunnelPhase,
    pub url: Option<String>,
    pub error: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    #[serde(skip)]
    generation: u64,
}

#[derive(Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TunnelPhase {
    #[default]
    Stopped,
    Downloading,
    Starting,
    Running,
    Failed,
}

#[derive(Default)]
pub struct McpTunnelState {
    status: Arc<Mutex<TunnelStatus>>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl McpTunnelState {
    pub fn status(&self) -> TunnelStatus {
        self.status.lock().unwrap().clone()
    }

    pub fn start(&self, app: &AppHandle, bridge: AppBridge, directory: PathBuf) -> TunnelStatus {
        let mut task = self.task.lock().unwrap();
        if task.as_ref().is_some_and(|task| !task.is_finished()) {
            return self.status();
        }
        let generation = {
            let mut status = self.status.lock().unwrap();
            let generation = status.generation + 1;
            *status = TunnelStatus {
                phase: TunnelPhase::Starting,
                generation,
                ..Default::default()
            };
            let _ = app.emit(EVENT, status.clone());
            generation
        };
        let shared = self.status.clone();
        let app = app.clone();
        *task = Some(spawn_worker(async move {
            if let Err(error) = run(&app, &shared, generation, bridge, &directory).await {
                update(&app, &shared, generation, |status| {
                    status.phase = TunnelPhase::Failed;
                    status.url = None;
                    status.error = Some(error);
                });
            }
        }));
        self.status()
    }

    pub fn stop(&self, app: &AppHandle) -> TunnelStatus {
        self.stop_now();
        let status = self.status();
        let _ = app.emit(EVENT, status.clone());
        status
    }

    pub fn stop_now(&self) {
        let mut task = self.task.lock().unwrap();
        let mut status = self.status.lock().unwrap();
        let generation = status.generation + 1;
        *status = TunnelStatus {
            generation,
            ..Default::default()
        };
        if let Some(task) = task.take() {
            task.abort();
        }
    }
}

impl Drop for McpTunnelState {
    fn drop(&mut self) {
        self.stop_now();
    }
}

// 同步 IPC 命令运行在没有 Tokio 上下文的 UI 线程；从 Tauri 持有的运行时调度。
fn spawn_worker(
    work: impl std::future::Future<Output = ()> + Send + 'static,
) -> tokio::task::JoinHandle<()> {
    tauri::async_runtime::handle().inner().spawn(work)
}

fn update(
    app: &AppHandle,
    shared: &Mutex<TunnelStatus>,
    generation: u64,
    change: impl FnOnce(&mut TunnelStatus),
) {
    let mut status = shared.lock().unwrap();
    if status.generation != generation {
        return;
    }
    change(&mut status);
    let _ = app.emit(EVENT, status.clone());
}

#[derive(Deserialize)]
struct Release {
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
    digest: Option<String>,
    size: u64,
}

fn asset_name() -> Result<&'static str, String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Ok("cloudflared-windows-amd64.exe"),
        ("windows", "aarch64") => Ok("cloudflared-windows-arm64.exe"),
        _ => Err("临时 HTTPS 连接目前支持 Windows 64 位系统".into()),
    }
}

async fn ensure_cloudflared(
    directory: &Path,
    on_progress: impl Fn(u64, Option<u64>),
) -> Result<PathBuf, String> {
    let executable = directory.join("cloudflared.exe");
    if executable.is_file() {
        return Ok(executable);
    }
    let client = reqwest::Client::builder()
        .user_agent("AudioDesk")
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(240))
        .build()
        .map_err(|e| format!("无法创建下载连接：{e}"))?;
    on_progress(0, None);
    let release: Release = client
        .get(RELEASE_API)
        .send()
        .await
        .map_err(|e| format!("无法获取 Cloudflare 官方组件：{e}"))?
        .error_for_status()
        .map_err(|e| format!("获取 Cloudflare 发布信息失败：{e}"))?
        .json()
        .await
        .map_err(|e| format!("Cloudflare 发布信息无法解析：{e}"))?;
    let name = asset_name()?;
    let asset = release
        .assets
        .into_iter()
        .find(|asset| asset.name == name)
        .ok_or("Cloudflare 正式版没有适用于当前系统的组件")?;
    let expected = asset
        .digest
        .as_deref()
        .and_then(|value| value.strip_prefix("sha256:"))
        .filter(|value| value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or("Cloudflare 发布信息缺少有效 SHA-256 校验值")?;
    if !asset
        .browser_download_url
        .starts_with("https://github.com/cloudflare/cloudflared/releases/download/")
        || asset.size == 0
        || asset.size > MAX_DOWNLOAD
    {
        return Err("Cloudflare 组件下载地址或大小无效".into());
    }
    tokio::fs::create_dir_all(directory)
        .await
        .map_err(|e| format!("无法创建组件目录：{e}"))?;
    // 完整下载并校验后才写入正式文件；取消和失败不会留下可执行的半成品。
    let response = client
        .get(&asset.browser_download_url)
        .send()
        .await
        .map_err(|e| format!("下载 Cloudflare 组件失败：{e}"))?
        .error_for_status()
        .map_err(|e| format!("下载 Cloudflare 组件失败：{e}"))?;
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::with_capacity(asset.size as usize);
    let mut last_progress = std::time::Instant::now();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Cloudflare 组件下载中断：{e}"))?;
        if bytes.len() as u64 + chunk.len() as u64 > asset.size {
            return Err("Cloudflare 组件大小与发布信息不符".into());
        }
        bytes.extend_from_slice(&chunk);
        if last_progress.elapsed() >= Duration::from_millis(200) || bytes.len() as u64 == asset.size
        {
            on_progress(bytes.len() as u64, Some(asset.size));
            last_progress = std::time::Instant::now();
        }
    }
    verify_download(&bytes, asset.size, expected)?;
    let pending = directory.join("cloudflared.download");
    let mut file = tokio::fs::File::create(&pending)
        .await
        .map_err(|e| format!("无法保存组件：{e}"))?;
    file.write_all(&bytes)
        .await
        .map_err(|e| format!("无法保存组件：{e}"))?;
    file.flush()
        .await
        .map_err(|e| format!("无法保存组件：{e}"))?;
    drop(file);
    tokio::fs::rename(&pending, &executable)
        .await
        .map_err(|e| format!("无法安装 Cloudflare 组件：{e}"))?;
    Ok(executable)
}

fn verify_download(bytes: &[u8], size: u64, digest: &str) -> Result<(), String> {
    if bytes.len() as u64 != size
        || format!("{:x}", Sha256::digest(bytes)) != digest.to_ascii_lowercase()
    {
        return Err("Cloudflare 组件 SHA-256 或大小校验失败，请重新生成连接".into());
    }
    Ok(())
}

// cloudflared 的表格、日志中都可能包含地址；只接受严格匹配的随机 HTTPS 主机。
fn tunnel_origin(line: &str) -> Option<String> {
    line.split_whitespace().find_map(|word| {
        let host = word
            .strip_prefix("https://")?
            .strip_suffix(".trycloudflare.com")?;
        if host.is_empty()
            || host.starts_with('-')
            || host.ends_with('-')
            || !host
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        {
            return None;
        }
        Some(word.to_string())
    })
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);
impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn run(
    app: &AppHandle,
    shared: &Mutex<TunnelStatus>,
    generation: u64,
    bridge: AppBridge,
    directory: &Path,
) -> Result<(), String> {
    let executable = ensure_cloudflared(directory, |downloaded, total| {
        update(app, shared, generation, |status| {
            status.phase = TunnelPhase::Downloading;
            status.downloaded_bytes = downloaded;
            status.total_bytes = total;
        });
    })
    .await?;
    update(app, shared, generation, |status| {
        status.phase = TunnelPhase::Starting
    });
    serve_tunnel(&executable, bridge, |url| {
        update(app, shared, generation, |status| {
            status.phase = TunnelPhase::Running;
            status.url = Some(url);
        });
    })
    .await
}

async fn serve_tunnel<B: mcp::Bridge>(
    executable: &Path,
    bridge: B,
    on_ready: impl FnOnce(String),
) -> Result<(), String> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("无法启动临时 MCP 入口：{e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let secret = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let path = format!("/mcp/{secret}");
    let router = mcp::private_router(bridge, &path);
    let mut origin_task = AbortOnDrop(tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    }));
    let mut command = Command::new(executable);
    command
        .args([
            "tunnel",
            "--no-autoupdate",
            "--config",
            "NUL",
            "--url",
            &format!("http://127.0.0.1:{port}"),
            "--protocol",
            "http2",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // 静默启动，不弹出控制台。
    let mut child = command
        .spawn()
        .map_err(|e| format!("无法启动 Cloudflare 隧道：{e}"))?;
    let mut lines = BufReader::new(child.stderr.take().ok_or("无法读取隧道状态")?).lines();
    let startup = async {
        let mut recent = std::collections::VecDeque::new();
        loop {
            let line = lines
                .next_line()
                .await
                .map_err(|e| format!("读取隧道状态失败：{e}"))?;
            let Some(line) = line else {
                return Err(format!(
                    "Cloudflare 隧道在分配地址前退出：{}",
                    recent.into_iter().collect::<Vec<_>>().join("\n")
                ));
            };
            if let Some(origin) = tunnel_origin(&line) {
                return Ok::<_, String>(origin);
            }
            recent.push_back(line.chars().take(500).collect::<String>());
            if recent.len() > 5 {
                recent.pop_front();
            }
        }
    };
    let origin = tokio::time::timeout(Duration::from_secs(90), startup)
        .await
        .map_err(|_| "生成临时地址超时，请检查网络连接后重试".to_string())??;
    let url = format!("{origin}{path}");
    // 经过公网执行一次 initialize，确认拿到的是 AudioDesk，而非仅拿到域名。
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| format!("无法检查远程连接：{e}"))?;
    let check = async {
        loop {
            let response = client
                .post(&url)
                .header("accept", "application/json, text/event-stream")
                .json(
                    &serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize",
                    "params":{"protocolVersion":"2025-06-18","capabilities":{},
                    "clientInfo":{"name":"AudioDesk connection check","version":"1"}}}),
                )
                .send()
                .await;
            if let Ok(response) = response {
                if response.status().is_success() {
                    if let Ok(value) = response.json::<serde_json::Value>().await {
                        if value
                            .pointer("/result/serverInfo/name")
                            .and_then(|v| v.as_str())
                            == Some("audiodesk")
                        {
                            return;
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    };
    // 验证期间持续读取日志，防止重连日志填满子进程管道。
    let drain = async { while let Ok(Some(_)) = lines.next_line().await {} };
    tokio::pin!(drain);
    tokio::select! {
        _ = &mut drain => return Err("Cloudflare 隧道在验证期间退出，请重新生成连接".into()),
        result = tokio::time::timeout(Duration::from_secs(75), check) => {
            result.map_err(|_| "地址已分配，但公网 MCP 检查未通过，请检查网络后重试".to_string())?;
        }
    }
    on_ready(url);
    tokio::select! {
        _ = &mut drain => Err("Cloudflare 隧道连接已结束，请重新生成地址".into()),
        result = child.wait() => Err(format!("Cloudflare 隧道已退出（{}），请重新生成地址", result.map(|s| s.to_string()).unwrap_or_else(|e| e.to_string()))),
        _ = &mut origin_task.0 => Err("临时 MCP 入口已停止，请重新生成地址".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_only_cloudflare_https_origins() {
        assert_eq!(
            tunnel_origin("INF | https://hello-world.trycloudflare.com |"),
            Some("https://hello-world.trycloudflare.com".into())
        );
        for line in [
            "http://hello.trycloudflare.com",
            "https://trycloudflare.com",
            "https://hello.trycloudflare.com.evil.test",
            "https://hello.trycloudflare.com/mcp",
            "https://user@hello.trycloudflare.com",
            "https://-hello.trycloudflare.com",
        ] {
            assert!(tunnel_origin(line).is_none(), "{line}");
        }
    }

    #[test]
    fn rejects_corrupt_or_incomplete_component() {
        let bytes = b"official component fixture";
        let digest = format!("{:x}", Sha256::digest(bytes));
        assert!(verify_download(bytes, bytes.len() as u64, &digest).is_ok());
        assert!(verify_download(bytes, 1, &digest).is_err());
        assert!(verify_download(b"modified", 8, &digest).is_err());
    }

    #[tokio::test]
    async fn stopping_cancels_the_worker_and_clears_the_private_url() {
        let state = McpTunnelState::default();
        *state.status.lock().unwrap() = TunnelStatus {
            phase: TunnelPhase::Running,
            url: Some("private".into()),
            ..Default::default()
        };
        let task = tokio::spawn(std::future::pending::<()>());
        let aborted = task.abort_handle();
        *state.task.lock().unwrap() = Some(task);
        state.stop_now();
        tokio::task::yield_now().await;
        assert!(aborted.is_finished());
        assert_eq!(state.status().phase as u8, TunnelPhase::Stopped as u8);
        assert!(state.status().url.is_none());
    }

    #[test]
    fn plain_command_thread_can_start_and_stop_the_worker() {
        std::thread::spawn(|| {
            assert!(tokio::runtime::Handle::try_current().is_err());
            let state = McpTunnelState::default();
            let (started_tx, started_rx) = std::sync::mpsc::channel();
            let (stopped_tx, stopped_rx) = std::sync::mpsc::channel();
            struct NotifyOnDrop(std::sync::mpsc::Sender<()>);
            impl Drop for NotifyOnDrop {
                fn drop(&mut self) {
                    let _ = self.0.send(());
                }
            }
            *state.task.lock().unwrap() = Some(spawn_worker(async move {
                let _on_drop = NotifyOnDrop(stopped_tx);
                tokio::time::sleep(Duration::from_millis(1)).await;
                started_tx.send(()).unwrap();
                std::future::pending::<()>().await;
            }));
            started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            state.stop_now();
            stopped_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(state.status().url.is_none());
            assert!(state.task.lock().unwrap().is_none());
        })
        .join()
        .unwrap();
    }

    #[derive(Clone)]
    struct TestBridge;

    impl mcp::Bridge for TestBridge {
        async fn perform(&self, _: &str, _: &str, _: serde_json::Value) -> mcp::BridgeResult {
            mcp::BridgeResult {
                ok: true,
                value: Some(serde_json::json!([])),
                error: None,
            }
        }
    }

    #[tokio::test]
    #[ignore = "需要从 GitHub 下载 Cloudflare 官方组件"]
    async fn live_download_and_reuse_official_component() {
        let directory = tempfile::tempdir().unwrap();
        let progress = Mutex::new((0, None));
        let executable = ensure_cloudflared(directory.path(), |downloaded, total| {
            *progress.lock().unwrap() = (downloaded, total);
        })
        .await
        .unwrap();
        let (downloaded, total) = *progress.lock().unwrap();
        assert!(downloaded > 0);
        assert_eq!(Some(downloaded), total);
        let output = Command::new(&executable)
            .arg("--version")
            .output()
            .await
            .unwrap();
        assert!(output.status.success());
        assert!(String::from_utf8_lossy(&output.stdout).contains("cloudflared version"));
        let cached = ensure_cloudflared(directory.path(), |_, _| {
            panic!("installed component must be reused without downloading");
        })
        .await
        .unwrap();
        assert_eq!(cached, executable);
    }

    #[tokio::test]
    #[ignore = "需要 Cloudflare 官方组件和外网连接"]
    async fn live_cloudflare_connection_and_shutdown() {
        let executable = PathBuf::from(
            std::env::var("AUDIODESK_TEST_CLOUDFLARED").expect("set AUDIODESK_TEST_CLOUDFLARED"),
        );
        let (tx, rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            serve_tunnel(&executable, TestBridge, |url| {
                let _ = tx.send(url);
            })
            .await
        });
        let url = match tokio::time::timeout(Duration::from_secs(180), rx).await {
            Ok(Ok(url)) => url,
            Ok(Err(_)) => panic!("tunnel worker exited before readiness: {:?}", task.await),
            Err(_) => {
                task.abort();
                panic!("tunnel timeout");
            }
        };
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap();
        let body = serde_json::json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        let response = client.post(&url).json(&body).send().await.unwrap();
        assert!(response.status().is_success());
        assert_eq!(
            response.json::<serde_json::Value>().await.unwrap()["result"]["tools"],
            serde_json::json!([])
        );
        let unprotected_url = url.rsplit_once('/').unwrap().0;
        let response = client
            .post(unprotected_url)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);
        task.abort();
        let _ = task.await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        if let Ok(response) = client.post(&url).json(&body).send().await {
            assert!(
                !response.status().is_success(),
                "stopped tunnel must not dispatch requests"
            );
        }
    }
}
