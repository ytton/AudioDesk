use crate::error::{CmdResult, CommandError};
use crate::job::Job;
use crate::paths;
use crate::settings::{self, Settings};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ServiceLifecycle {
    NotInstalled,
    Stopped,
    Starting,
    Ready,
    Loading,
    Running,
    Stopping,
    Crashed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub lifecycle: ServiceLifecycle,
    pub healthy: bool,
    pub pid: Option<u32>,
    pub port: u16,
    pub host: String,
    pub backend: String,
    pub loaded_models: u32,
    pub ui_management: bool,
    pub owned: bool,
    pub version: String,
    pub last_error: Option<String>,
    pub log_path: String,
}

impl Default for ServiceStatus {
    fn default() -> Self {
        Self {
            lifecycle: ServiceLifecycle::NotInstalled,
            healthy: false,
            pid: None,
            port: settings::DEFAULT_ENGINE_PORT,
            host: "127.0.0.1".into(),
            backend: String::new(),
            loaded_models: 0,
            ui_management: false,
            owned: false,
            version: String::new(),
            last_error: None,
            log_path: String::new(),
        }
    }
}

struct LiveProcess {
    child: Child,
    engine_dir: PathBuf,
}

/// 把进程退出码翻译成用户能处理的说明
fn describe_exit(status: &std::process::ExitStatus, engine_dir: &Path) -> String {
    // STATUS_DLL_NOT_FOUND
    if status.code() == Some(0xC000_0135_u32 as i32) {
        let missing = crate::engine::missing_cuda_libs(engine_dir);
        return if missing.is_empty() {
            "引擎缺少运行所需的 DLL，请重新下载引擎".into()
        } else {
            format!("引擎缺少 CUDA 运行库（{}），重新下载该引擎会自动补齐", missing.join("、"))
        };
    }
    format!("引擎进程已退出：{status}")
}

pub struct ServiceState {
    inner: Arc<Mutex<Inner>>,
    job: Mutex<Option<Job>>,
    app: Mutex<Option<AppHandle>>,
    crash_emitted: AtomicBool,
}

struct Inner {
    process: Option<LiveProcess>,
    status: ServiceStatus,
    log_lines: Vec<String>,
    log_file: Option<PathBuf>,
}

