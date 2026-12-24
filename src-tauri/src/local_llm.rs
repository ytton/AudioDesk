use crate::error::{CmdResult, CommandError};
use crate::job::Job;
use crate::paths;
use crate::settings::Settings;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const KNOWN_LLAMA_ASSETS: [(&str, u64, &str); 6] = [
    ("llama-b13683-bin-win-cuda-13.5-x64.zip", 229772825, "e4b31c154a891aa564cf9ede066c5d15fd4aab19fc716a5cfb4c082b0052f561"),
    ("cudart-llama-bin-win-cuda-13.5-x64.zip", 426314199, "c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba"),
    ("llama-b13683-bin-win-cuda-12.4-x64.zip", 392397595, "cf8523590bd9cb51484c53a0714bdc5668eb5eac8e7a8efaee29373991a11237"),
    ("cudart-llama-bin-win-cuda-12.4-x64.zip", 391443627, "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6"),
    ("llama-b13683-bin-win-vulkan-x64.zip", 31161518, "1ead5466700663b7229ec90b5634e68352a88eb206726462352778610ce95f3a"),
    ("llama-b13683-bin-win-cpu-x64.zip", 27768909, "ccda6033fdd95d62093ff3239e4ffc5edaf4eb08691e7457c2bc840f85c8e545"),
];
const LLAMA_CPP_RELEASES_API: &str = "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10";
const USER_AGENT: &str = "AudioDesk/0.1";
pub const DEFAULT_LOCAL_LLM_PRESET_ID: &str = "qwen2_5_3b_q4_k_m";
const DEFAULT_LOCAL_LLM_PORT: u16 = 18090;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmPreset {
    pub id: String,
    pub name: String,
    pub repo: String,
    pub filename: String,
    pub size_bytes: u64,
    pub recommended: bool,
    pub note: String,
    pub tags: Vec<String>,
    pub installed: bool,
    pub local_path: String,
    pub download_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmEndpoint {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub port: u16,
    pub pid: Option<u32>,
    pub backend: String,
    /// 实际可用的上下文长度，前端据此裁剪对话
    pub context_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmStatus {
    pub ready: bool,
    pub runtime_installed: bool,
    pub runtime_dir: String,
    pub server_exe: String,
    pub runtime_version: String,
    pub running: bool,
    pub healthy: bool,
    pub port: Option<u16>,
    pub pid: Option<u32>,
    pub active_model_id: String,
    pub active_model_path: String,
    pub backend: String,
    pub presets: Vec<LocalLlmPreset>,
    pub last_error: Option<String>,
}

struct PresetDef {
    id: &'static str,
    name: &'static str,
    repo: &'static str,
    filename: &'static str,
    size_bytes: u64,
    recommended: bool,
    note: &'static str,
    tags: &'static [&'static str],
}

const PRESET_DEFS: &[PresetDef] = &[
    PresetDef {
        id: "qwen2_5_3b_q4_k_m",
        name: "Qwen2.5 3B Instruct (Q4_K_M)",
        repo: "Qwen/Qwen2.5-3B-Instruct-GGUF",
        filename: "qwen2.5-3b-instruct-q4_k_m.gguf",
        size_bytes: 2_104_932_768,
        recommended: true,
        note: "综合推荐：支持中英日韩多语歌词 JSON 批量翻译、台词快捷翻译与 AI 对话，格式稳定性高。",
        tags: &["推荐", "歌词/台词翻译", "通用对话"],
    },
    PresetDef {
        id: "qwen2_5_1_5b_q4_k_m",
        name: "Qwen2.5 1.5B Instruct (Q4_K_M)",
        repo: "Qwen/Qwen2.5-1.5B-Instruct-GGUF",
        filename: "qwen2.5-1.5b-instruct-q4_k_m.gguf",
        size_bytes: 1_117_320_736,
        recommended: false,
        note: "轻量极速版（约 1.04 GB）：低显存或纯 CPU 笔记本也能流畅运行。",
        tags: &["轻量", "CPU 友好", "翻译"],
    },
    PresetDef {
        id: "hy_mt1_5_1_8b_q8_0",
        name: "混元翻译 HY-MT1.5 1.8B (Q8_0)",
        repo: "tencent/HY-MT1.5-1.8B-GGUF",
        filename: "HY-MT1.5-1.8B-Q8_0.gguf",
        size_bytes: 1_908_528_288,
        recommended: false,
        note: "腾讯混元专精翻译模型（高精度 Q8_0），适合台词/歌词多语互译。",
        tags: &["专用翻译", "高精度"],
    },
    PresetDef {
        id: "hy_mt1_5_1_8b_q4_k_m",
        name: "混元翻译 HY-MT1.5 1.8B (Q4_K_M)",
        repo: "tencent/HY-MT1.5-1.8B-GGUF",
        filename: "HY-MT1.5-1.8B-Q4_K_M.gguf",
        size_bytes: 1_133_080_512,
        recommended: false,
        note: "腾讯混元专精翻译轻量版（约 1.06 GB），翻译速度快且占用低。",
        tags: &["专用翻译", "轻量"],
    },
];

pub fn models_dir(settings: &Settings) -> PathBuf {
    let base = if settings.paths.models_root.trim().is_empty() {
        paths::resolve().models_root
    } else {
        settings.paths.models_root.clone()
    };
    PathBuf::from(base).join("_local_llm")
}

pub fn runtime_dir(settings: &Settings) -> PathBuf {
    let base = if settings.engine.install_root.trim().is_empty() {
        paths::resolve().engines_root
    } else {
        settings.engine.install_root.clone()
    };
    PathBuf::from(base).join("_llama_server")
}

pub fn list_presets(settings: &Settings) -> Vec<LocalLlmPreset> {
    let dir = models_dir(settings);
    PRESET_DEFS
        .iter()
        .map(|def| {
            let local = dir.join(def.filename);
            let installed = fs::metadata(&local).is_ok_and(|m| m.is_file() && m.len() > 0);
            LocalLlmPreset {
                id: def.id.to_string(),
                name: def.name.to_string(),
                repo: def.repo.to_string(),
                filename: def.filename.to_string(),
                size_bytes: def.size_bytes,
                recommended: def.recommended,
                note: def.note.to_string(),
                tags: def.tags.iter().map(|t| (*t).to_string()).collect(),
                installed,
                local_path: local.display().to_string(),
                download_url: format!("https://huggingface.co/{}/resolve/main/{}", def.repo, def.filename),
            }
        })
        .collect()
}

pub fn find_server_exe(dir: &Path) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "llama-server.exe" } else { "llama-server" };
    let direct = dir.join(exe_name);
    if direct.is_file() {
        return Some(direct);
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return None;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            let nested = p.join(exe_name);
            if nested.is_file() {
                return Some(nested);
            }
        }
    }
    None
}

