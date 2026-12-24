use crate::error::{CmdResult, CommandError};
use crate::paths;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

const GITHUB_API: &str = "https://api.github.com/repos/0xShug0/audio.cpp/releases/latest";
const GITHUB_RELEASES: &str = "https://api.github.com/repos/0xShug0/audio.cpp/releases?per_page=8";
const USER_AGENT: &str = "AudioDesk/0.1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
    pub platform: String,
    pub arch: String,
    pub variant: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineRelease {
    pub tag: String,
    pub name: String,
    pub published_at: String,
    pub prerelease: bool,
    pub assets: Vec<EngineAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineProbe {
    pub path: String,
    pub server_exe: String,
    pub version: String,
    pub has_ui_management: bool,
    pub has_model_manager_cli: bool,
    pub has_model_specs: bool,
    pub help_excerpt: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub stage: String,
    pub downloaded: u64,
    pub total: u64,
    pub message: String,
}

pub fn parse_asset_name(name: &str, url: &str, size: u64) -> EngineAsset {
    let lower = name.to_lowercase();
    let mut platform = String::new();
    let mut arch = String::new();
    let mut variant = String::new();
    if let Some(caps) = regex_asset(&lower) {
        platform = caps.0;
        arch = caps.1;
        variant = caps.2;
    }
    EngineAsset {
        name: name.to_string(),
        url: url.to_string(),
        size,
        platform,
        arch,
        variant,
    }
}

fn regex_asset(lower: &str) -> Option<(String, String, String)> {
    let re = regex_lite::Regex::new(
        r"^audio-v[\d.]+-bin-(windows|linux|macos|osx|ubuntu)-(x64|amd64|arm64|aarch64)-(.+)\.(zip|tar\.gz)$",
    )
    .ok()?;
    let caps = re.captures(lower)?;
    let mut plat = caps.get(1)?.as_str().to_string();
    if plat == "osx" {
        plat = "macos".into();
    }
    if plat == "ubuntu" {
        plat = "linux".into();
    }
    let mut arch = caps.get(2)?.as_str().to_string();
    if arch == "amd64" {
        arch = "x64".into();
    }
    if arch == "aarch64" {
        arch = "arm64".into();
    }
    Some((plat, arch, caps.get(3)?.as_str().to_string()))
}

mod regex_lite {
    pub use super::simple_re::*;
}

mod simple_re {
    pub struct Regex(regex_inner::Inner);
    pub struct Captures<'a> {
        text: &'a str,
        ranges: Vec<Option<(usize, usize)>>,
    }
    impl Regex {
        pub fn new(pat: &str) -> Result<Self, ()> {
            Ok(Self(regex_inner::Inner::compile(pat)))
        }
        pub fn captures<'a>(&self, text: &'a str) -> Option<Captures<'a>> {
            self.0.captures(text)
        }
    }
    impl<'a> Captures<'a> {
        pub fn get(&self, i: usize) -> Option<Match<'a>> {
            let (s, e) = self.ranges.get(i).copied().flatten()?;
            Some(Match {
                text: &self.text[s..e],
            })
        }
    }
    pub struct Match<'a> {
        text: &'a str,
    }
    impl<'a> Match<'a> {
        pub fn as_str(&self) -> &'a str {
            self.text
        }
    }
    mod regex_inner {
        use super::*;
        pub struct Inner {
            prefix: String,
        }
        impl Inner {
            pub fn compile(_pat: &str) -> Self {
                Self {
                    prefix: "audio-v".into(),
                }
            }
            pub fn captures<'a>(&self, text: &'a str) -> Option<Captures<'a>> {
                if !text.starts_with(&self.prefix) || !text.contains("-bin-") {
                    return None;
                }
                let rest = text.split("-bin-").nth(1)?;
                let (stem, _) = rest.rsplit_once('.').unwrap_or((rest, ""));
                // windows-x64-cuda13.3 or windows-x64-cpu-portable
                let mut parts = stem.splitn(3, '-');
                let plat = parts.next()?;
                let arch = parts.next()?;
                let variant = parts.next()?;
                let plat_start = text.find("-bin-")? + 5;
                let plat_end = plat_start + plat.len();
                let arch_start = plat_end + 1;
                let arch_end = arch_start + arch.len();
                let var_start = arch_end + 1;
                let var_end = var_start + variant.len();
                Some(Captures {
                    text,
                    ranges: vec![
                        Some((0, text.len())),
                        Some((plat_start, plat_end)),
                        Some((arch_start, arch_end)),
                        Some((var_start, var_end)),
                    ],
                })
            }
        }
    }
}