impl ServiceState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                process: None,
                status: ServiceStatus::default(),
                log_lines: Vec::new(),
                log_file: None,
            })),
            job: Mutex::new(None),
            app: Mutex::new(None),
            crash_emitted: AtomicBool::new(false),
        }
    }

    pub fn bind_app(&self, app: AppHandle) {
        *self.app.lock().unwrap() = Some(app);
    }

    pub fn status(&self) -> ServiceStatus {
        self.refresh_process();
        self.inner.lock().unwrap().status.clone()
    }

    fn refresh_process(&self) {
        let mut emit_details: Option<String> = None;
        {
            let mut inner = self.inner.lock().unwrap();
            if matches!(inner.status.lifecycle, ServiceLifecycle::Stopping) {
                return;
            }
            if let Some(live) = inner.process.as_mut() {
                match live.child.try_wait() {
                    Ok(Some(status)) => {
                        let details = describe_exit(&status, &live.engine_dir);
                        let starting = inner.status.lifecycle == ServiceLifecycle::Starting;
                        inner.status.lifecycle = if starting { ServiceLifecycle::Stopped } else { ServiceLifecycle::Crashed };
                        inner.status.healthy = false;
                        inner.status.pid = None;
                        inner.status.last_error = Some(details.clone());
                        inner.process = None;
                        if !starting {
                            emit_details = Some(details);
                        }
                    }
                    Ok(None) => {}
                    Err(e) => {
                        inner.status.last_error = Some(format!("无法查询引擎进程：{e}"));
                    }
                }
            }
        }
        if let Some(details) = emit_details {
            if !self.crash_emitted.swap(true, Ordering::SeqCst) {
                if let Some(app) = self.app.lock().unwrap().clone() {
                    let _ = app.emit(
                        "native-fault",
                        serde_json::json!({
                            "message": "所属引擎服务异常退出",
                            "code": "service_crash",
                            "details": details,
                            "occurredAt": chrono::Utc::now().to_rfc3339(),
                        }),
                    );
                }
            }
        }
    }

    pub fn logs(&self) -> Vec<String> {
        self.inner.lock().unwrap().log_lines.clone()
    }

    pub fn pid(&self) -> Option<u32> {
        self.inner.lock().unwrap().status.pid
    }

    fn push_log(&self, line: String, app: Option<&AppHandle>) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(path) = &inner.log_file {
            if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
                let _ = writeln!(f, "{line}");
            }
        }
        inner.log_lines.push(line.clone());
        if inner.log_lines.len() > 2000 {
            let extra = inner.log_lines.len() - 1500;
            inner.log_lines.drain(0..extra);
        }
        drop(inner);
        if let Some(app) = app {
            let _ = app.emit("engine-log", line);
        }
    }

    pub fn start(&self, app: AppHandle, settings: &Settings, probe: &crate::engine::EngineProbe) -> CmdResult<ServiceStatus> {
        self.bind_app(app.clone());
        self.crash_emitted.store(false, Ordering::SeqCst);
        {
            let inner = self.inner.lock().unwrap();
            if matches!(inner.status.lifecycle, ServiceLifecycle::Starting | ServiceLifecycle::Ready | ServiceLifecycle::Running) {
                return Ok(inner.status.clone());
            }
        }
        if probe.server_exe.is_empty() {
            return Err(CommandError::operational("not_installed", "尚未安装或接入引擎", "start_service"));
        }
        let host = settings.runtime.host.clone();
        let mut port = settings.runtime.port;
        if port_in_use(&host, port) {
            if let Some(free) = find_free_port(&host, port + 1) {
                self.push_log(format!("端口 {port} 被占用，改用 {free}"), Some(&app));
                port = free;
            } else {
                return Err(CommandError::operational(
                    "port",
                    format!("端口 {port} 被占用，且没有可用备用端口"),
                    "start_service",
                ));
            }
        }
        let logs_dir = PathBuf::from(paths::resolve().logs_dir);
        fs::create_dir_all(&logs_dir).ok();
        let log_path = logs_dir.join(format!("server-{}.log", chrono::Local::now().format("%Y%m%d-%H%M%S-%3f")));
        {
            let mut inner = self.inner.lock().unwrap();
            inner.log_file = Some(log_path.clone());
            inner.log_lines.clear();
        }
        let voice_dir = settings.paths.voice_dir.clone();
        paths::ensure_dir(&voice_dir).ok();
        paths::ensure_dir(&settings.paths.models_root).ok();
        let backend = effective_backend(&settings.engine.backend, Some(Path::new(&probe.path)));
        let idle = settings::idle_unload_ms(&settings.runtime.idle_unload);
        let config_path = write_server_config(settings, probe, port, &backend, idle, &voice_dir)?;

        crate::engine::prepare_cuda_runtime(Path::new(&probe.path));
        let mut cmd = Command::new(&probe.server_exe);
        cmd.arg("--config")
            .arg(&config_path)
            .arg("--no-ui")
            .arg("--host")
            .arg(&host)
            .arg("--port")
            .arg(port.to_string())
            .arg("--backend")
            .arg(&backend)
            .arg("--max-loaded-models")
            .arg(settings.runtime.max_loaded_models.to_string())
            .arg("--idle-unload-ms")
            .arg(idle.to_string())
            .arg("--voice-dir")
            .arg(&voice_dir)
            .current_dir(Path::new(&probe.path))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if probe.has_ui_management {
            cmd.arg("--ui-management");
        }
        cmd.arg("--log").arg("--log-file").arg(&log_path);
        let engine_dir = PathBuf::from(&probe.path);
        let mut path_prefix = engine_dir.display().to_string();
        if let Some(cuda_prefix) = crate::engine::cuda_path_prefix() {
            path_prefix = format!("{path_prefix};{cuda_prefix}");
        }
        let path = std::env::var("PATH").unwrap_or_default();
        cmd.env("PATH", format!("{path_prefix};{path}"));
        if settings.prefer_china_mirror && std::env::var_os("HF_ENDPOINT").is_none() {
            cmd.env("HF_ENDPOINT", crate::mirrors::HF_MIRROR_ENDPOINT);
        }
        let espeak_data = engine_dir.join("espeak-ng-data");
        let runtime_espeak = PathBuf::from(paths::resolve().app_data)
            .join("runtime")
            .join("espeak")
            .join("espeak-ng-data");
        if espeak_data.is_dir() {
            cmd.env("ESPEAK_DATA_PATH", &espeak_data);
        } else if runtime_espeak.is_dir() {
            cmd.env("ESPEAK_DATA_PATH", &runtime_espeak);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        self.push_log(format!("启动 {}", probe.server_exe), Some(&app));
        let mut child = cmd.spawn().map_err(|e| {
            CommandError::operational("spawn", format!("无法启动引擎进程：{e}"), "start_service")
        })?;
        let pid = child.id();
        if let Ok(job) = Job::new() {
            let _ = job.assign(&child);
            *self.job.lock().unwrap() = Some(job);
        }
        if let Some(stdout) = child.stdout.take() {
            capture_output(stdout, "", self.inner.clone(), log_path.clone(), app.clone());
        }
        if let Some(stderr) = child.stderr.take() {
            capture_output(stderr, "[stderr] ", self.inner.clone(), log_path.clone(), app.clone());
        }
        {
            let mut inner = self.inner.lock().unwrap();
            inner.log_file = Some(log_path.clone());
            inner.status = ServiceStatus {
                lifecycle: ServiceLifecycle::Starting,
                healthy: false,
                pid: Some(pid),
                port,
                host: host.clone(),
                backend: backend.clone(),
                loaded_models: 0,
                ui_management: probe.has_ui_management,
                owned: true,
                version: probe.version.clone(),
                last_error: None,
                log_path: log_path.display().to_string(),
            };
            inner.process = Some(LiveProcess { child, engine_dir: engine_dir.clone() });
        }
        write_server_record(pid, port, &probe.server_exe);
        Ok(self.status())
    }

    pub fn mark_ready(&self, health: serde_json::Value) {
        let mut inner = self.inner.lock().unwrap();
        inner.status.healthy = true;
        inner.status.lifecycle = ServiceLifecycle::Ready;
        if let Some(b) = health.get("backend").and_then(|v| v.as_str()) {
            inner.status.backend = b.to_string();
        }
        if let Some(n) = health.get("models").and_then(|v| v.as_u64()) {
            inner.status.loaded_models = n as u32;
        }
        if let Some(v) = health.get("ui_management").and_then(|v| v.as_bool()) {
            inner.status.ui_management = v;
        }
    }

    pub fn startup_error(&self) -> CommandError {
        let status = self.status();
        let log = fs::read_to_string(&status.log_path).unwrap_or_default();
        startup_error_from_log(&status, &log)
    }

    pub fn mark_crashed(&self, message: String) {
        let mut inner = self.inner.lock().unwrap();
        inner.status.lifecycle = ServiceLifecycle::Crashed;
        inner.status.healthy = false;
        inner.status.last_error = Some(message);
        inner.status.pid = None;
        inner.process = None;
    }

    pub fn stop(&self, app: &AppHandle) -> CmdResult<ServiceStatus> {
        let mut inner = self.inner.lock().unwrap();
        inner.status.lifecycle = ServiceLifecycle::Stopping;
        if let Some(mut live) = inner.process.take() {
            drop(inner);
            self.push_log("正在停止本软件启动的服务".into(), Some(app));
            let _ = live.child.kill();
            let _ = live.child.wait();
        } else {
            drop(inner);
        }
        *self.job.lock().unwrap() = None;
        clear_server_record();
        let mut inner = self.inner.lock().unwrap();
        inner.status.lifecycle = ServiceLifecycle::Stopped;
        inner.status.healthy = false;
        inner.status.pid = None;
        Ok(inner.status.clone())
    }
}