fn read_runtime_version(dir: &Path) -> String {
    fs::read_to_string(dir.join(".version"))
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

pub fn resolve_selected_model(settings: &Settings) -> Option<(String, PathBuf)> {
    let custom = settings.ai.local_custom_gguf.trim();
    if !custom.is_empty() {
        let p = PathBuf::from(custom);
        if fs::metadata(&p).is_ok_and(|m| m.is_file() && m.len() > 0) {
            let label = p
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "local-custom".into());
            return Some((label, p));
        }
    }
    let presets = list_presets(settings);
    let wanted_id = if settings.ai.local_model_id.trim().is_empty() {
        DEFAULT_LOCAL_LLM_PRESET_ID
    } else {
        settings.ai.local_model_id.trim()
    };
    if let Some(hit) = presets.iter().find(|p| p.id == wanted_id && p.installed) {
        return Some((hit.id.clone(), PathBuf::from(&hit.local_path)));
    }
    presets
        .into_iter()
        .find(|p| p.installed)
        .map(|p| (p.id, PathBuf::from(p.local_path)))
}

#[derive(Debug, Clone)]
pub struct LlamaReleaseAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
    /// 官方公布的 sha256。安装包可能经第三方加速站下载，必须核对
    pub sha256: Option<String>,
}

fn cuda_driver_major(driver: Option<&str>) -> Option<u32> {
    driver?.trim().split('.').next()?.trim().parse::<u32>().ok()
}

