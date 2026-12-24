mod ai;
mod app_update;
mod autostart;
mod downloader;
mod engine;
mod mcp;
mod mcp_tunnel;
mod model_import;
mod music_style;
mod resolve_bridge;
mod error;
mod files;
mod gguf;
mod hardware;
mod job;
mod local_llm;
mod lora_train;
mod loras;
mod mirrors;
mod paths;
mod proxy;
mod service;
mod settings;
mod voice_card;
mod voice_package;
mod voice_takes;
mod voices;

use crate::error::{CmdResult, CommandError};
use crate::proxy::ProxyRequest;
use crate::service::{ServiceState, ServiceStatus};
use crate::settings::Settings;
use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::window::Color;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
async fn recognize_music_style(models_root: String, audio_path: String) -> CmdResult<music_style::MusicStyleAnalysis> {
    tauri::async_runtime::spawn_blocking(move || music_style::recognize(&models_root, &audio_path))
        .await
        .map_err(|err| CommandError::fault("join", format!("曲风识别任务异常退出：{err}"), "recognize_music_style"))?
}

#[tauri::command]
fn list_loras(state: State<AppState>) -> CmdResult<loras::LoraInventory> {
    let root = current_settings(&state).paths.models_root;
    loras::list_loras(&root)
}

#[tauri::command]
fn import_lora(
    state: State<AppState>,
    source: String,
    name: Option<String>,
    role: Option<String>,
) -> CmdResult<loras::LoraEntry> {
    let root = current_settings(&state).paths.models_root;
    loras::import_lora(&root, &source, name.as_deref(), role.as_deref())
}

#[tauri::command]
fn delete_lora(state: State<AppState>, path: String) -> CmdResult<()> {
    let root = current_settings(&state).paths.models_root;
    loras::delete_lora(&root, &path)
}

#[tauri::command]
fn open_lora_dir(state: State<AppState>) -> CmdResult<String> {
    let root = current_settings(&state).paths.models_root;
    let dir = loras::loras_dir(&root);
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.display().to_string();
    files::open_in_explorer(&path)?;
    Ok(path)
}

#[tauri::command]
fn lora_train_env_status(state: State<AppState>) -> lora_train::LoraTrainEnvStatus {
    let settings = current_settings(&state);
    lora_train::env_status(&settings.paths.models_root, &lora_cuda_hints(&settings))
}

/// 已安装的引擎与内置本地模型都可能自带 CUDA 运行库，训练器可以直接借用。
fn lora_cuda_hints(settings: &Settings) -> Vec<std::path::PathBuf> {
    let mut dirs = vec![
        std::path::PathBuf::from(&settings.engine.active_version_dir),
        local_llm::runtime_dir(settings),
    ];
    dirs.extend(engine::discover_installs(&settings.engine.install_root).into_iter().map(|p| p.path.into()));
    dirs
}

#[tauri::command]
async fn lora_train_install_cuda(app: AppHandle, state: State<'_, AppState>) -> CmdResult<String> {
    let settings = current_settings(&state);
    lora_train::install_cuda_runtime(app, &settings.paths.models_root, settings.prefer_china_mirror).await
}

#[tauri::command]
fn lora_train_scan_dataset(dir: String) -> CmdResult<Vec<lora_train::DatasetTrack>> {
    lora_train::scan_dataset(&dir)
}

#[tauri::command]
fn lora_train_save_sidecar(
    audio_path: String,
    style: String,
    lyrics: String,
    instrumental: bool,
    genre: Option<String>,
    bpm: Option<String>,
    key: Option<String>,
    signature: Option<String>,
) -> CmdResult<()> {
    lora_train::save_sidecar(
        &audio_path,
        &lora_train::SidecarPayload {
            style,
            genre: genre.unwrap_or_default(),
            bpm: bpm.unwrap_or_default(),
            key: key.unwrap_or_default(),
            signature: signature.unwrap_or_default(),
            lyrics,
            instrumental,
        },
    )
}

#[tauri::command]
fn lora_train_start(
    app: AppHandle,
    state: State<AppState>,
    request: lora_train::LoraTrainRequest,
) -> CmdResult<lora_train::LoraTrainSnapshot> {
    let settings = current_settings(&state);
    let hints = lora_cuda_hints(&settings);
    state.lora_train.start(app, settings.paths.models_root, &hints, request)
}

#[tauri::command]
fn lora_train_cancel(state: State<AppState>) -> lora_train::LoraTrainSnapshot {
    state.lora_train.cancel();
    state.lora_train.snapshot()
}

#[tauri::command]
fn lora_train_status(state: State<AppState>) -> lora_train::LoraTrainSnapshot {
    state.lora_train.snapshot()
}

#[tauri::command]
fn lora_train_adopt_checkpoint(
    state: State<AppState>,
    run_dir: String,
    step: u32,
    display_name: String,
    trigger: String,
) -> CmdResult<loras::LoraPair> {
    let root = current_settings(&state).paths.models_root;
    lora_train::adopt_checkpoint(&root, &run_dir, step, &display_name, &trigger)
}

#[tauri::command]
fn lora_train_delete_run(state: State<AppState>, run_dir: String) -> CmdResult<()> {
    let root = current_settings(&state).paths.models_root;
    if state.lora_train.is_running() {
        return Err(CommandError::operational("busy", "训练进行中，请先停止再删除记录", "lora_train_delete_run"));
    }
    lora_train::delete_run(&root, &run_dir)
}

pub struct AppState {
    pub settings: Mutex<Settings>,
    pub service: ServiceState,
    pub probe: Mutex<Option<engine::EngineProbe>>,
    pub cancel_engine: Mutex<Option<Arc<AtomicBool>>>,
    pub cancel_ai: Mutex<Option<Arc<AtomicBool>>>,
    pub downloads: Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>,
    pub mcp: mcp::McpState,
    pub mcp_tunnel: mcp_tunnel::McpTunnelState,
    pub lora_train: lora_train::LoraTrainManager,
    pub local_llm: Arc<local_llm::LocalLlmState>,
    pub exiting: AtomicBool,
    pub tray_ok: AtomicBool,
}

fn current_settings(state: &AppState) -> Settings {
    state.settings.lock().unwrap().clone()
}

fn persist_settings(state: &AppState, next: Settings) -> CmdResult<Settings> {
    persist_settings_maybe(state, next, false)
}

fn persist_settings_maybe(state: &AppState, mut next: Settings, recover: bool) -> CmdResult<Settings> {
    next.runtime.idle_unload = "immediate".into();
    next.runtime.lazy_load = true;
    let warning = state.settings.lock().unwrap().config_warning.clone();
    if warning.is_some() && !recover {
        next.config_warning = warning;
        *state.settings.lock().unwrap() = next.clone();
        return Ok(next);
    }
    next.config_warning = None;
    settings::save(&next)?;
    *state.settings.lock().unwrap() = next.clone();
    Ok(next)
}

fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn probe_from_settings(settings: &Settings) -> Option<engine::EngineProbe> {
    if settings.engine.active_version_dir.is_empty() {
        return None;
    }
    engine::probe_install(&settings.engine.active_version_dir).ok()
}

fn paths_match_win(a: &str, b: &str) -> bool {
    let norm = |p: &str| {
        p.replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    };
    !a.is_empty() && !b.is_empty() && norm(a) == norm(b)
}

async fn sync_models_root(host: &str, port: u16, path: &str) -> CmdResult<serde_json::Value> {
    proxy::json_call(
        host,
        port,
        ProxyRequest {
            method: "POST".into(),
            path: "/v1/ui/models-root".into(),
            body: Some(serde_json::json!({ "path": path })),
            timeout_ms: Some(10_000),
            audio_dir: None,
        },
    )
    .await?;
    let readback = proxy::json_call(
        host,
        port,
        ProxyRequest {
            method: "GET".into(),
            path: "/v1/ui/models-root".into(),
            body: None,
            timeout_ms: Some(10_000),
            audio_dir: None,
        },
    )
    .await?;
    let reported = readback
        .json
        .as_ref()
        .and_then(|v| v.get("models_root"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !reported.is_empty() && !paths_match_win(path, reported) {
        return Err(CommandError::operational(
            "models_root",
            format!("运行中的引擎读回模型目录为 {reported}，与设置 {path} 不一致"),
            "sync_models_root",
        ));
    }
    Ok(readback.json.unwrap_or(serde_json::json!({ "models_root": path })))
}

#[tauri::command]
fn get_app_info() -> serde_json::Value {
    serde_json::json!({
        "name": "AudioDesk",
        "version": env!("CARGO_PKG_VERSION"),
        "paths": paths::resolve(),
    })
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> Settings {
    current_settings(&state)
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: Settings,
    recover: Option<bool>,
) -> CmdResult<Settings> {
    let prev = current_settings(&state);
    if prev.auto_start != settings.auto_start || prev.silent_start != settings.silent_start {
        autostart::set(settings.auto_start, settings.silent_start).map_err(|e| {
            CommandError::operational("autostart", format!("无法写入开机启动：{e}"), "save_settings")
        })?;
    }
    let models_changed = prev.paths.models_root != settings.paths.models_root;
    let mcp_changed = prev.mcp != settings.mcp;
    let saved = persist_settings_maybe(&state, settings, recover.unwrap_or(false))?;
    if models_changed {
        let status = state.service.status();
        if status.healthy {
            if let Err(e) = sync_models_root(&status.host, status.port, &saved.paths.models_root).await {
                return Err(CommandError::operational(
                    "models_root",
                    format!("本地设置已保存，但运行中的引擎未同步模型目录：{}", e.message),
                    "save_settings",
                ));
            }
        }
    }
    if mcp_changed {
        state.mcp_tunnel.stop(&app);
        state.mcp.sync(&app, &saved.mcp).await;
    }
    Ok(saved)
}

#[tauri::command]
fn hardware_info() -> hardware::HardwareInfo {
    hardware::detect()
}

#[tauri::command]
fn resource_sample(state: State<AppState>) -> hardware::ResourceSample {
    hardware::sample(state.service.pid())
}

#[tauri::command]
fn autostart_status() -> serde_json::Value {
    serde_json::json!({
        "enabled": autostart::is_enabled(),
        "command": autostart::query_command(),
    })
}

#[tauri::command]
async fn check_engine_update(state: State<'_, AppState>) -> CmdResult<engine::EngineRelease> {
    let latest = engine::fetch_latest().await;
    let mut settings = current_settings(&state);
    match &latest {
        Ok(rel) => {
            settings.engine.last_check_at = Some(chrono::Utc::now().to_rfc3339());
            settings.engine.last_check_tag = Some(rel.tag.clone());
            settings.engine.last_check_error = None;
        }
        Err(e) => {
            settings.engine.last_check_at = Some(chrono::Utc::now().to_rfc3339());
            settings.engine.last_check_error = Some(e.message.clone());
        }
    }
    let _ = persist_settings(&state, settings);
    latest
}

#[tauri::command]
async fn list_engine_releases() -> CmdResult<Vec<engine::EngineRelease>> {
    engine::fetch_releases().await
}

#[tauri::command]
fn recommend_engine_asset(release: engine::EngineRelease, backend: String) -> Option<engine::EngineAsset> {
    engine::recommend_asset(&release, &backend).cloned()
}

#[tauri::command]
fn probe_engine(dir: String) -> CmdResult<engine::EngineProbe> {
    engine::probe_install(&dir)
}

/// 当前引擎自带的模型配置；没装引擎时为空
#[tauri::command]
async fn read_engine_model_specs(state: State<'_, AppState>) -> CmdResult<Vec<serde_json::Value>> {
    let dir = current_settings(&state).engine.active_version_dir;
    tauri::async_runtime::spawn_blocking(move || engine::read_model_specs(std::path::Path::new(&dir)))
        .await
        .map_err(|err| CommandError::fault("join", format!("读取引擎模型配置时异常退出：{err}"), "read_engine_model_specs"))
}

#[tauri::command]
fn list_local_engines(state: State<AppState>) -> Vec<engine::EngineProbe> {
    let root = current_settings(&state).engine.install_root;
    engine::discover_installs(&root)
}

fn paths_equal(a: &str, b: &str) -> bool {
    let norm = |s: &str| s.replace('/', "\\").trim_end_matches('\\').to_lowercase();
    norm(a) == norm(b)
}

#[tauri::command]
fn delete_engine(state: State<AppState>, dir: String) -> CmdResult<()> {
    let settings = current_settings(&state);
    let is_active = !settings.engine.active_version_dir.is_empty()
        && paths_equal(&settings.engine.active_version_dir, &dir);
    if is_active {
        let st = state.service.status();
        if st.healthy || st.pid.is_some() {
            return Err(CommandError::operational(
                "busy",
                "该引擎是当前活动版本且服务正在运行，请先停止服务再删除",
                "delete_engine",
            ));
        }
    }
    files::remove_path(&dir)?;
    if is_active {
        let mut next = settings;
        next.engine.active_version_dir = String::new();
        persist_settings(&state, next)?;
        *state.probe.lock().unwrap() = None;
    }
    Ok(())
}

async fn start_owned_service(app: &AppHandle, state: &AppState) -> CmdResult<ServiceStatus> {
    let settings = current_settings(state);
    let probe = {
        let cached = state.probe.lock().unwrap().clone();
        cached.or_else(|| probe_from_settings(&settings)).ok_or_else(|| {
            CommandError::operational("not_installed", "尚未安装或接入引擎", "start_service")
        })?
    };
    *state.probe.lock().unwrap() = Some(probe.clone());
    let status = state.service.start(app.clone(), &settings, &probe)?;
    if let Some(health) = service::wait_health(&status.host, status.port, &state.service).await {
        state.service.mark_ready(health);
        let _ = sync_models_root(&status.host, status.port, &settings.paths.models_root).await;
        let _ = app.emit("service-status", state.service.status());
        return Ok(state.service.status());
    }
    let error = state.service.startup_error();
    let _ = state.service.stop(app);
    Err(error)
}

fn adopt_voice_dir(settings: &mut Settings, engine_dir: &str) {
    if let Some(found) = engine::read_voice_dir_from_config(engine_dir) {
        if !paths::is_temp_voice_dir(&found) {
            settings.paths.voice_dir = found;
        }
    }
}

#[tauri::command]
async fn activate_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    dir: String,
    busy: bool,
) -> CmdResult<engine::EngineProbe> {
    if busy {
        return Err(CommandError::operational(
            "busy",
            "任务进行中，不能切换引擎",
            "activate_engine",
        ));
    }
    let probe = engine::probe_install(&dir)?;
    let previous = current_settings(&state);
    let previous_dir = previous.engine.active_version_dir.clone();
    let previous_probe = state.probe.lock().unwrap().clone();
    let st = state.service.status();
    let was_running = st.healthy
        || matches!(
            st.lifecycle,
            service::ServiceLifecycle::Ready
                | service::ServiceLifecycle::Starting
                | service::ServiceLifecycle::Running
                | service::ServiceLifecycle::Loading
        );

    {
        let mut trial = previous.clone();
        adopt_voice_dir(&mut trial, &probe.path);
        if service::backend_outdated(&trial.engine.backend, &previous_dir, &probe.path) {
            trial.engine.backend = "auto".into();
        }
        *state.settings.lock().unwrap() = trial;
    }
    *state.probe.lock().unwrap() = Some(probe.clone());
    if was_running {
        let _ = state.service.stop(&app);
    }
    match start_owned_service(&app, &state).await {
        Ok(_) => {
            let mut settings = current_settings(&state);
            settings.engine.active_version_dir = probe.path.clone();
            persist_settings(&state, settings)?;
            Ok(probe)
        }
        Err(err) => {
            *state.probe.lock().unwrap() = previous_probe;
            persist_settings(&state, previous)?;
            if was_running && !previous_dir.is_empty() {
                let _ = start_owned_service(&app, &state).await;
            }
            let mut failure = CommandError::operational(
                "health",
                format!("新引擎健康检查失败，已恢复原活动版本：{}", err.message),
                "activate_engine",
            );
            failure.details = err.details;
            Err(failure)
        }
    }
}

#[tauri::command]
async fn attach_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    dir: String,
) -> CmdResult<engine::EngineProbe> {
    activate_engine(app, state, dir, false).await
}

#[tauri::command]
async fn download_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    dest_dir: String,
) -> CmdResult<engine::EngineProbe> {
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut active = state.cancel_engine.lock().unwrap();
        if active.is_some() {
            return Err(CommandError::operational("busy", "已有引擎下载进行中，请等待完成或取消后重试", "download_engine"));
        }
        *active = Some(cancel.clone());
    }
    let prefer_mirror = current_settings(&state).prefer_china_mirror;
    let result = engine::download_and_extract(app, url, dest_dir, cancel, prefer_mirror).await;
    *state.cancel_engine.lock().unwrap() = None;
    result
}