fn startup_error_from_log(status: &ServiceStatus, log: &str) -> CommandError {
    let reason = log.lines().rev().find(|line| line.contains("audiocpp_server failed:"))
        .map(|line| line.trim_start_matches("[stderr] ").to_string())
        .or_else(|| status.last_error.clone())
        .unwrap_or_else(|| "健康检查未通过".into());
    CommandError::operational("health", format!("引擎启动失败：{reason}"), "start_service")
        .with_details(format!("引擎：{}\n日志：{}\n{}", status.version, status.log_path,
            log.lines().rev().take(40).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n")))
}

fn capture_output<R: Read + Send + 'static>(reader: R, prefix: &'static str, inner: Arc<Mutex<Inner>>, log_path: PathBuf, app: AppHandle) {
    thread::spawn(move || {
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            let line = format!("{prefix}{line}");
            if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&log_path) {
                let _ = writeln!(file, "{line}");
            }
            let mut state = inner.lock().unwrap();
            if state.log_file.as_ref() != Some(&log_path) { continue; }
            state.log_lines.push(line.clone());
            if state.log_lines.len() > 2000 {
                let extra = state.log_lines.len() - 1500;
                state.log_lines.drain(0..extra);
            }
            drop(state);
            let _ = app.emit("engine-log", line);
        }
    });
}