/// 从 llama.cpp Releases 资产中按真实硬件选出匹配的 Windows 二进制包及（CUDA 场景下的）cudart 依赖包。
pub fn pick_llama_assets<'a>(
    assets: &'a [LlamaReleaseAsset],
    backend: &str,
    cuda_driver: Option<&str>,
) -> Option<(&'a LlamaReleaseAsset, Option<&'a LlamaReleaseAsset>)> {
    let lower_matches = |a: &LlamaReleaseAsset, sub: &str| a.name.to_ascii_lowercase().contains(sub);
    let pick_pair = |bin_sub: &str, cudart_sub: Option<&str>| -> Option<(&'a LlamaReleaseAsset, Option<&'a LlamaReleaseAsset>)> {
        let bin = assets.iter().find(|a| {
            !lower_matches(a, "cudart-")
                && lower_matches(a, "-bin-win-")
                && lower_matches(a, "-x64.zip")
                && lower_matches(a, bin_sub)
        })?;
        let cudart = cudart_sub.and_then(|sub| {
            assets
                .iter()
                .find(|a| lower_matches(a, "cudart-llama-bin-win-") && lower_matches(a, "-x64.zip") && lower_matches(a, sub))
        });
        Some((bin, cudart))
    };

    match backend {
        "cuda" => {
            let prefer_12 = cuda_driver_major(cuda_driver).is_some_and(|m| m < 580);
            if prefer_12 {
                pick_pair("-cuda-12.", Some("-cuda-12."))
                    .or_else(|| pick_pair("-cuda-13.", Some("-cuda-13.")))
                    .or_else(|| pick_pair("-vulkan-", None))
                    .or_else(|| pick_pair("-cpu-", None))
            } else {
                pick_pair("-cuda-13.", Some("-cuda-13."))
                    .or_else(|| pick_pair("-cuda-12.", Some("-cuda-12.")))
                    .or_else(|| pick_pair("-vulkan-", None))
                    .or_else(|| pick_pair("-cpu-", None))
            }
        }
        "vulkan" => pick_pair("-vulkan-", None).or_else(|| pick_pair("-cpu-", None)),
        _ => pick_pair("-cpu-", None),
    }
}

fn effective_local_backend(configured: &str, runtime_dir: Option<&Path>) -> String {
    let trimmed = configured.trim();
    let resolved = if trimmed.is_empty() || trimmed == "auto" {
        crate::hardware::detect().recommended_backend
    } else {
        trimmed.to_string()
    };
    if resolved == "cuda" {
        if let Some(dir) = runtime_dir {
            if let Ok(entries) = fs::read_dir(dir) {
                let has_cuda_dll = entries.flatten().any(|e| {
                    let n = e.file_name().to_string_lossy().to_ascii_lowercase();
                    n.contains("cuda") || n.starts_with("cublas")
                });
                let has_vulkan_dll = fs::read_dir(dir).ok().is_some_and(|es| {
                    es.flatten()
                        .any(|e| e.file_name().to_string_lossy().to_ascii_lowercase().contains("vulkan"))
                });
                if !has_cuda_dll && has_vulkan_dll {
                    return "vulkan".into();
                }
                if !has_cuda_dll {
                    return "cpu".into();
                }
            }
        }
    }
    resolved
}

fn emit_progress(app: Option<&AppHandle>, stage: &str, downloaded: u64, total: u64, message: &str) {
    if let Some(app) = app {
        let _ = app.emit(
            "local-llm-progress",
            serde_json::json!({
                "stage": stage,
                "downloaded": downloaded,
                "total": total,
                "message": message,
            }),
        );
    }
}

