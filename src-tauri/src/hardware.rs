use serde::Serialize;
use sysinfo::System;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub name: String,
    pub vendor: String,
    pub dedicated_bytes: u64,
    pub nvidia: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareInfo {
    pub arch: String,
    pub os: String,
    pub cpu: String,
    pub cpu_cores: usize,
    pub memory_bytes: u64,
    pub gpus: Vec<GpuInfo>,
    pub recommended_backend: String,
    pub recommended_asset_hint: String,
    pub cuda_driver: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceSample {
    pub app_rss_bytes: u64,
    pub engine_rss_bytes: Option<u64>,
    pub engine_pid: Option<u32>,
    pub gpu_memory_used_bytes: Option<u64>,
    pub gpu_name: Option<String>,
    pub gpu_memory_scope: String,
    pub gpu_process_bytes: Option<u64>,
    pub gpu_note: String,
}

fn nvidia_smi_query() -> Option<(String, u64, String)> {
    let output = std::process::Command::new("nvidia-smi")
        .args([
            "--query-gpu=name,memory.used,driver_version",
            "--format=csv,noheader,nounits",
        ])
        .creation_flags(0x08000000)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&output.stdout).lines().next()?.to_string();
    let mut parts = line.split(',').map(|s| s.trim());
    let name = parts.next()?.to_string();
    let used_mb: u64 = parts.next()?.parse().ok()?;
    let driver = parts.next()?.to_string();
    Some((name, used_mb * 1024 * 1024, driver))
}

/// 第一块 NVIDIA 显卡的显存总量；没有 NVIDIA 显卡时为 None。运行期间不会变，只查一次。
pub fn nvidia_total_memory() -> Option<u64> {
    static TOTAL: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();
    *TOTAL.get_or_init(|| {
        let output = std::process::Command::new("nvidia-smi")
            .args(["--query-gpu=memory.total", "--format=csv,noheader,nounits"])
            .creation_flags(0x08000000)
            .output()
            .ok()
            .filter(|output| output.status.success())?;
        let mb: u64 = String::from_utf8_lossy(&output.stdout).lines().next()?.trim().parse().ok()?;
        Some(mb * 1024 * 1024)
    })
}

fn nvidia_process_memory(pid: u32) -> Option<u64> {
    let output = std::process::Command::new("nvidia-smi")
        .args([
            "--query-compute-apps=pid,used_gpu_memory",
            "--format=csv,noheader,nounits",
        ])
        .creation_flags(0x08000000)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let mut parts = line.split(',').map(|s| s.trim());
        let Some(pid_s) = parts.next() else { continue };
        let Ok(p) = pid_s.parse::<u32>() else { continue };
        if p != pid {
            continue;
        }
        let mem = parts.next().unwrap_or("");
        if mem.is_empty() || mem.eq_ignore_ascii_case("n/a") || mem.eq_ignore_ascii_case("[n/a]") {
            return None;
        }
        let mb: u64 = mem.parse().ok()?;
        return Some(mb * 1024 * 1024);
    }
    None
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

#[cfg(not(windows))]
trait CreationFlags {
    fn creation_flags(&mut self, flags: u32) -> &mut Self;
}

#[cfg(not(windows))]
impl CreationFlags for std::process::Command {
    fn creation_flags(&mut self, flags: u32) -> &mut Self {
        let _ = flags;
        self
    }
}

pub fn detect() -> HardwareInfo {
    let mut sys = System::new();
    sys.refresh_cpu_all();
    sys.refresh_memory();
    let cpu = sys
        .cpus()
        .first()
        .map(|c| c.brand().to_string())
        .unwrap_or_default();
    let mut gpus = Vec::new();
    if let Some((name, _, _)) = nvidia_smi_query() {
        gpus.push(GpuInfo {
            nvidia: true,
            vendor: "NVIDIA".into(),
            dedicated_bytes: 0,
            name,
        });
    }
    if gpus.is_empty() {
        gpus.extend(dxgi_gpus());
    }
    let has_nvidia = gpus.iter().any(|g| g.nvidia || g.name.to_lowercase().contains("nvidia"));
    let recommended_backend = if has_nvidia {
        "cuda"
    } else if gpus.iter().any(|g| !g.name.to_lowercase().contains("virtual")) {
        "vulkan"
    } else {
        "cpu"
    };
    let recommended_asset_hint = match recommended_backend {
        "cuda" => "windows-x64-cuda13.3".into(),
        "vulkan" => "windows-x64-vulkan".into(),
        _ => "windows-x64-cpu-portable".into(),
    };
    HardwareInfo {
        arch: std::env::consts::ARCH.into(),
        os: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        cpu,
        cpu_cores: sys.cpus().len(),
        memory_bytes: sys.total_memory(),
        gpus,
        recommended_backend: recommended_backend.into(),
        recommended_asset_hint,
        cuda_driver: nvidia_smi_query().map(|(_, _, d)| d),
    }
}

pub fn sample(engine_pid: Option<u32>) -> ResourceSample {
    let mut sys = System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let app_pid = std::process::id();
    let app_rss = sys
        .process(sysinfo::Pid::from_u32(app_pid))
        .map(|p| p.memory())
        .unwrap_or(0);
    let engine_rss = engine_pid.and_then(|pid| sys.process(sysinfo::Pid::from_u32(pid)).map(|p| p.memory()));
    let gpu = nvidia_smi_query();
    let gpu_process_bytes = engine_pid.and_then(nvidia_process_memory);
    let gpu_note = if gpu_process_bytes.is_some() {
        "整卡占用含本机其他程序。进程显存来自 nvidia-smi compute apps。".into()
    } else {
        "整卡占用含本机其他程序，不能当作引擎用量。WDDM 下 nvidia-smi 通常无法提供进程显存。".into()
    };
    ResourceSample {
        app_rss_bytes: app_rss,
        engine_rss_bytes: engine_rss,
        engine_pid,
        gpu_memory_used_bytes: gpu.as_ref().map(|g| g.1),
        gpu_name: gpu.map(|g| g.0),
        gpu_memory_scope: "adapter".into(),
        gpu_process_bytes,
        gpu_note,
    }
}

fn dxgi_gpus() -> Vec<GpuInfo> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_labels_adapter_scope() {
        let s = sample(None);
        assert_eq!(s.gpu_memory_scope, "adapter");
        assert!(s.gpu_note.contains("整卡"));
        assert!(s.gpu_process_bytes.is_none());
    }
}