fn write_server_config(
    settings: &Settings,
    probe: &crate::engine::EngineProbe,
    port: u16,
    backend: &str,
    idle: i32,
    voice_dir: &str,
) -> CmdResult<PathBuf> {
    let cfg_dir = PathBuf::from(paths::resolve().app_data);
    fs::create_dir_all(&cfg_dir).ok();
    let path = cfg_dir.join("server.json");
    let root = build_server_config(settings, probe, port, backend, idle, voice_dir)?;
    fs::write(&path, serde_json::to_string_pretty(&root).unwrap()).map_err(|e| {
        CommandError::operational("io", format!("无法写入 server.json：{e}"), "start_service")
    })?;
    Ok(path)
}

fn build_server_config(
    settings: &Settings,
    probe: &crate::engine::EngineProbe,
    port: u16,
    backend: &str,
    idle: i32,
    voice_dir: &str,
) -> CmdResult<serde_json::Value> {
    // The client registers the explicitly selected package via /v1/models/load
    // when a task begins. Unrelated weights must not block service startup.
    let models = if probe.has_ui_management { Vec::new() } else { scan_installed_models(&settings.paths.models_root)? };
    Ok(serde_json::json!({
        "host": settings.runtime.host,
        "port": port,
        "backend": backend,
        "device": settings.runtime.device,
        "threads": settings.runtime.threads.max(1),
        "lazy_load": settings.runtime.lazy_load,
        "max_loaded_models": settings.runtime.max_loaded_models,
        "idle_unload_ms": idle,
        "ui": false,
        "ui_management": probe.has_ui_management,
        "voice_dir": PathBuf::from(voice_dir).to_string_lossy().replace('\\', "/"),
        "models": models,
    }))
}

#[derive(Deserialize)]
struct Catalog {
    families: Vec<CatalogFamily>,
}

#[derive(Deserialize)]
struct CatalogFamily {
    family: String,
    tasks: Vec<String>,
    packages: Vec<CatalogPackage>,
}

#[derive(Deserialize)]
struct CatalogPackage {
    id: String,
    target_directory: String,
    files: Vec<String>,
    #[serde(default)]
    strip_prefix: String,
}

fn scan_installed_models(models_root: &str) -> CmdResult<Vec<serde_json::Value>> {
    let root = PathBuf::from(models_root);
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let catalog: Catalog = serde_json::from_str(include_str!("../../src/data/catalog.json"))
        .map_err(|error| CommandError::fault("catalog", format!("内置模型目录无效：{error}"), "start_service"))?;
    let mut out = Vec::new();
    for family in catalog.families {
        for pkg in family.packages {
            let files: Vec<PathBuf> = pkg.files.iter().map(|file| {
                let local = file.strip_prefix(&format!("{}/", pkg.strip_prefix)).unwrap_or(file);
                root.join(&pkg.target_directory).join(local)
            }).collect();
            if files.is_empty() || !files.iter().all(|file| fs::metadata(file).is_ok_and(|meta| meta.is_file() && meta.len() > 0)) {
                continue;
            }
            let Some(path) = files.iter().find(|file| file.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("gguf"))) else {
                continue;
            };
            out.push(serde_json::json!({
                "id": pkg.id,
                "family": family.family,
                "path": path.display().to_string().replace('\\', "/"),
                "task": family.tasks.first().map(String::as_str).unwrap_or("tts"),
                "mode": "offline"
            }));
        }
    }
    Ok(out)
}