async fn wait_cancel(cancel: &AtomicBool) {
    while !cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn fetch_llama_releases() -> Option<Vec<(String, Vec<LlamaReleaseAsset>)>> {
    let client = reqwest::Client::builder().user_agent(USER_AGENT).timeout(Duration::from_secs(15)).build().ok()?;
    let resp = client
        .get(LLAMA_CPP_RELEASES_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let releases: Vec<serde_json::Value> = resp.json().await.ok()?;
    Some(
        releases
            .iter()
            .filter_map(|release| {
                let assets = release.get("assets")?.as_array()?.iter().filter_map(|a| {
                    Some(LlamaReleaseAsset {
                        name: a.get("name")?.as_str()?.to_string(),
                        url: a.get("browser_download_url")?.as_str()?.to_string(),
                        size: a.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
                        sha256: a.get("digest").and_then(|v| v.as_str()).and_then(|v| v.strip_prefix("sha256:")).map(str::to_string),
                    })
                });
                Some((release.get("tag_name")?.as_str()?.to_string(), assets.collect()))
            })
            .collect(),
    )
}

/// 查不到最新版时使用的已验证版本
fn known_llama_release() -> (String, Vec<LlamaReleaseAsset>) {
    const TAG: &str = "b13683";
    let assets = KNOWN_LLAMA_ASSETS
        .iter()
        .map(|(name, size, sha256)| LlamaReleaseAsset {
            name: (*name).into(),
            url: format!("https://github.com/ggml-org/llama.cpp/releases/download/{TAG}/{name}"),
            size: *size,
            sha256: Some((*sha256).into()),
        })
        .collect();
    (TAG.into(), assets)
}

/// 下载一个发布包；上次已经下完的直接用，不重复下载
async fn fetch_asset(
    app: &AppHandle,
    asset: &LlamaReleaseAsset,
    downloads: &Path,
    cancel: &AtomicBool,
    prefer_mirror: bool,
) -> CmdResult<PathBuf> {
    let path = downloads.join(&asset.name);
    let intact = || match &asset.sha256 {
        Some(want) => crate::downloader::sha256_file(&path).is_ok_and(|actual| actual.eq_ignore_ascii_case(want)),
        None => asset.size > 0 && fs::metadata(&path).is_ok_and(|meta| meta.len() == asset.size),
    };
    if path.exists() && intact() {
        return Ok(path);
    }
    let message = format!("正在下载 {}", asset.name);
    emit_progress(Some(app), "download", 0, asset.size, &message);
    crate::proxy::download_with_progress_with_mirror(
        &asset.url,
        &path.display().to_string(),
        cancel,
        prefer_mirror,
        |downloaded, total| emit_progress(Some(app), "download", downloaded, total, &message),
    )
    .await?;
    if asset.sha256.is_some() && !intact() {
        let _ = fs::remove_file(&path);
        return Err(CommandError::operational(
            "checksum",
            format!("{} 和官方校验值不一致，已删除，请重试", asset.name),
            "install_local_llm_runtime",
        ));
    }
    Ok(path)
}

pub async fn install_runtime(
    app: AppHandle,
    settings: Settings,
    cancel: Arc<AtomicBool>,
) -> CmdResult<String> {
    let hw = crate::hardware::detect();
    let backend = if settings.ai.local_backend.trim().is_empty() || settings.ai.local_backend == "auto" {
        hw.recommended_backend.clone()
    } else {
        settings.ai.local_backend.clone()
    };
    emit_progress(Some(&app), "checking", 0, 0, "正在查询 llama.cpp 最新版…");
    // GitHub 接口在国内经常连不上或被限流，查不到新版就用内置的已知版本，不让部署卡在这一步
    let releases = tokio::select! {
        _ = wait_cancel(&cancel) => return Err(CommandError::cancelled("install_local_llm_runtime")),
        found = fetch_llama_releases() => found.unwrap_or_default(),
    };
    let selected = releases.into_iter().chain([known_llama_release()]).find_map(|(tag, assets)| {
        let (bin, cudart) = pick_llama_assets(&assets, &backend, hw.cuda_driver.as_deref())?;
        Some((tag, bin.clone(), cudart.cloned()))
    });
    let Some((tag, bin_asset, cudart_asset)) = selected else {
        return Err(CommandError::operational(
            "not_found",
            format!("未在 llama.cpp 最新版本中找到适用于 {backend} 的 Windows 安装包"),
            "install_local_llm_runtime",
        ));
    };

    let dest = runtime_dir(&settings);
    let staging = dest.with_file_name("_llama_server.staging");
    let old = dest.with_file_name("_llama_server.old");
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_dir_all(&old);
    if let Some(parent) = dest.parent() {
        paths::ensure_dir(&parent.display().to_string())
            .map_err(|e| CommandError::operational("io", format!("无法创建安装目录：{e}"), "install_local_llm_runtime"))?;
    }
    let downloads = PathBuf::from(paths::resolve().downloads_dir);
    fs::create_dir_all(&downloads).ok();

    let mut packages = Vec::new();
    for asset in std::iter::once(&bin_asset).chain(&cudart_asset) {
        packages.push(fetch_asset(&app, asset, &downloads, &cancel, settings.prefer_china_mirror).await?);
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(CommandError::cancelled("install_local_llm_runtime"));
    }

    emit_progress(Some(&app), "extract", 100, 100, "正在解压 llama-server…");
    for package in &packages {
        if let Err(err) = crate::engine::extract_zip(package, &staging) {
            // 压缩包损坏时删掉，重试才会重新下载
            let _ = fs::remove_file(package);
            let _ = fs::remove_dir_all(&staging);
            return Err(err);
        }
    }
    if find_server_exe(&staging).is_none() {
        let _ = fs::remove_dir_all(&staging);
        return Err(CommandError::operational(
            "invalid",
            "解压后未找到 llama-server.exe",
            "install_local_llm_runtime",
        ));
    }
    let _ = fs::write(staging.join(".version"), &tag);
    if dest.exists() {
        fs::rename(&dest, &old).map_err(|e| {
            let _ = fs::remove_dir_all(&staging);
            CommandError::operational("io", format!("无法替换旧版 llama-server（请先停止本地模型）：{e}"), "install_local_llm_runtime")
        })?;
        if let Err(e) = fs::rename(&staging, &dest) {
            let _ = fs::rename(&old, &dest);
            return Err(CommandError::operational("io", format!("落位 llama-server 失败：{e}"), "install_local_llm_runtime"));
        }
        let _ = fs::remove_dir_all(&old);
    } else {
        fs::rename(&staging, &dest).map_err(|e| {
            let _ = fs::remove_dir_all(&staging);
            CommandError::operational("io", format!("落位 llama-server 失败：{e}"), "install_local_llm_runtime")
        })?;
    }
    for package in &packages {
        let _ = fs::remove_file(package);
    }
    emit_progress(Some(&app), "ready", 100, 100, &format!("本地文本引擎已就绪（{tag}）"));
    Ok(tag)
}

pub async fn download_preset_model(
    app: AppHandle,
    settings: Settings,
    preset_id: String,
    cancel: Arc<AtomicBool>,
) -> CmdResult<String> {
    let presets = list_presets(&settings);
    let Some(preset) = presets.into_iter().find(|p| p.id == preset_id) else {
        return Err(CommandError::operational(
            "not_found",
            format!("未知内置本地模型：{preset_id}"),
            "download_local_llm_model",
        ));
    };
    if preset.installed {
        return Ok(preset.local_path);
    }
    let dir = models_dir(&settings);
    paths::ensure_dir(&dir.display().to_string())
        .map_err(|e| CommandError::operational("io", format!("无法创建模型目录：{e}"), "download_local_llm_model"))?;
    emit_progress(
        Some(&app),
        "download",
        0,
        preset.size_bytes,
        &format!("正在下载 {}", preset.name),
    );
    // 不能用 download_url_to_file_with_mirror：它发的事件没有 stage 和 message，界面会显示 undefined
    crate::proxy::download_with_progress_with_mirror(
        &preset.download_url,
        &preset.local_path,
        &cancel,
        settings.prefer_china_mirror,
        |downloaded, total| {
            emit_progress(Some(&app), "download", downloaded, total, &format!("正在下载 {}", preset.name));
        },
    )
    .await?;
    emit_progress(Some(&app), "ready", preset.size_bytes, preset.size_bytes, &format!("{} 已下载完成", preset.name));
    Ok(preset.local_path)
}

/// 按硬件自动决定上下文长度，依次尝试，不需要用户填写。
/// 助手的工具说明就要七八千 token，所以从 16384 起步；显存 8 GB 以上用满 32768（多占约 1 GB）。
/// 放不下时再退一档，至少保证翻译可用。
fn context_candidates(backend: &str, vram_bytes: Option<u64>) -> Vec<u64> {
    let roomy = backend != "cpu" && vram_bytes.is_some_and(|bytes| bytes >= 7_500 * 1024 * 1024);
    if roomy { vec![32768, 16384, 8192] } else { vec![16384, 8192] }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn find_free_local_port(start: u16) -> Option<u16> {
    (start..start + 40).find(|p| TcpListener::bind(("127.0.0.1", *p)).is_ok())
}

struct LocalLlmInner {
    child: Option<Child>,
    port: Option<u16>,
    model_id: String,
    model_path: String,
    backend: String,
    /// 按硬件选定的上下文，和实际启动成功的上下文（显存不够时会更小）
    wanted_context: u64,
    context: u64,
    last_error: Option<String>,
    stderr_tail: Vec<String>,
    generation: u64,
}

pub struct LocalLlmState {
    inner: Arc<Mutex<LocalLlmInner>>,
    job: Mutex<Option<Job>>,
    start_lock: Arc<tokio::sync::Mutex<()>>,
    in_flight: Arc<AtomicUsize>,
    last_used_ms: Arc<AtomicU64>,
    cancel_download: Mutex<Option<Arc<AtomicBool>>>,
}

pub struct LocalLlmRequestGuard {
    state: Arc<LocalLlmState>,
}

impl Drop for LocalLlmRequestGuard {
    fn drop(&mut self) {
        self.state.last_used_ms.store(now_epoch_ms(), Ordering::Relaxed);
        self.state.in_flight.fetch_sub(1, Ordering::Relaxed);
    }
}

impl LocalLlmState {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Arc::new(Mutex::new(LocalLlmInner {
                child: None,
                port: None,
                model_id: String::new(),
                model_path: String::new(),
                backend: String::new(),
                wanted_context: 0,
                context: 0,
                last_error: None,
                stderr_tail: Vec::new(),
                generation: 0,
            })),
            job: Mutex::new(None),
            start_lock: Arc::new(tokio::sync::Mutex::new(())),
            in_flight: Arc::new(AtomicUsize::new(0)),
            last_used_ms: Arc::new(AtomicU64::new(0)),
            cancel_download: Mutex::new(None),
        })
    }

    pub fn track_request(self: &Arc<Self>, base_url: &str) -> Option<LocalLlmRequestGuard> {
        let port = self.inner.lock().unwrap().port?;
        let is_managed = base_url.contains(&format!("127.0.0.1:{port}")) || base_url.contains(&format!("localhost:{port}"));
        if !is_managed {
            return None;
        }
        self.in_flight.fetch_add(1, Ordering::Relaxed);
        self.last_used_ms.store(now_epoch_ms(), Ordering::Relaxed);
        Some(LocalLlmRequestGuard { state: self.clone() })
    }

    pub fn set_download_cancel(&self, cancel: Option<Arc<AtomicBool>>) -> CmdResult<()> {
        let mut slot = self.cancel_download.lock().unwrap();
        if cancel.is_some() && slot.is_some() {
            return Err(CommandError::operational("busy", "已有本地文本模型下载任务进行中", "local_llm"));
        }
        *slot = cancel;
        Ok(())
    }

    pub fn cancel_active_download(&self) {
        if let Some(flag) = self.cancel_download.lock().unwrap().as_ref() {
            flag.store(true, Ordering::Relaxed);
        }
    }

    pub fn status(&self, settings: &Settings) -> LocalLlmStatus {
        let rt_dir = runtime_dir(settings);
        let exe = find_server_exe(&rt_dir);
        let version = read_runtime_version(&rt_dir);
        let presets = list_presets(settings);
        let selected = resolve_selected_model(settings);

        let mut inner = self.inner.lock().unwrap();
        let mut alive = false;
        let mut pid = None;
        if let Some(child) = inner.child.as_mut() {
            match child.try_wait() {
                Ok(None) => {
                    alive = true;
                    pid = Some(child.id());
                }
                Ok(Some(_)) | Err(_) => {
                    inner.child = None;
                    inner.port = None;
                }
            }
        }
        let backend = if alive && !inner.backend.is_empty() {
            inner.backend.clone()
        } else {
            effective_local_backend(&settings.ai.local_backend, exe.as_ref().and_then(|p| p.parent()))
        };
        let (active_id, active_path) = if alive {
            (inner.model_id.clone(), inner.model_path.clone())
        } else {
            selected
                .map(|(id, path)| (id, path.display().to_string()))
                .unwrap_or_else(|| (settings.ai.local_model_id.clone(), String::new()))
        };
        LocalLlmStatus {
            ready: exe.is_some() && !active_path.is_empty(),
            runtime_installed: exe.is_some(),
            runtime_dir: rt_dir.display().to_string(),
            server_exe: exe.map(|p| p.display().to_string()).unwrap_or_default(),
            runtime_version: version,
            running: alive,
            healthy: alive,
            port: if alive { inner.port } else { None },
            pid,
            active_model_id: active_id,
            active_model_path: active_path,
            backend,
            presets,
            last_error: inner.last_error.clone(),
        }
    }

    pub fn stop(&self, app: Option<&AppHandle>) {
        let mut inner = self.inner.lock().unwrap();
        inner.generation = inner.generation.wrapping_add(1);
        if let Some(mut child) = inner.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        inner.port = None;
        drop(inner);
        *self.job.lock().unwrap() = None;
        if let Some(app) = app {
            let _ = app.emit("local-llm-status", serde_json::json!({ "running": false }));
        }
    }

    pub async fn ensure_running(self: &Arc<Self>, app: AppHandle, settings: Settings) -> CmdResult<LocalLlmEndpoint> {
        let _guard = self.start_lock.lock().await;
        let rt_dir = runtime_dir(&settings);
        let Some(server_exe) = find_server_exe(&rt_dir) else {
            return Err(CommandError::operational(
                "ai_not_configured",
                "尚未安装本地文本推理引擎（llama-server），请先到 设置 → AI 助手 点击「一键安装」",
                "ensure_local_llm_running",
            ));
        };
        let Some((model_id, model_path)) = resolve_selected_model(&settings) else {
            return Err(CommandError::operational(
                "ai_not_configured",
                "尚未下载本地文本模型，请先到 设置 → AI 助手 下载推荐的 Qwen2.5 或 HY-MT 翻译模型",
                "ensure_local_llm_running",
            ));
        };
        let model_path_str = model_path.display().to_string();
        let backend = effective_local_backend(&settings.ai.local_backend, server_exe.parent());
        let contexts = context_candidates(&backend, crate::hardware::nvidia_total_memory());

        // 若已以相同模型与后端运行且健康，直接复用并刷新活跃时间
        let reuse = {
            let mut inner = self.inner.lock().unwrap();
            let same = inner.model_path == model_path_str && inner.backend == backend && inner.wanted_context == contexts[0];
            let alive = inner.child.as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None)));
            if same && alive {
                inner.port.map(|port| (port, inner.child.as_ref().map(|c| c.id()), inner.context))
            } else {
                None
            }
        };
        if let Some((port, pid, context_tokens)) = reuse {
            if health_ok(port).await {
                self.last_used_ms.store(now_epoch_ms(), Ordering::Relaxed);
                return Ok(LocalLlmEndpoint {
                    base_url: format!("http://127.0.0.1:{port}/v1"),
                    api_key: String::new(),
                    model: model_id,
                    port,
                    pid,
                    backend,
                    context_tokens,
                });
            }
        }

        let last = contexts.len() - 1;
        for (index, context) in contexts.iter().copied().enumerate() {
            match self
                .start_server(&app, &settings, &server_exe, &model_id, &model_path, &backend, contexts[0], context)
                .await
            {
                Err(err) if index < last && err.code == "spawn_exited" => continue,
                result => return result,
            }
        }
        unreachable!("最后一个候选必定返回")
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_server(
        self: &Arc<Self>,
        app: &AppHandle,
        settings: &Settings,
        server_exe: &Path,
        model_id: &str,
        model_path: &Path,
        backend: &str,
        wanted_context: u64,
        context: u64,
    ) -> CmdResult<LocalLlmEndpoint> {
        self.stop(None);
        let port = find_free_local_port(DEFAULT_LOCAL_LLM_PORT).ok_or_else(|| {
            CommandError::operational("port", "没有可用的本地文本服务端口", "ensure_local_llm_running")
        })?;

        let ngl = if backend == "cpu" { "0" } else { "99" };
        let work_dir = server_exe.parent().unwrap_or(Path::new("."));
        let mut cmd = Command::new(server_exe);
        cmd.arg("-m")
            .arg(model_path)
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(port.to_string())
            .arg("-c")
            .arg(context.to_string())
            // 只有本软件自己用，不分槽，整段上下文都给一个请求
            .arg("--parallel")
            .arg("1")
            .arg("-ngl")
            .arg(ngl)
            .arg("--alias")
            .arg(model_id)
            .current_dir(work_dir)
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd.spawn().map_err(|e| {
            CommandError::operational("spawn", format!("启动本地文本引擎失败：{e}"), "ensure_local_llm_running")
        })?;
        let pid = child.id();
        if let Ok(job) = Job::new() {
            let _ = job.assign(&child);
            *self.job.lock().unwrap() = Some(job);
        }
        if let Some(stderr) = child.stderr.take() {
            let inner = self.inner.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let mut guard = inner.lock().unwrap();
                    guard.stderr_tail.push(line);
                    if guard.stderr_tail.len() > 80 {
                        let extra = guard.stderr_tail.len() - 60;
                        guard.stderr_tail.drain(0..extra);
                    }
                }
            });
        }

        let generation = {
            let mut inner = self.inner.lock().unwrap();
            inner.generation = inner.generation.wrapping_add(1);
            let gen = inner.generation;
            inner.child = Some(child);
            inner.port = Some(port);
            inner.model_id = model_id.to_string();
            inner.model_path = model_path.display().to_string();
            inner.backend = backend.to_string();
            inner.wanted_context = wanted_context;
            inner.context = context;
            inner.last_error = None;
            inner.stderr_tail.clear();
            gen
        };
        self.last_used_ms.store(now_epoch_ms(), Ordering::Relaxed);

        let deadline = SystemTime::now() + Duration::from_secs(60);
        loop {
            {
                let mut inner = self.inner.lock().unwrap();
                let exited = inner.child.as_mut().and_then(|c| c.try_wait().ok().flatten());
                if let Some(code) = exited {
                    let tail = inner.stderr_tail.iter().rev().take(6).cloned().collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" | ");
                    let msg = format!("本地文本引擎提前退出（{code}）{}", if tail.is_empty() { String::new() } else { format!("：{tail}") });
                    inner.child = None;
                    inner.port = None;
                    inner.last_error = Some(msg.clone());
                    return Err(CommandError::operational("spawn_exited", msg, "ensure_local_llm_running"));
                }
            }
            if health_ok(port).await {
                break;
            }
            if SystemTime::now() >= deadline {
                self.stop(Some(app));
                return Err(CommandError::operational("timeout", "本地文本模型加载超时（60s）", "ensure_local_llm_running"));
            }
            tokio::time::sleep(Duration::from_millis(350)).await;
        }

        self.last_used_ms.store(now_epoch_ms(), Ordering::Relaxed);
        let _ = app.emit("local-llm-status", serde_json::json!({ "running": true, "port": port, "modelId": model_id }));

        // 闲置自动停止释放显存，避免长时间与音频/音乐大模型争抢显存
        let idle_sec = settings.ai.local_idle_unload_sec;
        if idle_sec > 0 {
            let state = self.clone();
            let app_clone = app.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    let current_gen = state.inner.lock().unwrap().generation;
                    if current_gen != generation {
                        break;
                    }
                    if state.in_flight.load(Ordering::Relaxed) > 0 {
                        continue;
                    }
                    let last = state.last_used_ms.load(Ordering::Relaxed);
                    if last > 0 && now_epoch_ms().saturating_sub(last) >= idle_sec * 1000 {
                        let mut should_stop = false;
                        {
                            let inner = state.inner.lock().unwrap();
                            if inner.generation == generation && inner.child.is_some() {
                                should_stop = true;
                            }
                        }
                        if should_stop {
                            state.stop(Some(&app_clone));
                        }
                        break;
                    }
                }
            });
        }

        Ok(LocalLlmEndpoint {
            base_url: format!("http://127.0.0.1:{port}/v1"),
            api_key: String::new(),
            model: model_id.to_string(),
            port,
            pid: Some(pid),
            backend: backend.to_string(),
            context_tokens: context,
        })
    }
}