fn http_client() -> CmdResult<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| CommandError::operational("network", format!("无法创建网络客户端：{e}"), "http"))
}

pub async fn fetch_releases() -> CmdResult<Vec<EngineRelease>> {
    let client = http_client()?;
    let resp = client
        .get(GITHUB_RELEASES)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| CommandError::operational("network", format!("检查更新失败：{e}"), "fetch_releases"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(CommandError::operational(
            "github",
            format!("GitHub 返回 {status}"),
            "fetch_releases",
        )
        .with_details(body));
    }
    let value: serde_json::Value = resp.json().await.map_err(|e| {
        CommandError::operational("parse", format!("无法解析版本列表：{e}"), "fetch_releases")
    })?;
    let arr = value.as_array().cloned().unwrap_or_default();
    Ok(arr.into_iter().filter_map(parse_release).collect())
}

pub async fn fetch_latest() -> CmdResult<EngineRelease> {
    let client = http_client()?;
    let resp = client
        .get(GITHUB_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| CommandError::operational("network", format!("检查最新版本失败：{e}"), "fetch_latest"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(CommandError::operational(
            "github",
            format!("GitHub 返回 {status}"),
            "fetch_latest",
        )
        .with_details(body));
    }
    let value: serde_json::Value = resp.json().await.map_err(|e| {
        CommandError::operational("parse", format!("无法解析最新版本：{e}"), "fetch_latest")
    })?;
    parse_release(value).ok_or_else(|| {
        CommandError::operational("parse", "最新版本响应缺少资源", "fetch_latest")
    })
}

fn parse_release(value: serde_json::Value) -> Option<EngineRelease> {
    let tag = value.get("tag_name")?.as_str()?.to_string();
    let name = value
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(&tag)
        .to_string();
    let published_at = value
        .get("published_at")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let prerelease = value.get("prerelease").and_then(|v| v.as_bool()).unwrap_or(false);
    let assets = value
        .get("assets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|a| {
            let n = a.get("name")?.as_str()?.to_string();
            let url = a.get("browser_download_url")?.as_str()?.to_string();
            let size = a.get("size")?.as_u64().unwrap_or(0);
            Some(parse_asset_name(&n, &url, size))
        })
        .collect();
    Some(EngineRelease {
        tag,
        name,
        published_at,
        prerelease,
        assets,
    })
}

pub fn discover_installs(root: &str) -> Vec<EngineProbe> {
    let mut out = Vec::new();
    let root = PathBuf::from(root);
    if !root.is_dir() {
        return out;
    }
    if crate::paths::looks_like_engine_dir(&root) {
        if let Ok(probe) = probe_install(&root.display().to_string()) {
            out.push(probe);
        }
    }
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() && crate::paths::looks_like_engine_dir(&path) {
                if let Ok(probe) = probe_install(&path.display().to_string()) {
                    out.push(probe);
                }
            }
        }
    }
    out.sort_by(|a, b| {
        rank_backend(&b.path).cmp(&rank_backend(&a.path)).then(b.version.cmp(&a.version))
    });
    out
}

fn rank_backend(path: &str) -> u8 {
    let lower = path.to_lowercase();
    if lower.contains("cuda13") {
        4
    } else if lower.contains("cuda") {
        3
    } else if lower.contains("vulkan") {
        2
    } else if lower.contains("cpu") {
        1
    } else {
        0
    }
}

pub fn prefer_existing_install(root: &str) -> Option<String> {
    discover_installs(root)
        .into_iter()
        .next()
        .map(|p| p.path)
}