fn effective_backend(configured: &str, engine_dir: Option<&Path>) -> String {
    if configured != "auto" {
        return configured.to_string();
    }
    let hw_backend = crate::hardware::detect().recommended_backend;
    if hw_backend != "cpu" {
        if let Some(dir) = engine_dir {
            if is_cpu_only_engine_dir(dir) {
                return "cpu".into();
            }
        }
    }
    hw_backend
}

/// 切换引擎后原来固定的后端是否还合适；不合适则应改回自动。
/// 典型情况：装 CPU 版时固定了 cpu，换成显卡版后仍会用 CPU 跑。
pub fn backend_outdated(configured: &str, previous_dir: &str, next_dir: &str) -> bool {
    let next_cpu_only = is_cpu_only_engine_dir(Path::new(next_dir));
    match configured {
        "auto" => false,
        "cpu" => !next_cpu_only && !previous_dir.is_empty() && is_cpu_only_engine_dir(Path::new(previous_dir)),
        _ => next_cpu_only,
    }
}

fn is_cpu_only_engine_dir(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    let mut has_cuda = false;
    let mut has_vulkan = false;
    let mut has_ggml = false;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if name.contains("cuda") || name.starts_with("cublas") || name.starts_with("cudart") {
            has_cuda = true;
        }
        if name.contains("vulkan") {
            has_vulkan = true;
        }
        if name.contains("ggml") {
            has_ggml = true;
        }
    }
    if has_cuda || has_vulkan {
        return false;
    }
    let dir_name = dir.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    has_ggml || dir_name.contains("cpu")
}

fn port_in_use(host: &str, port: u16) -> bool {
    TcpListener::bind((host, port)).is_err()
}

fn find_free_port(host: &str, start: u16) -> Option<u16> {
    (start..start + 40).find(|p| !port_in_use(host, *p))
}

fn record_path() -> PathBuf {
    PathBuf::from(paths::resolve().app_data).join("server-record.json")
}

fn write_server_record(pid: u32, port: u16, exe: &str) {
    let rec = serde_json::json!({"pid": pid, "port": port, "exe": exe});
    let _ = fs::write(record_path(), rec.to_string());
}

fn clear_server_record() {
    let _ = fs::remove_file(record_path());
}

pub fn read_server_record() -> Option<serde_json::Value> {
    fs::read_to_string(record_path()).ok().and_then(|s| serde_json::from_str(&s).ok())
}