async fn health_ok(port: u16) -> bool {
    let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(2)).build() else {
        return false;
    };
    client
        .get(format!("http://127.0.0.1:{port}/health"))
        .send()
        .await
        .is_ok_and(|resp| resp.status().is_success())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_asset(name: &str) -> LlamaReleaseAsset {
        LlamaReleaseAsset {
            name: name.into(),
            url: format!("https://example.com/{name}"),
            sha256: None,
            size: 100,
        }
    }

    #[test]
    fn known_release_covers_every_backend() {
        let (tag, assets) = known_llama_release();
        for (backend, driver, expected) in [
            ("cuda", Some("590.1"), "cuda-13.5"),
            ("cuda", Some("560.1"), "cuda-12.4"),
            ("vulkan", None, "vulkan"),
            ("cpu", None, "cpu"),
        ] {
            let (bin, cudart) = pick_llama_assets(&assets, backend, driver).unwrap();
            assert!(bin.name.contains(expected) && bin.name.contains(&tag));
            assert_eq!(cudart.is_some(), backend == "cuda");
            assert!(bin.sha256.as_ref().is_some_and(|sha| sha.len() == 64));
        }
    }

    #[test]
    fn picks_cuda_and_cudart_pair_based_on_driver_version() {
        let assets = vec![
            fake_asset("cudart-llama-bin-win-cuda-12.4-x64.zip"),
            fake_asset("cudart-llama-bin-win-cuda-13.5-x64.zip"),
            fake_asset("llama-b13331-bin-win-cpu-x64.zip"),
            fake_asset("llama-b13331-bin-win-cuda-12.4-x64.zip"),
            fake_asset("llama-b13331-bin-win-cuda-13.5-x64.zip"),
            fake_asset("llama-b13331-bin-win-vulkan-x64.zip"),
        ];
        let (bin_new, rt_new) = pick_llama_assets(&assets, "cuda", Some("590.10")).unwrap();
        assert_eq!(bin_new.name, "llama-b13331-bin-win-cuda-13.5-x64.zip");
        assert_eq!(rt_new.unwrap().name, "cudart-llama-bin-win-cuda-13.5-x64.zip");

        let (bin_old, rt_old) = pick_llama_assets(&assets, "cuda", Some("566.36")).unwrap();
        assert_eq!(bin_old.name, "llama-b13331-bin-win-cuda-12.4-x64.zip");
        assert_eq!(rt_old.unwrap().name, "cudart-llama-bin-win-cuda-12.4-x64.zip");

        let (bin_cpu, rt_cpu) = pick_llama_assets(&assets, "cpu", None).unwrap();
        assert_eq!(bin_cpu.name, "llama-b13331-bin-win-cpu-x64.zip");
        assert!(rt_cpu.is_none());
    }

    #[test]
    fn context_is_large_enough_for_the_assistant_and_falls_back() {
        const GB: u64 = 1024 * 1024 * 1024;
        assert_eq!(context_candidates("cuda", Some(8 * GB)), vec![32768, 16384, 8192]);
        assert_eq!(context_candidates("cuda", Some(6 * GB)), vec![16384, 8192]);
        assert_eq!(context_candidates("cpu", Some(24 * GB)), vec![16384, 8192]);
        assert_eq!(context_candidates("vulkan", None), vec![16384, 8192]);
    }

    #[test]
    fn presets_resolve_paths_inside_models_root() {
        let mut settings = Settings::default_from_paths();
        let dir = tempfile::tempdir().unwrap();
        settings.paths.models_root = dir.path().display().to_string();
        let list = list_presets(&settings);
        assert!(list.len() >= 4);
        let rec = list.iter().find(|p| p.recommended).unwrap();
        assert_eq!(rec.id, DEFAULT_LOCAL_LLM_PRESET_ID);
        assert!(!rec.installed);
        assert!(rec.local_path.contains("_local_llm"));
    }
}