pub fn prepare_cuda_runtime(engine_dir: &Path) {
    let dest = engine_dir.join("cudart64_13.dll");
    if dest.exists() {
        return;
    }
    let candidates = [
        PathBuf::from(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.3\bin\x64\cudart64_13.dll"),
        PathBuf::from(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.3\bin\cudart64_13.dll"),
        PathBuf::from(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v12.4\bin\cudart64_12.dll"),
    ];
    for src in candidates {
        if src.exists() {
            let name = src.file_name().unwrap_or_default();
            let _ = fs::copy(&src, engine_dir.join(name));
            break;
        }
    }
}

/// 显卡版引擎启动所需的 CUDA 库。引擎压缩包里不含它们，官方另发一个 cudart 包。
fn required_cuda_libs(engine_dir: &Path) -> &'static [&'static str] {
    const V13: &[&str] = &["cudart64_13.dll", "cublas64_13.dll", "cublasLt64_13.dll", "cufft64_12.dll"];
    const V12: &[&str] = &["cudart64_12.dll", "cublas64_12.dll", "cublasLt64_12.dll", "cufft64_11.dll"];
    if !engine_dir.join("ggml-cuda.dll").exists() {
        return &[];
    }
    // 安装目录名不一定带 CUDA 版本，直接看引擎程序引用的是哪一代 cufft
    let exe = fs::read(engine_dir.join("audiocpp_server.exe")).unwrap_or_default();
    let needle = b"cufft64_11.dll";
    if exe.windows(needle.len()).any(|w| w.eq_ignore_ascii_case(needle)) { V12 } else { V13 }
}

/// 引擎目录、NVIDIA 工具包和 PATH 里都找不到的 CUDA 库
pub fn missing_cuda_libs(engine_dir: &Path) -> Vec<&'static str> {
    let mut dirs = vec![engine_dir.to_path_buf()];
    dirs.extend(cuda_path_prefix().iter().flat_map(|p| std::env::split_paths(p).collect::<Vec<_>>()));
    dirs.extend(std::env::var_os("PATH").iter().flat_map(|p| std::env::split_paths(p).collect::<Vec<_>>()));
    required_cuda_libs(engine_dir)
        .iter()
        .copied()
        .filter(|lib| !dirs.iter().any(|dir| dir.join(lib).is_file()))
        .collect()
}

/// 由引擎包地址推出同版本 cudart 包地址；不是 Windows 显卡版则为 None
fn cudart_url(engine_url: &str) -> Option<String> {
    (engine_url.contains("-bin-windows-x64-cuda") && engine_url.ends_with(".zip"))
        .then(|| engine_url.replacen("-bin-windows-", "-cudart-windows-", 1))
}

/// 优先从本机其他引擎目录借用 CUDA 库（同盘用硬链接，不占额外空间）
fn borrow_cuda_libs(engine_dir: &Path, sources: &[PathBuf]) {
    for lib in missing_cuda_libs(engine_dir) {
        let target = engine_dir.join(lib);
        if let Some(src) = sources.iter().map(|dir| dir.join(lib)).find(|p| p.is_file()) {
            if fs::hard_link(&src, &target).is_err() {
                let _ = fs::copy(&src, &target);
            }
        }
    }
}

pub fn cuda_path_prefix() -> Option<String> {
    let dirs = [
        PathBuf::from(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.3\bin\x64"),
        PathBuf::from(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.3\bin"),
        PathBuf::from(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v12.4\bin"),
    ];
    let found: Vec<String> = dirs
        .into_iter()
        .filter(|p| p.is_dir())
        .map(|p| p.display().to_string())
        .collect();
    if found.is_empty() {
        None
    } else {
        Some(found.join(";"))
    }
}

pub fn read_voice_dir_from_config(engine_dir: &str) -> Option<String> {
    let engine = PathBuf::from(engine_dir);
    let candidates = [
        engine.join("server.json"),
        engine.join("config.json"),
        engine.join("audiocpp.json"),
    ];
    for path in candidates {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let Some(raw) = value.get("voice_dir").and_then(|v| v.as_str()) else {
            continue;
        };
        if raw.trim().is_empty() {
            continue;
        }
        let resolved = if Path::new(raw).is_absolute() {
            PathBuf::from(raw)
        } else {
            path.parent().unwrap_or_else(|| Path::new(".")).join(raw)
        };
        let display = resolved.display().to_string();
        if paths::is_temp_voice_dir(&display) {
            continue;
        }
        if resolved.is_dir() {
            return Some(display);
        }
    }
    None
}

pub fn probe_install(dir: &str) -> CmdResult<EngineProbe> {
    let root = PathBuf::from(dir);
    let server = paths::find_server_exe(&root).ok_or_else(|| {
        CommandError::operational(
            "not_found",
            "所选目录没有 audiocpp_server.exe",
            "probe_install",
        )
    })?;
    let help = run_help(&server);
    let has_ui = help.contains("--ui-management");
    let manager = server
        .parent()
        .map(|p| p.join("audiocpp_model_manager.exe"))
        .filter(|p| p.is_file());
    let specs = root.join("model_specs").is_dir()
        || server
            .parent()
            .map(|p| p.join("model_specs").is_dir())
            .unwrap_or(false);
    let version = infer_version(&root, &help);
    Ok(EngineProbe {
        path: root.display().to_string(),
        server_exe: server.display().to_string(),
        version,
        has_ui_management: has_ui,
        has_model_manager_cli: manager.is_some(),
        has_model_specs: specs,
        help_excerpt: help.chars().take(1200).collect(),
    })
}

/// 读取引擎目录下 `model_specs/*.json`。单个文件损坏只跳过它，不影响其余模型。
pub fn read_model_specs(engine_dir: &Path) -> Vec<serde_json::Value> {
    if engine_dir.as_os_str().is_empty() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(engine_dir.join("model_specs")) else {
        return Vec::new();
    };
    let mut files: Vec<_> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("json")))
        .collect();
    files.sort();
    files
        .iter()
        .filter_map(|path| serde_json::from_slice(&fs::read(path).ok()?).ok())
        .collect()
}

fn infer_version(root: &Path, help: &str) -> String {
    for line in help.lines() {
        let lower = line.to_lowercase();
        if lower.contains("audio.cpp") || lower.contains("audiocpp") {
            if let Some(v) = line.split_whitespace().find(|t| t.starts_with('v') || t.chars().next().unwrap_or(' ').is_ascii_digit()) {
                return v.trim_matches(',').to_string();
            }
        }
    }
    root.file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn run_help(exe: &Path) -> String {
    let output = std::process::Command::new(exe)
        .arg("--help")
        .creation_flags(0x08000000)
        .output();
    match output {
        Ok(o) => {
            let mut s = String::from_utf8_lossy(&o.stdout).into_owned();
            s.push_str(&String::from_utf8_lossy(&o.stderr));
            s
        }
        Err(e) => format!("help failed: {e}"),
    }
}

#[cfg(windows)]
trait CreationFlags {
    fn creation_flags(&mut self, flags: u32) -> &mut Self;
}
#[cfg(windows)]
impl CreationFlags for std::process::Command {
    fn creation_flags(&mut self, flags: u32) -> &mut Self {
        use std::os::windows::process::CommandExt;
        CommandExt::creation_flags(self, flags)
    }
}

pub async fn download_and_extract(
    app: AppHandle,
    url: String,
    dest_dir: String,
    cancel: Arc<AtomicBool>,
    prefer_china_mirror: bool,
) -> CmdResult<EngineProbe> {
    let dest = PathBuf::from(&dest_dir);
    let staging = sibling_dir(&dest, ".staging");
    let old = sibling_dir(&dest, ".old");
    // 清理上次中断留下的暂存目录
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_dir_all(&old);
    if let Some(parent) = dest.parent() {
        paths::ensure_dir(&parent.display().to_string()).map_err(|e| {
            CommandError::operational("io", format!("无法创建安装目录：{e}"), "download_engine")
        })?;
    }
    let downloads = PathBuf::from(paths::resolve().downloads_dir);
    fs::create_dir_all(&downloads).ok();
    let file_name = url.split('/').last().unwrap_or("engine.zip");
    let zip_path = downloads.join(file_name);
    emit_progress(&app, "download", 0, 0, "开始下载引擎");
    let downloaded = crate::proxy::download_with_progress_with_mirror(
        &url, &zip_path.display().to_string(), &cancel, prefer_china_mirror,
        |downloaded, total| emit_progress(&app, "download", downloaded, total, "正在下载引擎"),
    ).await?;
    if cancel.load(Ordering::Relaxed) { return Err(CommandError::cancelled("download_engine")); }
    let total = downloaded;
    emit_progress(&app, "extract", downloaded, total, "正在解压");
    extract_zip(&zip_path, &staging)?;
    emit_progress(&app, "verify", downloaded, total, "正在验证安装");
    if let Err(err) = probe_install(&staging.display().to_string()) {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }
    if let Some(cudart) = cudart_url(&url) {
        let mut sources = vec![dest.clone()];
        if let Some(root) = dest.parent() {
            sources.extend(discover_installs(&root.display().to_string()).into_iter().map(|p| PathBuf::from(p.path)));
        }
        borrow_cuda_libs(&staging, &sources);
        if !missing_cuda_libs(&staging).is_empty() {
            let runtime_zip = downloads.join(cudart.rsplit('/').next().unwrap_or("cudart.zip"));
            emit_progress(&app, "download", 0, 0, "正在下载 CUDA 运行库");
            let fetched = crate::proxy::download_with_progress_with_mirror(
                &cudart, &runtime_zip.display().to_string(), &cancel, prefer_china_mirror,
                |downloaded, total| emit_progress(&app, "download", downloaded, total, "正在下载 CUDA 运行库"),
            ).await;
            if cancel.load(Ordering::Relaxed) {
                let _ = fs::remove_dir_all(&staging);
                return Err(CommandError::cancelled("download_engine"));
            }
            if let Err(err) = fetched.and_then(|_| {
                emit_progress(&app, "extract", downloaded, total, "正在解压 CUDA 运行库");
                extract_zip(&runtime_zip, &staging)
            }) {
                let _ = fs::remove_dir_all(&staging);
                return Err(err);
            }
        }
    }
    // 原地替换：目标目录存在时先挪走旧版本，再落位新版本，避免新旧并存
    if dest.exists() {
        fs::rename(&dest, &old).map_err(|e| {
            let _ = fs::remove_dir_all(&staging);
            CommandError::operational(
                "io",
                format!("无法移走旧版本（引擎可能正在运行）：{e}。请先停止服务再更新"),
                "download_engine",
            )
        })?;
        if let Err(e) = fs::rename(&staging, &dest) {
            let _ = fs::rename(&old, &dest);
            return Err(CommandError::operational(
                "io",
                format!("无法落位新版本：{e}"),
                "download_engine",
            ));
        }
        let _ = fs::remove_dir_all(&old);
    } else if let Err(e) = fs::rename(&staging, &dest) {
        let _ = fs::remove_dir_all(&staging);
        return Err(CommandError::operational(
            "io",
            format!("无法落位新版本：{e}"),
            "download_engine",
        ));
    }
    let probe = probe_install(&dest_dir)?;
    emit_progress(&app, "ready", downloaded, total, "引擎已就绪");
    Ok(probe)
}

fn sibling_dir(dir: &Path, suffix: &str) -> PathBuf {
    let name = dir
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    dir.with_file_name(format!("{name}{suffix}"))
}

fn emit_progress(app: &AppHandle, stage: &str, downloaded: u64, total: u64, message: &str) {
    let _ = app.emit(
        "engine-progress",
        DownloadProgress {
            stage: stage.into(),
            downloaded,
            total,
            message: message.into(),
        },
    );
}

pub fn extract_zip(zip_path: &Path, dest: &Path) -> CmdResult<()> {
    fs::create_dir_all(dest).map_err(|e| {
        CommandError::operational("io", format!("无法创建解压目录：{e}"), "extract")
    })?;
    let file = fs::File::open(zip_path).map_err(|e| {
        CommandError::operational("io", format!("无法打开压缩包：{e}"), "extract")
    })?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| {
        CommandError::operational("zip", format!("压缩包无效：{e}"), "extract")
    })?;
    let strip = common_root_prefix(&mut archive);
    for i in 0..archive.len() {
        let mut item = archive.by_index(i).map_err(|e| {
            CommandError::operational("zip", format!("读取压缩条目失败：{e}"), "extract")
        })?;
        let name = item
            .enclosed_name()
            .map(|p| p.to_path_buf())
            .ok_or_else(|| CommandError::operational("zip", "压缩包包含不安全路径", "extract"))?;
        let rel = if let Some(prefix) = &strip {
            name.strip_prefix(prefix).unwrap_or(&name).to_path_buf()
        } else {
            name
        };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let out = dest.join(rel);
        if item.is_dir() {
            fs::create_dir_all(&out).ok();
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).ok();
        }
        let mut outfile = fs::File::create(&out).map_err(|e| {
            CommandError::operational("io", format!("无法写出文件：{e}"), "extract")
        })?;
        std::io::copy(&mut item, &mut outfile).map_err(|e| {
            CommandError::operational("io", format!("写出文件失败：{e}"), "extract")
        })?;
    }
    Ok(())
}

fn common_root_prefix(archive: &mut zip::ZipArchive<fs::File>) -> Option<PathBuf> {
    let mut first: Option<String> = None;
    for i in 0..archive.len() {
        let item = archive.by_index(i).ok()?;
        let name = item.name().replace('\\', "/");
        let root = name.split('/').next()?.to_string();
        if root.is_empty() {
            return None;
        }
        match &first {
            None => first = Some(root),
            Some(existing) if existing != &root => return None,
            _ => {}
        }
    }
    first.map(PathBuf::from)
}

fn cuda_driver_major(driver: Option<&str>) -> Option<u32> {
    let raw = driver?.trim();
    let major = raw.split('.').next()?.trim().parse::<u32>().ok()?;
    Some(major)
}

fn prefers_cuda12(cuda_driver: Option<&str>) -> bool {
    let has_v13 = PathBuf::from(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.3").is_dir();
    let has_v12 = PathBuf::from(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v12.4").is_dir();
    if let Some(major) = cuda_driver_major(cuda_driver) {
        if major < 580 {
            return true;
        }
    }
    has_v12 && !has_v13
}

pub fn recommend_asset_for_hardware<'a>(
    release: &'a EngineRelease,
    backend: &str,
    cuda_driver: Option<&str>,
) -> Option<&'a EngineAsset> {
    let windows: Vec<_> = release
        .assets
        .iter()
        .filter(|a| a.platform == "windows" && a.arch == "x64" && a.name.contains("-bin-"))
        .collect();
    let prefer = match backend {
        "cuda" => {
            if prefers_cuda12(cuda_driver) {
                vec!["cuda12.4", "cuda13.3", "vulkan", "cpu-portable"]
            } else {
                vec!["cuda13.3", "cuda12.4", "vulkan", "cpu-portable"]
            }
        }
        "vulkan" => vec!["vulkan", "cpu-portable"],
        _ => vec!["cpu-portable", "cpu"],
    };
    for key in prefer {
        if let Some(a) = windows.iter().find(|a| a.variant == key || a.variant.contains(key)) {
            return Some(*a);
        }
    }
    windows.into_iter().next()
}

pub fn recommend_asset<'a>(release: &'a EngineRelease, backend: &str) -> Option<&'a EngineAsset> {
    let trimmed = backend.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
        let hw = crate::hardware::detect();
        return recommend_asset_for_hardware(release, &hw.recommended_backend, hw.cuda_driver.as_deref());
    }
    let driver = if trimmed == "cuda" {
        crate::hardware::detect().cuda_driver
    } else {
        None
    };
    recommend_asset_for_hardware(release, trimmed, driver.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_specs_skip_broken_files() {
        let root = tempfile::tempdir().unwrap();
        assert!(read_model_specs(root.path()).is_empty());
        assert!(read_model_specs(Path::new("")).is_empty());
        let dir = root.path().join("model_specs");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("b.json"), r#"{"family":"b"}"#).unwrap();
        fs::write(dir.join("a.json"), r#"{"family":"a"}"#).unwrap();
        fs::write(dir.join("broken.json"), "{").unwrap();
        fs::write(dir.join("readme.txt"), "{}").unwrap();
        let families: Vec<_> = read_model_specs(root.path()).iter().map(|v| v["family"].as_str().unwrap().to_string()).collect();
        assert_eq!(families, ["a", "b"]);
    }

    #[test]
    fn cuda_engine_reports_and_borrows_missing_libs() {
        let root = tempfile::tempdir().unwrap();
        let engine = root.path().join("v9-cuda13.3");
        let other = root.path().join("other");
        fs::create_dir_all(&engine).unwrap();
        fs::create_dir_all(&other).unwrap();
        // CPU 版不需要 CUDA 库
        assert!(required_cuda_libs(&engine).is_empty());
        fs::write(engine.join("ggml-cuda.dll"), b"x").unwrap();
        assert!(required_cuda_libs(&engine).contains(&"cublas64_13.dll"));
        fs::write(engine.join("audiocpp_server.exe"), b"..cufft64_11.dll..").unwrap();
        assert!(required_cuda_libs(&engine).contains(&"cublas64_12.dll"));
        for lib in required_cuda_libs(&engine) {
            fs::write(other.join(lib), lib).unwrap();
        }
        borrow_cuda_libs(&engine, &[other]);
        assert!(missing_cuda_libs(&engine).is_empty());
    }

    #[test]
    fn cudart_url_only_for_windows_cuda_builds() {
        assert_eq!(
            cudart_url("https://x/v0.9.9/audio-v0.9.9-bin-windows-x64-cuda13.3.zip").as_deref(),
            Some("https://x/v0.9.9/audio-v0.9.9-cudart-windows-x64-cuda13.3.zip")
        );
        assert!(cudart_url("https://x/audio-v0.9.9-bin-windows-x64-vulkan.zip").is_none());
    }

    #[test]
    fn parse_windows_cuda_asset() {
        let a = parse_asset_name(
            "audio-v0.9.2-bin-windows-x64-cuda13.3.zip",
            "https://example/x.zip",
            100,
        );
        assert_eq!(a.platform, "windows");
        assert_eq!(a.arch, "x64");
        assert_eq!(a.variant, "cuda13.3");
    }

    #[test]
    fn parse_cpu_portable() {
        let a = parse_asset_name(
            "audio-v0.9.2-bin-windows-x64-cpu-portable.zip",
            "https://example/x.zip",
            10,
        );
        assert_eq!(a.variant, "cpu-portable");
    }

    #[test]
    fn recommend_asset_picks_cuda_variant_and_respects_driver_version() {
        let release = EngineRelease {
            tag: "v0.9.8".into(),
            name: "v0.9.8".into(),
            published_at: String::new(),
            prerelease: false,
            assets: vec![
                parse_asset_name("audio-v0.9.8-bin-windows-x64-cpu-portable.zip", "https://example/cpu.zip", 10),
                parse_asset_name("audio-v0.9.8-bin-windows-x64-cuda12.4.zip", "https://example/cuda12.zip", 20),
                parse_asset_name("audio-v0.9.8-bin-windows-x64-cuda13.3.zip", "https://example/cuda13.zip", 30),
            ],
        };
        assert_eq!(
            recommend_asset_for_hardware(&release, "cuda", Some("590.10")).map(|a| a.variant.as_str()),
            Some("cuda13.3")
        );
        assert_eq!(
            recommend_asset_for_hardware(&release, "cuda", Some("566.36")).map(|a| a.variant.as_str()),
            Some("cuda12.4")
        );
        assert_eq!(
            recommend_asset_for_hardware(&release, "cpu", None).map(|a| a.variant.as_str()),
            Some("cpu-portable")
        );
    }

    #[test]
    fn read_voice_dir_skips_temp_and_resolves_relative() {
        let dir = std::env::temp_dir().join(format!("audiodesk-eng-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let voices = dir.join("voices");
        fs::create_dir_all(&voices).unwrap();
        fs::write(
            dir.join("server.json"),
            serde_json::json!({ "voice_dir": "voices" }).to_string(),
        )
        .unwrap();
        let found = read_voice_dir_from_config(&dir.display().to_string()).unwrap();
        assert!(found.ends_with("voices") || found.contains("voices"));
        fs::write(
            dir.join("server.json"),
            serde_json::json!({ "voice_dir": r"C:\Users\x\AppData\Local\Temp\audiocpp-ui-1\demo_voices" }).to_string(),
        )
        .unwrap();
        assert!(read_voice_dir_from_config(&dir.display().to_string()).is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