#[tauri::command]
fn cancel_engine_download(state: State<AppState>) {
    if let Some(flag) = state.cancel_engine.lock().unwrap().as_ref() {
        flag.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
async fn ai_fetch_models(base_url: String, api_key: String) -> CmdResult<Vec<String>> {
    ai::fetch_models(base_url, api_key).await
}

#[tauri::command]
async fn ai_test_connection(
    base_url: String,
    api_key: String,
    model: Option<String>,
) -> CmdResult<ai::AiTestResult> {
    ai::test_connection(base_url, api_key, model).await
}

#[tauri::command]
async fn ai_chat(app: AppHandle, state: State<'_, AppState>, req: ai::AiChatRequest) -> CmdResult<()> {
    let _local_guard = state.local_llm.track_request(&req.base_url);
    let cancel = Arc::new(AtomicBool::new(false));
    if req.background {
        return ai::chat_stream(app, cancel, req).await;
    }
    {
        let mut active = state.cancel_ai.lock().unwrap();
        if let Some(existing) = active.as_ref() {
            existing.store(true, Ordering::Relaxed);
        }
        *active = Some(cancel.clone());
    }
    let result = ai::chat_stream(app, cancel, req).await;
    *state.cancel_ai.lock().unwrap() = None;
    result
}

#[tauri::command]
fn local_llm_status(state: State<'_, AppState>) -> local_llm::LocalLlmStatus {
    state.local_llm.status(&current_settings(&state))
}

#[tauri::command]
async fn install_local_llm_runtime(app: AppHandle, state: State<'_, AppState>) -> CmdResult<String> {
    let cancel = Arc::new(AtomicBool::new(false));
    state.local_llm.set_download_cancel(Some(cancel.clone()))?;
    let settings = current_settings(&state);
    let result = local_llm::install_runtime(app, settings, cancel).await;
    let _ = state.local_llm.set_download_cancel(None);
    result
}

#[tauri::command]
async fn download_local_llm_model(
    app: AppHandle,
    state: State<'_, AppState>,
    preset_id: String,
) -> CmdResult<String> {
    let cancel = Arc::new(AtomicBool::new(false));
    state.local_llm.set_download_cancel(Some(cancel.clone()))?;
    let settings = current_settings(&state);
    let result = local_llm::download_preset_model(app, settings, preset_id, cancel).await;
    let _ = state.local_llm.set_download_cancel(None);
    result
}

#[tauri::command]
fn cancel_local_llm_download(state: State<'_, AppState>) {
    state.local_llm.cancel_active_download();
}

#[tauri::command]
async fn ensure_local_llm_running(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CmdResult<local_llm::LocalLlmEndpoint> {
    let settings = current_settings(&state);
    state.local_llm.ensure_running(app, settings).await
}

#[tauri::command]
fn stop_local_llm(app: AppHandle, state: State<'_, AppState>) {
    state.local_llm.stop(Some(&app));
}

#[tauri::command]
fn ai_chat_cancel(state: State<AppState>) {
    if let Some(flag) = state.cancel_ai.lock().unwrap().as_ref() {
        flag.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
fn mcp_bridge_complete(state: State<'_, AppState>, id: u64, result: serde_json::Value) -> bool {
    state.mcp.complete(id, result)
}

#[tauri::command]
fn mcp_status(state: State<AppState>) -> serde_json::Value {
    state.mcp.status()
}

#[tauri::command]
fn mcp_tunnel_status(state: State<AppState>) -> mcp_tunnel::TunnelStatus {
    state.mcp_tunnel.status()
}

#[tauri::command]
fn mcp_tunnel_start(app: AppHandle, state: State<AppState>) -> CmdResult<mcp_tunnel::TunnelStatus> {
    let bridge = state.mcp.running_bridge().ok_or_else(||
        CommandError::operational("mcp_stopped", "请先开启 MCP 服务并等待启动完成", "mcp_tunnel_start"))?;
    Ok(state.mcp_tunnel.start(&app, bridge, paths::default_app_data().join("tools").join("cloudflared")))
}

#[tauri::command]
fn mcp_tunnel_stop(app: AppHandle, state: State<AppState>) -> mcp_tunnel::TunnelStatus {
    state.mcp_tunnel.stop(&app)
}

#[tauri::command]
async fn resolve_call(func: String, args: serde_json::Value) -> CmdResult<serde_json::Value> {
    resolve_bridge::call(&func, args, std::time::Duration::from_secs(20)).await
}

#[tauri::command]
async fn resolve_ping() -> CmdResult<serde_json::Value> {
    let mut value = resolve_bridge::call("Ping", serde_json::Value::Null, std::time::Duration::from_secs(3)).await?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("scriptCurrent".into(), serde_json::json!(resolve_bridge::SCRIPT_VERSION));
    }
    Ok(value)
}

#[tauri::command]
fn resolve_install_script() -> CmdResult<String> {
    resolve_bridge::install_script().map(|p| p.display().to_string())
}

#[tauri::command]
fn read_media_base64(path: String) -> CmdResult<Option<String>> {
    let meta = std::fs::metadata(&path).map_err(|e| {
        CommandError::operational("io", format!("无法读取源文件：{e}"), "read_media_base64")
    })?;
    if meta.len() > 256 * 1024 * 1024 {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(|e| {
        CommandError::operational("io", format!("无法读取源文件：{e}"), "read_media_base64")
    })?;
    use base64::Engine;
    Ok(Some(base64::engine::general_purpose::STANDARD.encode(bytes)))
}

#[tauri::command]
fn get_service_status(state: State<AppState>) -> ServiceStatus {
    let mut status = state.service.status();
    let settings = current_settings(&state);
    if status.lifecycle == service::ServiceLifecycle::NotInstalled
        && !settings.engine.active_version_dir.is_empty()
    {
        status.lifecycle = service::ServiceLifecycle::Stopped;
    }
    status
}

#[tauri::command]
fn get_engine_logs(state: State<AppState>) -> Vec<String> {
    state.service.logs()
}

#[tauri::command]
async fn start_service(app: AppHandle, state: State<'_, AppState>) -> CmdResult<ServiceStatus> {
    state.service.bind_app(app.clone());
    start_owned_service(&app, &state).await
}

#[tauri::command]
fn stop_service(app: AppHandle, state: State<AppState>) -> CmdResult<ServiceStatus> {
    state.service.stop(&app)
}

#[tauri::command]
async fn restart_service(app: AppHandle, state: State<'_, AppState>) -> CmdResult<ServiceStatus> {
    let _ = state.service.stop(&app);
    start_service(app, state).await
}

#[tauri::command]
async fn engine_json(state: State<'_, AppState>, req: ProxyRequest) -> CmdResult<proxy::ProxyJson> {
    let status = state.service.status();
    if !status.healthy && status.lifecycle != service::ServiceLifecycle::Ready {
        return Err(CommandError::operational(
            "not_ready",
            "引擎服务尚未就绪",
            "engine_json",
        ));
    }
    proxy::json_call(&status.host, status.port, req).await
}

#[tauri::command]
async fn engine_bytes(
    state: State<'_, AppState>,
    req: ProxyRequest,
    dest: String,
) -> CmdResult<proxy::ProxyFile> {
    let status = state.service.status();
    proxy::bytes_to_file(&status.host, status.port, req, dest).await
}

#[tauri::command]
async fn transcribe_file(
    state: State<'_, AppState>,
    model: String,
    wav_path: String,
    language: Option<String>,
    details: bool,
    instruct: Option<String>,
) -> CmdResult<serde_json::Value> {
    let status = state.service.status();
    proxy::upload_wav_transcription(&status.host, status.port, model, wav_path, language, details, instruct).await
}

#[tauri::command]
fn list_voices(state: State<AppState>) -> CmdResult<voices::VoiceList> {
    let dir = current_settings(&state).paths.voice_dir;
    voices::list_voices(&dir)
}

#[tauri::command]
fn import_voice(
    state: State<AppState>,
    source: String,
    id: Option<String>,
    prompt: String,
    overwrite: Option<bool>,
    language: Option<String>,
    tone: Option<String>,
) -> CmdResult<voices::VoiceEntry> {
    let dir = current_settings(&state).paths.voice_dir;
    let stem = std::path::Path::new(&source)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "voice".into());
    let raw = id.unwrap_or(stem);
    let voice_id = voices::validate_voice_id(&raw)?;
    let overwrite_flag = overwrite.unwrap_or(false);
    let entry = voices::import_wav(&dir, &source, &voice_id, &prompt, overwrite_flag)?;
    if overwrite_flag {
        voice_takes::purge(&dir, &voice_id);
    }
    let lang = language.as_deref().map(voice_takes::normalize_language).unwrap_or_default();
    let tone_clean = tone.as_deref().map(str::trim).unwrap_or("");
    if !lang.is_empty() || !tone_clean.is_empty() {
        let take_tone = if tone_clean.is_empty() { voice_takes::PRIMARY_TONE } else { tone_clean };
        voice_takes::update_take_with_lang(
            &dir,
            &voice_id,
            voice_takes::PRIMARY_TONE,
            None,
            Some(prompt),
            Some(take_tone.to_string()),
            Some(lang),
        )?;
        return voices::get_voice(&dir, &voice_id);
    }
    Ok(entry)
}

#[tauri::command]
fn update_voice_prompt(state: State<AppState>, id: String, prompt: String) -> CmdResult<()> {
    let dir = current_settings(&state).paths.voice_dir;
    voices::upsert_prompt(&dir, &id, &prompt)
}

#[tauri::command]
fn delete_voice(state: State<AppState>, id: String) -> CmdResult<()> {
    let dir = current_settings(&state).paths.voice_dir;
    voices::delete_voice(&dir, &id)
}

#[tauri::command]
fn update_voice_meta(state: State<AppState>, id: String, display_name: String, tags: Vec<String>) -> CmdResult<()> {
    let dir = current_settings(&state).paths.voice_dir;
    voices::update_meta(&dir, &id, &display_name, tags)
}

#[tauri::command]
fn export_voice(state: State<AppState>, id: String, dest: String) -> CmdResult<()> {
    let dir = current_settings(&state).paths.voice_dir;
    voices::export_voice(&dir, &id, &dest)
}

#[tauri::command]
fn list_voice_takes(state: State<AppState>, id: String) -> CmdResult<Vec<voice_takes::VoiceTake>> {
    let dir = current_settings(&state).paths.voice_dir;
    voice_takes::list_takes(&dir, &id)
}

#[tauri::command]
fn add_voice_take(
    state: State<AppState>,
    id: String,
    source: String,
    tone: String,
    prompt_text: String,
    language: Option<String>,
) -> CmdResult<voice_takes::VoiceTake> {
    let dir = current_settings(&state).paths.voice_dir;
    let voice_id = voices::validate_voice_id(&id)?;
    let lang = language.unwrap_or_default();
    voice_takes::add_take_with_lang(&dir, &voice_id, &source, &lang, &tone, &prompt_text, true)
}

#[tauri::command]
fn update_voice_take(
    state: State<AppState>,
    id: String,
    tone: String,
    prompt_text: Option<String>,
    new_tone: Option<String>,
    language: Option<String>,
    new_language: Option<String>,
) -> CmdResult<()> {
    let dir = current_settings(&state).paths.voice_dir;
    voice_takes::update_take_with_lang(&dir, &id, &tone, language.as_deref(), prompt_text, new_tone, new_language)
}

#[tauri::command]
fn remove_voice_take(state: State<AppState>, id: String, tone: String, language: Option<String>) -> CmdResult<()> {
    let dir = current_settings(&state).paths.voice_dir;
    voice_takes::remove_take_with_lang(&dir, &id, &tone, language.as_deref())
}

#[tauri::command]
fn promote_voice_take(state: State<AppState>, id: String, tone: String, language: Option<String>) -> CmdResult<()> {
    let dir = current_settings(&state).paths.voice_dir;
    voice_takes::promote_take_with_lang(&dir, &id, &tone, language.as_deref())
}

#[tauri::command]
fn save_voice_card(
    state: State<AppState>,
    id: Option<String>,
    display_name: String,
    tags: Vec<String>,
    takes: Vec<voice_card::CardTake>,
    overwrite: Option<bool>,
) -> CmdResult<voices::VoiceEntry> {
    let dir = current_settings(&state).paths.voice_dir;
    voice_card::save_card(
        &dir,
        id,
        &display_name,
        tags,
        &takes,
        overwrite.unwrap_or(false),
    )
}

#[tauri::command]
fn export_voice_package(state: State<AppState>, id: String, dest: String) -> CmdResult<()> {
    let settings = current_settings(&state);
    let dir = settings.paths.voice_dir.clone();
    let entry = voices::list_voices(&dir)?
        .voices
        .into_iter()
        .find(|v| v.id == id)
        .ok_or_else(|| CommandError::operational("not_found", format!("音色 {id} 不存在"), "export_voice_package"))?;
    voice_package::export_package(&dir, &id, &dest, &entry.display_name, entry.tags)
}

#[tauri::command]
fn inspect_voice_package(path: String) -> CmdResult<voice_package::PackageManifest> {
    voice_package::read_package_manifest(std::path::Path::new(&path))
}

#[tauri::command]
fn import_voice_package(
    state: State<AppState>,
    source: String,
    id: Option<String>,
    overwrite: Option<bool>,
) -> CmdResult<voice_package::ImportedVoice> {
    let dir = current_settings(&state).paths.voice_dir;
    voice_package::import_package(&dir, &source, id, overwrite.unwrap_or(false))
}

#[tauri::command]
fn pick_folder(app: AppHandle, title: String) -> Option<String> {
    app.dialog()
        .file()
        .set_title(&title)
        .blocking_pick_folder()
        .map(|p| p.to_string())
}

#[tauri::command]
fn pick_file(app: AppHandle, title: String, filters: Option<Vec<(String, Vec<String>)>>) -> Option<String> {
    let mut dialog = app.dialog().file().set_title(&title);
    if let Some(list) = filters {
        for (name, exts) in list {
            let refs: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
            dialog = dialog.add_filter(&name, &refs);
        }
    }
    dialog.blocking_pick_file().and_then(|p| p.into_path().ok()).map(|p| p.display().to_string())
}

#[tauri::command]
fn pick_files(app: AppHandle, title: String, filters: Option<Vec<(String, Vec<String>)>>) -> Option<Vec<String>> {
    let mut dialog = app.dialog().file().set_title(&title);
    if let Some(list) = filters {
        for (name, exts) in list {
            let refs: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
            dialog = dialog.add_filter(&name, &refs);
        }
    }
    dialog.blocking_pick_files().map(|paths| {
        paths.into_iter().filter_map(|p| p.into_path().ok()).map(|p| p.display().to_string()).collect()
    })
}

#[tauri::command]
fn save_file_dialog(app: AppHandle, title: String, default_name: String) -> Option<String> {
    app.dialog()
        .file()
        .set_title(&title)
        .set_file_name(&default_name)
        .blocking_save_file()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.display().to_string())
}

#[tauri::command]
fn save_result(
    state: State<AppState>,
    task_id: String,
    audio_base64: Option<String>,
    audio_name: String,
    manifest: serde_json::Value,
) -> CmdResult<files::SavedResult> {
    let root = current_settings(&state).paths.results_dir;
    let audio = audio_base64.and_then(|s| {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.decode(s).ok()
    });
    files::save_result_bundle(&root, &task_id, audio.as_deref(), &audio_name, &manifest)
}

#[tauri::command]
fn commit_pending(
    state: State<AppState>,
    pending_dir: String,
    task_id: String,
    manifest: serde_json::Value,
    primary_audio: Option<String>,
    results_root: Option<String>,
) -> CmdResult<files::SavedResult> {
    let root = results_root.unwrap_or_else(|| current_settings(&state).paths.results_dir);
    files::commit_pending(
        &root,
        &task_id,
        &pending_dir,
        &manifest,
        primary_audio.as_deref(),
    )
}

#[tauri::command]
fn process_wav(src: String, dest: String, op: String) -> CmdResult<serde_json::Value> {
    let bytes = files::process_wav(&src, &dest, &op)?;
    Ok(serde_json::json!({ "path": dest, "bytes": bytes }))
}

#[tauri::command]
fn concat_wav(paths: Vec<String>, dest: String, gaps_ms: Option<Vec<u32>>) -> CmdResult<serde_json::Value> {
    let bytes = files::concat_wav_files_with_gaps(&paths, &dest, gaps_ms.as_deref())?;
    Ok(serde_json::json!({ "path": dest, "bytes": bytes }))
}

#[tauri::command]
fn wav_duration(path: String) -> Option<f32> {
    files::wav_duration_sec(std::path::Path::new(&path))
}

#[tauri::command]
fn list_dir(path: String) -> CmdResult<Vec<String>> {
    files::list_dir_names(&path)
}

#[tauri::command]
fn copy_path(src: String, dest: String) -> CmdResult<()> {
    files::copy_file(&src, &dest)
}

#[tauri::command]
fn scan_dir_tree(path: String, max_depth: Option<u32>) -> CmdResult<Vec<model_import::ScanEntry>> {
    model_import::scan_dir_tree(&path, max_depth.unwrap_or(4))
}

/// 读 GGUF 头，认出微调模型属于哪个家族（导入本地模型时用）。
#[tauri::command]
fn inspect_gguf(path: String) -> CmdResult<gguf::GgufInfo> {
    gguf::inspect(&path)
}

#[tauri::command]
async fn import_model_files(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    files: Vec<model_import::ImportFile>,
    remove_source: Option<bool>,
) -> CmdResult<model_import::ImportOutcome> {
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut running = state.downloads.lock().unwrap();
        if running.contains_key(&id) {
            return Err(CommandError::operational("busy", "同样的导入已在进行中", "import_model_files"));
        }
        running.insert(id.clone(), flag.clone());
    }
    let result = model_import::import_files(app, id.clone(), &files, remove_source.unwrap_or(false), flag).await;
    state.downloads.lock().unwrap().remove(&id);
    result
}

#[tauri::command]
fn write_bytes(path: String, base64_data: String) -> CmdResult<()> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(base64_data).map_err(|e| {
        CommandError::operational("decode", format!("无法解码数据：{e}"), "write_bytes")
    })?;
    files::save_bytes(&path, &bytes)
}

#[tauri::command]
fn read_text(path: String) -> CmdResult<String> {
    files::read_text_file(&path)
}

#[tauri::command]
fn write_text(path: String, text: String) -> CmdResult<()> {
    files::write_text_file(&path, &text)
}

#[tauri::command]
fn open_path(path: String) -> CmdResult<()> {
    files::open_in_explorer(&path)
}

#[tauri::command]
fn reveal_path(path: String) -> CmdResult<()> {
    files::reveal_in_explorer(&path)
}

#[tauri::command]
fn copy_file_to_clipboard(path: String) -> CmdResult<()> {
    files::copy_file_to_clipboard(&path)
}

#[tauri::command]
fn remove_path(path: String) -> CmdResult<()> {
    files::remove_path(&path)
}

#[tauri::command]
async fn clean_pending(finished: Vec<String>, keep: Vec<String>) -> CmdResult<u64> {
    let root = std::path::PathBuf::from(paths::resolve().cache_dir).join(".pending");
    tauri::async_runtime::spawn_blocking(move || {
        files::clean_pending(&root, &finished, &keep, files::ORPHAN_PENDING_AGE)
    })
    .await
    .map_err(|e| CommandError::fault("join", e.to_string(), "clean_pending"))
}

#[tauri::command]
fn path_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

#[tauri::command]
fn ensure_dir(path: String) -> CmdResult<()> {
    paths::ensure_dir(&path).map_err(|e| {
        CommandError::operational("io", format!("无法创建目录：{e}"), "ensure_dir")
    })
}

#[tauri::command]
fn file_size(path: String) -> Option<u64> {
    std::fs::metadata(path).ok().filter(|m| m.is_file()).map(|m| m.len())
}

#[tauri::command]
fn cancel_download(state: State<'_, AppState>, id: String) {
    if let Some(flag) = state.downloads.lock().unwrap().get(&id) { flag.store(true, Ordering::SeqCst); }
}

#[tauri::command]
async fn download_url(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    dest: String,
    event: Option<String>,
    id: Option<String>,
) -> CmdResult<u64> {
    let id = id.unwrap_or_else(|| dest.clone());
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut downloads = state.downloads.lock().unwrap();
        if downloads.contains_key(&id) { return Err(CommandError::operational("busy", "此下载已在进行中", "download")); }
        downloads.insert(id.clone(), flag.clone());
    }
    let prefer_mirror = current_settings(&state).prefer_china_mirror;
    let result = proxy::download_url_to_file_with_mirror(
        &url,
        &dest,
        Some(&app),
        event.as_deref().unwrap_or("download-progress"),
        &flag,
        prefer_mirror,
    )
    .await;
    state.downloads.lock().unwrap().remove(&id);
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowStatePayload {
    x: Option<i32>,
    y: Option<i32>,
    width: u32,
    height: u32,
    maximized: bool,
}

#[tauri::command]
fn save_window_state(state: State<AppState>, window: WindowStatePayload) -> CmdResult<()> {
    let mut settings = current_settings(&state);
    // 最大化时上报的是整屏尺寸，存下来会让「还原」后的窗口仍然铺满屏幕
    let (width, height) = if window.maximized {
        (settings.window.width, settings.window.height)
    } else {
        (window.width, window.height)
    };
    settings.window = settings::WindowState {
        x: window.x,
        y: window.y,
        width,
        height,
        maximized: window.maximized,
    };
    persist_settings(&state, settings)?;
    Ok(())
}

#[tauri::command]
async fn request_exit(app: AppHandle, state: State<'_, AppState>, force: bool) -> CmdResult<()> {
    let _ = force;
    state.exiting.store(true, Ordering::Relaxed);
    state.lora_train.cancel();
    state.local_llm.stop(Some(&app));
    let _ = state.service.stop(&app);
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn report_native_fault(app: AppHandle, message: String, details: Option<String>) {
    let _ = app.emit(
        "native-fault",
        serde_json::json!({
            "message": message,
            "details": details,
            "occurredAt": chrono::Utc::now().to_rfc3339(),
        }),
    );
}

fn encode_query_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

#[tauri::command]
async fn open_music_player(app: AppHandle, task_id: String, title: Option<String>, dark: Option<bool>) -> CmdResult<()> {
    let clean_title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("{s} · AudioDesk 播放器"))
        .unwrap_or_else(|| "AudioDesk 音乐播放器".to_string());

    if let Some(win) = app.get_webview_window("music-player") {
        let _ = win.set_title(&clean_title);
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        let _ = win.emit("music-player-load", &task_id);
        return Ok(());
    }

    // 与 tokens.css 的 --canvas 一致，避免首帧之前闪一下别的颜色
    let background = if dark.unwrap_or(false) { Color(12, 14, 17, 255) } else { Color(233, 235, 238, 255) };
    let url = format!("index.html?window=music-player&taskId={}", encode_query_value(&task_id));
    WebviewWindowBuilder::new(&app, "music-player", WebviewUrl::App(url.into()))
        .title(&clean_title)
        .inner_size(940.0, 640.0)
        .min_inner_size(680.0, 500.0)
        .resizable(true)
        .maximizable(true)
        .decorations(false)
        .background_color(background)
        .center()
        .build()
        .map_err(|err| {
            CommandError::operational(
                "window",
                format!("无法打开独立音乐播放器窗口：{err}"),
                "open_music_player",
            )
        })?;
    Ok(())
}

#[tauri::command]
fn show_main_window(app: AppHandle) {
    show_main(&app);
}

#[tauri::command]
fn diagnostics_enabled() -> bool {
    matches!(
        std::env::var("AUDIODESK_DIAGNOSTICS"),
        Ok(v) if v == "1" || v.eq_ignore_ascii_case("true")
    )
}

fn build_tray(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let show = MenuItem::with_id(app, "show", "显示窗口", true, None::<&str>)?;
    let start = MenuItem::with_id(app, "start", "启动服务", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "停止服务", true, None::<&str>)?;
    let unload = MenuItem::with_id(app, "unload", "释放模型", true, None::<&str>)?;
    let settings_item = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let exit = MenuItem::with_id(app, "exit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &sep, &start, &stop, &unload, &sep, &settings_item, &exit])?;
    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("AudioDesk")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" | "settings" => {
                show_main(app);
                if event.id.as_ref() == "settings" {
                    let _ = app.emit("navigate", "settings");
                }
            }
            "start" => {
                let _ = app.emit("tray-action", "start");
            }
            "stop" => {
                let _ = app.emit("tray-action", "stop");
            }
            "unload" => {
                let _ = app.emit("tray-action", "unload");
            }
            "exit" => {
                let _ = app.emit("tray-action", "exit");
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    } else if let Ok(bytes) = std::fs::read("icons/32x32.png") {
        if let Ok(img) = Image::from_bytes(&bytes) {
            builder = builder.icon(img);
        }
    }
    builder.build(app)?;
    Ok(())
}

fn clamp_window_position(win: &tauri::WebviewWindow, x: i32, y: i32, width: u32, height: u32) -> (i32, i32) {
    let Ok(monitors) = win.available_monitors() else {
        return (x, y);
    };
    if monitors.is_empty() {
        return (x, y);
    }
    let scale = win.scale_factor().unwrap_or(1.0);
    let px = (x as f64 * scale).round() as i32;
    let py = (y as f64 * scale).round() as i32;
    let pw = ((width as f64) * scale).round() as i32;
    let ph = ((height as f64) * scale).round() as i32;
    for monitor in &monitors {
        let pos = monitor.position();
        let size = monitor.size();
        let intersects = px + 80 < pos.x + size.width as i32
            && px + pw > pos.x + 80
            && py + 40 < pos.y + size.height as i32
            && py + ph > pos.y;
        if intersects {
            return (x, y);
        }
    }
    if let Ok(Some(primary)) = win.primary_monitor() {
        let pos = primary.position();
        let s = primary.scale_factor();
        return ((pos.x as f64 / s).round() as i32, (pos.y as f64 / s).round() as i32);
    }
    (0, 0)
}

/// 不含任务栏的可用区域，逻辑像素：(x, y, 宽, 高)
type WorkArea = (i32, i32, u32, u32);

fn primary_work_area(win: &tauri::WebviewWindow) -> Option<WorkArea> {
    let monitor = win.primary_monitor().ok()??;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    Some((
        (area.position.x as f64 / scale).round() as i32,
        (area.position.y as f64 / scale).round() as i32,
        (area.size.width as f64 / scale).floor() as u32,
        (area.size.height as f64 / scale).floor() as u32,
    ))
}

/// 默认尺寸在小屏或高缩放下可能放不下，缩到可用区域内并居中；最小尺寸优先。
fn default_window_rect(area: WorkArea) -> (i32, i32, u32, u32) {
    let (x, y, area_width, area_height) = area;
    let (width, height) = settings::WindowState::DEFAULT_SIZE;
    let (min_width, min_height) = settings::WindowState::MIN_SIZE;
    let width = width.min(area_width).max(min_width);
    let height = height.min(area_height).max(min_height);
    (
        x + (area_width.saturating_sub(width) / 2) as i32,
        y + (area_height.saturating_sub(height) / 2) as i32,
        width,
        height,
    )
}

/// 无边框窗口刚创建时，系统还按带标题栏的边框换算，第一次 set_size 会高出约 29px；
/// 之后边框已更新，按原值再设一次就准确。不纠正的话，多出的高度会被当成用户的尺寸
/// 存下，窗口每次启动都再长高一截。
fn set_content_size(win: &tauri::WebviewWindow, width: u32, height: u32) {
    let scale = win.scale_factor().unwrap_or(1.0);
    let want = tauri::LogicalSize::new(width as f64, height as f64).to_physical::<u32>(scale);
    let _ = win.set_size(want);
    if win.inner_size().is_ok_and(|actual| actual != want) {
        let _ = win.set_size(want);
    }
}

/// 从没调过窗口：首次启动，或存着的还是旧版默认尺寸
fn uses_default_window(window: &settings::WindowState) -> bool {
    let size = (window.width, window.height);
    size == settings::WindowState::PREVIOUS_DEFAULT_SIZE
        || (size == settings::WindowState::DEFAULT_SIZE && window.x.is_none())
}

fn restore_window(app: &AppHandle, settings: &Settings) {
    if let Some(win) = app.get_webview_window("main") {
        let mut window = settings.window.clone();
        if uses_default_window(&window) {
            if let Some(area) = primary_work_area(&win) {
                let (x, y, width, height) = default_window_rect(area);
                window = settings::WindowState { x: Some(x), y: Some(y), width, height, ..window };
            }
        }
        let width = window.width.max(settings::WindowState::MIN_SIZE.0);
        let height = window.height.max(settings::WindowState::MIN_SIZE.1);
        set_content_size(&win, width, height);
        if let (Some(x), Some(y)) = (window.x, window.y) {
            let (cx, cy) = clamp_window_position(&win, x, y, width, height);
            let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition {
                x: cx as f64,
                y: cy as f64,
            }));
        }
        if window.maximized {
            let _ = win.maximize();
        }
    }
}