pub async fn wait_health(host: &str, port: u16, service: &ServiceState) -> Option<serde_json::Value> {
    let url = format!("http://{host}:{port}/health");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .build()
        .ok()?;
    for _ in 0..90 {
        if service.status().pid.is_none() { return None; }
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<serde_json::Value>().await {
                    return Some(v);
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe(management: bool) -> crate::engine::EngineProbe {
        crate::engine::EngineProbe {
            path: "engine".into(), server_exe: "engine/audiocpp_server.exe".into(),
            version: "v0.9.1".into(), has_ui_management: management,
            has_model_manager_cli: false, has_model_specs: true, help_excerpt: String::new(),
        }
    }

    #[test]
    fn pinned_backend_resets_when_engine_kind_changes() {
        let root = tempfile::tempdir().unwrap();
        put_file(root.path(), "a/ggml-base.dll", b"x");
        put_file(root.path(), "b/ggml-cuda.dll", b"x");
        let dir = |n: &str| root.path().join(n).display().to_string();
        let (cpu, cuda) = (dir("a"), dir("b"));
        assert!(backend_outdated("cpu", &cpu, &cuda));
        assert!(backend_outdated("cuda", &cuda, &cpu));
        // 显卡版上主动选 CPU 是用户的决定，升级同类引擎时保留
        assert!(!backend_outdated("cpu", &cuda, &cuda));
        assert!(!backend_outdated("auto", &cpu, &cuda));
    }

    fn put_file(root: &Path, relative: &str, bytes: &[u8]) {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn management_startup_does_not_register_unrelated_or_invalid_weights() {
        let dir = tempfile::tempdir().unwrap();
        put_file(dir.path(), "Citrinet-ASR-GGUF/citrinet-asr-q8_0.gguf", b"invalid weights");
        put_file(dir.path(), "unknown/unrecognized.gguf", b"invalid weights");
        let mut settings = Settings::default_from_paths();
        settings.paths.models_root = dir.path().display().to_string();
        let config = build_server_config(&settings, &probe(true), 8099, "cpu", 300_000, "voices").unwrap();
        assert_eq!(config["models"], serde_json::json!([]));
        assert_eq!(config["ui_management"], true);
        assert_eq!(config["lazy_load"], true);
        assert_eq!(config["port"], 8099);
    }

    #[test]
    fn legacy_startup_uses_catalog_families_ids_and_nested_paths() {
        let dir = tempfile::tempdir().unwrap();
        put_file(dir.path(), "Citrinet-ASR-GGUF/citrinet-asr-q8_0.gguf", b"weight");
        put_file(dir.path(), "Mel-Band-RoFormer-GGUF/mel-band-roformer-f16.gguf", b"weight");
        put_file(dir.path(), "Qwen3-TTS-12Hz-1.7B-Base-GGUF/qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf", b"weight");
        put_file(dir.path(), "ACE-Step1.5-GGUF/turbo/ace-step-1.5-turbo-q8_0.gguf", b"weight");
        put_file(dir.path(), "Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf", b"");
        put_file(dir.path(), "unknown/other-asr.gguf", b"weight");
        fs::create_dir_all(dir.path().join("Kokoro-82M-GGUF/kokoro-82m-bf16.gguf")).unwrap();
        let mut settings = Settings::default_from_paths();
        settings.paths.models_root = dir.path().display().to_string();
        let config = build_server_config(&settings, &probe(false), 8099, "cpu", 300_000, "voices").unwrap();
        let models = config["models"].as_array().unwrap();
        assert_eq!(models.len(), 4);
        let citrinet = models.iter().find(|model| model["id"] == "citrinet_asr_q8_0").unwrap();
        assert_eq!(citrinet["family"], "citrinet_asr");
        assert_eq!(citrinet["task"], "asr");
        let separator = models.iter().find(|model| model["id"] == "mel_band_roformer_f16").unwrap();
        assert_eq!(separator["family"], "mel_band_roformer");
        assert_eq!(separator["task"], "sep");
        let qwen = models.iter().find(|model| model["id"] == "qwen3_tts_1_7b_base_q8_0").unwrap();
        assert_eq!(qwen["family"], "qwen3_tts");
        assert!(qwen["path"].as_str().unwrap().ends_with("qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf"));
        let music = models.iter().find(|model| model["id"] == "ace_step_turbo_q8_0").unwrap();
        assert!(music["path"].as_str().unwrap().ends_with("ACE-Step1.5-GGUF/turbo/ace-step-1.5-turbo-q8_0.gguf"));
    }

    #[test]
    fn startup_error_preserves_engine_reason_and_log_location() {
        let status = ServiceStatus { log_path: "C:\\logs\\server.log".into(),
            last_error: Some("引擎进程已退出：exit code: 1".into()), ..ServiceStatus::default() };
        let error = startup_error_from_log(&status,
            "[stderr] audiocpp_server failed: GGUF embeds model spec for family 'citrinet_asr', not 'qwen3_asr'\n");
        assert_eq!(error.category, "operational");
        assert!(error.message.contains("'citrinet_asr', not 'qwen3_asr'"));
        assert!(error.details.unwrap().contains("C:\\logs\\server.log"));
    }

    #[test]
    fn detects_cpu_only_engine_dir_without_breaking_cuda_dir() {
        let root = tempfile::tempdir().unwrap();
        let cpu_dir = root.path().join("v0.9.8-cpu-portable");
        put_file(&cpu_dir, "ggml-cpu.dll", b"cpu");
        assert!(is_cpu_only_engine_dir(&cpu_dir));

        let cuda_dir = root.path().join("v0.9.8-cuda13.3");
        put_file(&cuda_dir, "ggml-cpu.dll", b"cpu");
        put_file(&cuda_dir, "ggml-cuda.dll", b"cuda");
        assert!(!is_cpu_only_engine_dir(&cuda_dir));
    }
}