fn should_hide_on_start(cli_silent: bool, silent_start: bool, first_run: bool, tray_ok: bool) -> bool {
    (cli_silent || silent_start) && !first_run && tray_ok
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let settings = settings::load();
    let _ = paths::ensure_dir(&settings.paths.voice_dir);
    let _ = paths::ensure_dir(&settings.paths.models_root);
    let _ = paths::ensure_dir(&settings.paths.results_dir);
    let _ = paths::ensure_dir(&paths::resolve().logs_dir);
    let probe = probe_from_settings(&settings);
    let cli_silent = std::env::args().any(|a| a == "--silent");
    let first_run = settings.engine.active_version_dir.is_empty();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(app_update::AppUpdateState::default())
        .manage(AppState {
            settings: Mutex::new(settings.clone()),
            service: ServiceState::new(),
            probe: Mutex::new(probe),
            cancel_engine: Mutex::new(None),
            cancel_ai: Mutex::new(None),
            downloads: Mutex::new(std::collections::HashMap::new()),
            mcp: mcp::McpState::new(),
            mcp_tunnel: mcp_tunnel::McpTunnelState::default(),
            lora_train: lora_train::LoraTrainManager::new(),
            local_llm: local_llm::LocalLlmState::new(),
            exiting: AtomicBool::new(false),
            tray_ok: AtomicBool::new(false),
        })
        .invoke_handler(tauri::generate_handler![
            get_app_info,
            app_update::check_app_update,
            app_update::download_app_update,
            app_update::install_app_update,
            app_update::take_app_updated_from,
            get_settings,
            save_settings,
            hardware_info,
            resource_sample,
            autostart_status,
            check_engine_update,
            list_engine_releases,
            recommend_engine_asset,
            probe_engine,
            read_engine_model_specs,
            list_local_engines,
            delete_engine,
            attach_engine,
            activate_engine,
            download_engine,
            cancel_engine_download,
            ai_fetch_models,
            ai_test_connection,
            ai_chat,
            ai_chat_cancel,
            local_llm_status,
            install_local_llm_runtime,
            download_local_llm_model,
            cancel_local_llm_download,
            ensure_local_llm_running,
            stop_local_llm,
            mcp_bridge_complete,
            mcp_status,
            mcp_tunnel_status,
            mcp_tunnel_start,
            mcp_tunnel_stop,
            resolve_call,
            resolve_ping,
            resolve_install_script,
            read_media_base64,
            get_service_status,
            get_engine_logs,
            start_service,
            stop_service,
            restart_service,
            engine_json,
            engine_bytes,
            transcribe_file,
            recognize_music_style,
            list_loras,
            import_lora,
            delete_lora,
            open_lora_dir,
            lora_train_env_status,
            lora_train_install_cuda,
            lora_train_scan_dataset,
            lora_train_save_sidecar,
            lora_train_start,
            lora_train_cancel,
            lora_train_status,
            lora_train_adopt_checkpoint,
            lora_train_delete_run,
            list_voices,
            import_voice,
            update_voice_prompt,
            delete_voice,
            update_voice_meta,
            export_voice,
            list_voice_takes,
            add_voice_take,
            update_voice_take,
            remove_voice_take,
            promote_voice_take,
            save_voice_card,
            export_voice_package,
            inspect_voice_package,
            import_voice_package,
            pick_folder,
            pick_file,
            pick_files,
            inspect_gguf,
            scan_dir_tree,
            import_model_files,
            save_file_dialog,
            save_result,
            commit_pending,
            process_wav,
            concat_wav,
            wav_duration,
            list_dir,
            copy_path,
            write_bytes,
            read_text,
            write_text,
            open_path,
            reveal_path,
            copy_file_to_clipboard,
            remove_path,
            clean_pending,
            path_exists,
            file_size,
            cancel_download,
            ensure_dir,
            download_url,
            save_window_state,
            open_music_player,
            show_main_window,
            request_exit,
            report_native_fault,
            diagnostics_enabled,
        ])
        .setup(move |app| {
            app.state::<AppState>().service.bind_app(app.handle().clone());
            app.state::<AppState>().mcp.bind(app.handle().clone());
            restore_window(app.handle(), &settings);
            let just_updated = app.state::<app_update::AppUpdateState>().note_restart(&app.package_info().version.to_string());
            {
                // 按设置启动对外 MCP 服务（默认开启，监听 127.0.0.1）
                let handle = app.handle().clone();
                let mcp_settings = settings.mcp.clone();
                tauri::async_runtime::spawn(async move {
                    let app = handle;
                    let state = app.state::<AppState>();
                    state.mcp.sync(&app, &mcp_settings).await;
                });
            }
            match build_tray(app.handle()) {
                Ok(()) => {
                    app.state::<AppState>().tray_ok.store(true, Ordering::Relaxed);
                }
                Err(e) => {
                    eprintln!("tray failed: {e}");
                    app.state::<AppState>().tray_ok.store(false, Ordering::Relaxed);
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.show();
                    }
                    let _ = app.emit(
                        "native-fault",
                        serde_json::json!({
                            "message": "系统托盘创建失败，窗口将保持可见",
                            "details": e.to_string(),
                            "occurredAt": chrono::Utc::now().to_rfc3339(),
                        }),
                    );
                }
            }
            let tray_ok = app.state::<AppState>().tray_ok.load(Ordering::Relaxed);
            // 更新后的重启是用户点出来的，即使设了静默启动也要显示窗口
            let hide = should_hide_on_start(cli_silent, settings.silent_start, first_run, tray_ok) && !just_updated;
            if !hide {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                }
            }
            if settings.runtime.auto_start_service && !settings.engine.active_version_dir.is_empty() {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                    let _ = handle.emit("tray-action", "start");
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 声音在主窗口里，播放器窗口关掉后只需停止给它广播状态
            if matches!(event, WindowEvent::Destroyed) && window.label() == "music-player" {
                let _ = window.app_handle().emit("music-player-closed", ());
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                // 只有主窗口按设置隐藏到托盘；独立音乐播放器等子窗口直接关闭销毁
                if window.label() != "main" {
                    return;
                }
                let state = window.state::<AppState>();
                if state.exiting.load(Ordering::Relaxed) {
                    return;
                }
                let close_to_tray = state.settings.lock().unwrap().close_to_tray;
                let tray_ok = state.tray_ok.load(Ordering::Relaxed);
                if close_to_tray && tray_ok {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building AudioDesk")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event {
                let state = app.state::<AppState>();
                state.mcp_tunnel.stop_now();
                if !state.exiting.load(Ordering::Relaxed) {
                    state.exiting.store(true, Ordering::Relaxed);
                    state.local_llm.stop(None);
                    let _ = state.service.stop(app);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{default_window_rect, settings::WindowState, should_hide_on_start, uses_default_window};

    #[test]
    fn default_window_is_centered_and_fits_small_screens() {
        assert_eq!(default_window_rect((0, 0, 1920, 1032)), (320, 96, 1280, 840));
        // 1080p 屏幕 150% 缩放：高度放不下，缩到任务栏上方
        assert_eq!(default_window_rect((0, 0, 1280, 672)), (0, 0, 1280, 672));
        // 任务栏在左侧
        assert_eq!(default_window_rect((48, 0, 1488, 960)).0, 48 + 104);
        // 比最小尺寸还小的屏幕也不会算出负的偏移
        assert_eq!(default_window_rect((0, 0, 800, 600)), (0, 0, 960, 672));
    }

    #[test]
    fn only_untouched_windows_follow_the_new_default() {
        let at = |x, width, height| WindowState { x, y: x, width, height, maximized: false };
        assert!(uses_default_window(&WindowState::default()));
        assert!(uses_default_window(&at(Some(120), 1180, 812)));
        assert!(!uses_default_window(&at(Some(120), 1280, 840)));
        assert!(!uses_default_window(&at(Some(120), 1500, 900)));
    }

    #[test]
    fn silent_start_setting_hides_without_cli_flag() {
        assert!(should_hide_on_start(false, true, false, true));
        assert!(!should_hide_on_start(false, true, true, true));
        assert!(!should_hide_on_start(false, false, false, true));
        assert!(should_hide_on_start(true, false, false, true));
        assert!(!should_hide_on_start(true, true, false, false));
    }
}
