use crate::error::{CmdResult, CommandError};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedResult {
    pub directory: String,
    pub audio_path: Option<String>,
    pub manifest_path: String,
    pub files: Vec<String>,
}

pub fn save_bytes(path: &str, bytes: &[u8]) -> CmdResult<()> {
    let p = PathBuf::from(path);
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            CommandError::operational("io", format!("无法创建目录：{e}"), "save_bytes")
        })?;
    }
    let tmp = p.with_extension("partial");
    fs::write(&tmp, bytes).map_err(|e| {
        CommandError::operational("io", format!("无法写入文件：{e}"), "save_bytes")
    })?;
    fs::rename(&tmp, &p).map_err(|e| {
        CommandError::operational("io", format!("无法提交文件：{e}"), "save_bytes")
    })?;
    Ok(())
}

pub fn save_result_bundle(
    results_root: &str,
    task_id: &str,
    audio: Option<&[u8]>,
    audio_name: &str,
    manifest: &serde_json::Value,
) -> CmdResult<SavedResult> {
    let day = chrono::Local::now().format("%Y-%m-%d").to_string();
    let dir = PathBuf::from(results_root).join(day).join(task_id);
    fs::create_dir_all(&dir).map_err(|e| {
        CommandError::operational("io", format!("无法创建结果目录：{e}"), "save_result")
    })?;
    let audio_path = if let Some(bytes) = audio {
        let p = dir.join(audio_name);
        save_bytes(&p.display().to_string(), bytes)?;
        Some(p.display().to_string())
    } else {
        None
    };
    let manifest_path = dir.join("task.json");
    let json = serde_json::to_string_pretty(manifest).unwrap_or_else(|_| "{}".into());
    save_bytes(&manifest_path.display().to_string(), json.as_bytes())?;
    let mut files = list_files(&dir);
    if !files.iter().any(|f| f == &manifest_path.display().to_string()) {
        files.push(manifest_path.display().to_string());
    }
    Ok(SavedResult {
        directory: dir.display().to_string(),
        audio_path,
        manifest_path: manifest_path.display().to_string(),
        files,
    })
}

#[allow(dead_code)]
pub fn pending_dir(results_root: &str, task_id: &str) -> PathBuf {
    PathBuf::from(results_root).join(".pending").join(task_id)
}

pub fn commit_pending(
    results_root: &str,
    task_id: &str,
    pending: &str,
    manifest: &serde_json::Value,
    primary_audio: Option<&str>,
) -> CmdResult<SavedResult> {
    let src = PathBuf::from(pending);
    if !src.is_dir() {
        return Err(CommandError::operational(
            "io",
            "待保存目录不存在，无法提交结果",
            "commit_pending",
        ));
    }
    let day = chrono::Local::now().format("%Y-%m-%d").to_string();
    let dir = PathBuf::from(results_root).join(day).join(task_id);
    fs::create_dir_all(&dir).map_err(|e| {
        CommandError::operational("io", format!("无法创建结果目录：{e}"), "commit_pending")
    })?;
    for entry in fs::read_dir(&src).map_err(|e| {
        CommandError::operational("io", format!("无法读取待保存目录：{e}"), "commit_pending")
    })? {
        let entry = entry.map_err(|e| {
            CommandError::operational("io", format!("无法读取待保存文件：{e}"), "commit_pending")
        })?;
        let path = entry.path();
        if entry.file_name() == "recovery.json" { continue; }
        if path.is_file() {
            let dest = dir.join(entry.file_name());
            fs::copy(&path, &dest).map_err(|e| {
                CommandError::operational("io", format!("无法提交结果文件：{e}"), "commit_pending")
            })?;
        }
    }
    let manifest_path = dir.join("task.json");
    let json = serde_json::to_string_pretty(manifest).unwrap_or_else(|_| "{}".into());
    save_bytes(&manifest_path.display().to_string(), json.as_bytes())?;
    let files = list_files(&dir);
    let audio_path = primary_audio
        .map(|name| dir.join(name))
        .filter(|p| p.exists())
        .or_else(|| {
            files.iter().find(|f| f.to_lowercase().ends_with(".wav")).map(PathBuf::from)
        })
        .map(|p| p.display().to_string());
    Ok(SavedResult {
        directory: dir.display().to_string(),
        audio_path,
        manifest_path: manifest_path.display().to_string(),
        files,
    })
}

pub fn list_files(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                out.push(path.display().to_string());
            }
        }
    }
    out.sort();
    out
}

pub fn list_dir_names(path: &str) -> CmdResult<Vec<String>> {
    let p = PathBuf::from(path);
    if !p.exists() {
        return Ok(Vec::new());
    }
    let mut names = Vec::new();
    for entry in fs::read_dir(&p).map_err(|e| {
        CommandError::operational("io", format!("无法列出目录：{e}"), "list_dir")
    })? {
        if let Ok(entry) = entry {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    names.sort();
    Ok(names)
}

pub fn copy_file(src: &str, dest: &str) -> CmdResult<()> {
    let dest_path = PathBuf::from(dest);
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).ok();
    }
    fs::copy(src, dest).map_err(|e| {
        CommandError::operational("io", format!("无法复制文件：{e}"), "copy_file")
    })?;
    Ok(())
}

pub fn read_text_file(path: &str) -> CmdResult<String> {
    fs::read_to_string(path).map_err(|e| {
        CommandError::operational("io", format!("无法读取文件：{e}"), "read_text")
    })
}

pub fn write_text_file(path: &str, text: &str) -> CmdResult<()> {
    save_bytes(path, text.as_bytes())
}

pub fn remove_path(path: &str) -> CmdResult<()> {
    let p = PathBuf::from(path);
    if !p.exists() {
        return Ok(());
    }
    let result = if p.is_dir() {
        fs::remove_dir_all(&p)
    } else {
        fs::remove_file(&p)
    };
    result.map_err(|e| CommandError::operational("io", format!("无法删除：{e}"), "remove_path"))
}

/// 没有任务记录的暂存目录保留多久。
pub const ORPHAN_PENDING_AGE: std::time::Duration = std::time::Duration::from_secs(3 * 24 * 3600);

/// 清理暂存目录下的任务文件夹，返回释放的字节数。
/// `keep` 优先；`finished` 直接删；其余的超过 `orphan_age` 没动过才删。
pub fn clean_pending(root: &Path, finished: &[String], keep: &[String], orphan_age: std::time::Duration) -> u64 {
    let Ok(entries) = fs::read_dir(root) else { return 0 };
    let has = |list: &[String], name: &str| list.iter().any(|item| item.eq_ignore_ascii_case(name));
    let mut freed = 0;
    for entry in entries.flatten() {
        // 链接和散落的文件都不是本软件建的任务目录
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if has(keep, &name) {
            continue;
        }
        let stale = || {
            entry.metadata().and_then(|m| m.modified()).is_ok_and(|at| at.elapsed().is_ok_and(|age| age >= orphan_age))
        };
        if !has(finished, &name) && !stale() {
            continue;
        }
        let size = dir_size(&entry.path());
        if fs::remove_dir_all(entry.path()).is_ok() {
            freed += size;
        }
    }
    freed
}

fn dir_size(dir: &Path) -> u64 {
    fs::read_dir(dir).into_iter().flatten().flatten().fold(0, |sum, entry| match entry.metadata() {
        Ok(meta) if meta.is_dir() => sum + dir_size(&entry.path()),
        Ok(meta) => sum + meta.len(),
        Err(_) => sum,
    })
}

pub fn open_in_explorer(path: &str) -> CmdResult<()> {
    let p = Path::new(path);
    let target = if p.is_file() {
        p.parent().unwrap_or(p)
    } else {
        p
    };
    std::process::Command::new("explorer")
        .arg(target)
        .spawn()
        .map_err(|e| CommandError::operational("io", format!("无法打开目录：{e}"), "open_path"))?;
    Ok(())
}

pub fn reveal_in_explorer(path: &str) -> CmdResult<()> {
    let target = Path::new(path);
    if !target.exists() {
        return Err(CommandError::operational(
            "not_found",
            "文件不存在，无法在资源管理器中定位",
            "reveal_path",
        ));
    }
    let mut command = std::process::Command::new("explorer.exe");
    if target.is_file() {
        command.arg("/select,").arg(target);
    } else {
        command.arg(target);
    }
    command.spawn().map_err(|e| {
        CommandError::operational("io", format!("无法打开文件所在位置：{e}"), "reveal_path")
    })?;
    Ok(())
}

#[cfg(windows)]
fn file_drop_payload(path: &Path) -> Vec<u8> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::Shell::DROPFILES;

    let header = DROPFILES {
        pFiles: std::mem::size_of::<DROPFILES>() as u32,
        pt: POINT { x: 0, y: 0 },
        fNC: 0,
        fWide: 1,
    };
    let mut wide_path: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide_path.extend_from_slice(&[0, 0]);

    let header_size = std::mem::size_of::<DROPFILES>();
    let mut payload = vec![0u8; header_size + wide_path.len() * std::mem::size_of::<u16>()];
    unsafe {
        std::ptr::copy_nonoverlapping(
            (&header as *const DROPFILES).cast::<u8>(),
            payload.as_mut_ptr(),
            header_size,
        );
        std::ptr::copy_nonoverlapping(
            wide_path.as_ptr(),
            payload.as_mut_ptr().add(header_size).cast::<u16>(),
            wide_path.len(),
        );
    }
    payload
}

#[cfg(windows)]
pub fn copy_file_to_clipboard(path: &str) -> CmdResult<()> {
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
    };
    use windows_sys::Win32::System::Ole::CF_HDROP;

    let target = Path::new(path);
    if !target.is_file() {
        return Err(CommandError::operational(
            "not_found",
            "音乐文件不存在，无法复制",
            "copy_file_to_clipboard",
        ));
    }
    let payload = file_drop_payload(target);

    unsafe {
        let memory = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, payload.len());
        if memory.is_null() {
            return Err(CommandError::operational(
                "clipboard",
                format!("无法分配剪贴板内存：{}", std::io::Error::last_os_error()),
                "copy_file_to_clipboard",
            ));
        }
        let data = GlobalLock(memory);
        if data.is_null() {
            let error = std::io::Error::last_os_error();
            GlobalFree(memory);
            return Err(CommandError::operational(
                "clipboard",
                format!("无法写入剪贴板内存：{error}"),
                "copy_file_to_clipboard",
            ));
        }
        std::ptr::copy_nonoverlapping(payload.as_ptr(), data.cast::<u8>(), payload.len());
        GlobalUnlock(memory);

        let mut opened = false;
        for _ in 0..5 {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if !opened {
            let error = std::io::Error::last_os_error();
            GlobalFree(memory);
            return Err(CommandError::operational(
                "clipboard_busy",
                format!("系统剪贴板正被占用，请稍后重试：{error}"),
                "copy_file_to_clipboard",
            ));
        }
        if EmptyClipboard() == 0 {
            let error = std::io::Error::last_os_error();
            CloseClipboard();
            GlobalFree(memory);
            return Err(CommandError::operational(
                "clipboard",
                format!("无法清空系统剪贴板：{error}"),
                "copy_file_to_clipboard",
            ));
        }
        if SetClipboardData(CF_HDROP as u32, memory).is_null() {
            let error = std::io::Error::last_os_error();
            CloseClipboard();
            GlobalFree(memory);
            return Err(CommandError::operational(
                "clipboard",
                format!("无法复制音乐文件：{error}"),
                "copy_file_to_clipboard",
            ));
        }
        CloseClipboard();
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn copy_file_to_clipboard(_path: &str) -> CmdResult<()> {
    Err(CommandError::operational(
        "unsupported",
        "当前系统暂不支持复制文件到剪贴板",
        "copy_file_to_clipboard",
    ))
}

pub fn wav_duration_sec(path: &Path) -> Option<f32> {
    let bytes = fs::read(path).ok()?;
    parse_wav_duration(&bytes)
}

pub fn parse_wav_duration(bytes: &[u8]) -> Option<f32> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let mut i = 12usize;
    let mut sample_rate = 0u32;
    let mut channels = 0u16;
    let mut bits = 0u16;
    let mut data_size = 0u32;
    while i + 8 <= bytes.len() {
        let id = &bytes[i..i + 4];
        let size = u32::from_le_bytes(bytes[i + 4..i + 8].try_into().ok()?);
        let start = i + 8;
        if id == b"fmt " && size >= 16 && start + 16 <= bytes.len() {
            channels = u16::from_le_bytes(bytes[start + 2..start + 4].try_into().ok()?);
            sample_rate = u32::from_le_bytes(bytes[start + 4..start + 8].try_into().ok()?);
            bits = u16::from_le_bytes(bytes[start + 14..start + 16].try_into().ok()?);
        } else if id == b"data" {
            data_size = size.min((bytes.len().saturating_sub(start)) as u32);
        }
        i = start.saturating_add(size as usize);
        if size % 2 == 1 {
            i = i.saturating_add(1);
        }
    }
    if sample_rate == 0 || channels == 0 || bits == 0 {
        return None;
    }
    let bytes_per_sec = sample_rate as f32 * channels as f32 * (bits as f32 / 8.0);
    if bytes_per_sec <= 0.0 {
        return None;
    }
    Some(data_size as f32 / bytes_per_sec)
}

pub fn process_wav(src: &str, dest: &str, op: &str) -> CmdResult<u64> {
    let bytes = fs::read(src).map_err(|e| {
        CommandError::operational("io", format!("无法读取音频：{e}"), "process_wav")
    })?;
    let out = match op {
        "peak_normalize" => peak_normalize_pcm16(&bytes)?,
        _ => {
            return Err(CommandError::operational(
                "op",
                format!("不支持的内置处理：{op}"),
                "process_wav",
            ))
        }
    };
    save_bytes(dest, &out)?;
    Ok(out.len() as u64)
}

fn find_chunk<'a>(bytes: &'a [u8], name: &[u8; 4]) -> Option<(usize, usize)> {
    let mut i = 12usize;
    while i + 8 <= bytes.len() {
        let id = &bytes[i..i + 4];
        let size = u32::from_le_bytes(bytes[i + 4..i + 8].try_into().ok()?) as usize;
        let start = i + 8;
        if id == name {
            let end = (start + size).min(bytes.len());
            return Some((start, end));
        }
        i = start.saturating_add(size);
        if size % 2 == 1 {
            i = i.saturating_add(1);
        }
    }
    None
}

pub fn peak_normalize_pcm16(bytes: &[u8]) -> CmdResult<Vec<u8>> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(CommandError::operational("wav", "不是 WAV 文件", "process_wav"));
    }
    let (fmt_start, _) = find_chunk(bytes, b"fmt ").ok_or_else(|| {
        CommandError::operational("wav", "WAV 缺少 fmt 块", "process_wav")
    })?;
    let audio_format = u16::from_le_bytes([bytes[fmt_start], bytes[fmt_start + 1]]);
    let bits = u16::from_le_bytes([bytes[fmt_start + 14], bytes[fmt_start + 15]]);
    if audio_format != 1 || bits != 16 {
        return Err(CommandError::operational(
            "wav",
            "内置归一化目前支持 PCM16 WAV",
            "process_wav",
        ));
    }
    let (data_start, data_end) = find_chunk(bytes, b"data").ok_or_else(|| {
        CommandError::operational("wav", "WAV 缺少 data 块", "process_wav")
    })?;
    let mut out = bytes.to_vec();
    let mut peak = 0i32;
    let mut i = data_start;
    while i + 1 < data_end {
        let sample = i16::from_le_bytes([out[i], out[i + 1]]) as i32;
        peak = peak.max(sample.abs());
        i += 2;
    }
    if peak == 0 {
        return Ok(out);
    }
    let gain = 0.99 * (i16::MAX as f32) / peak as f32;
    i = data_start;
    while i + 1 < data_end {
        let sample = i16::from_le_bytes([out[i], out[i + 1]]) as f32;
        let scaled = (sample * gain).round().clamp(i16::MIN as f32, i16::MAX as f32) as i16;
        let b = scaled.to_le_bytes();
        out[i] = b[0];
        out[i + 1] = b[1];
        i += 2;
    }
    Ok(out)
}

fn wav_fmt_signature(bytes: &[u8]) -> CmdResult<(u16, u16, u32, u16)> {
    let (fmt_start, _) = find_chunk(bytes, b"fmt ").ok_or_else(|| {
        CommandError::operational("wav", "WAV 缺少 fmt 块", "concat_wav")
    })?;
    if fmt_start + 16 > bytes.len() {
        return Err(CommandError::operational("wav", "WAV fmt 过短", "concat_wav"));
    }
    let format = u16::from_le_bytes([bytes[fmt_start], bytes[fmt_start + 1]]);
    let channels = u16::from_le_bytes([bytes[fmt_start + 2], bytes[fmt_start + 3]]);
    let sample_rate = u32::from_le_bytes([
        bytes[fmt_start + 4],
        bytes[fmt_start + 5],
        bytes[fmt_start + 6],
        bytes[fmt_start + 7],
    ]);
    let bits = u16::from_le_bytes([bytes[fmt_start + 14], bytes[fmt_start + 15]]);
    Ok((format, channels, sample_rate, bits))
}

pub fn concat_wav_files(paths: &[String], dest: &str) -> CmdResult<u64> {
    concat_wav_files_with_gaps(paths, dest, None)
}

pub fn concat_wav_files_with_gaps(paths: &[String], dest: &str, gaps_ms: Option<&[u32]>) -> CmdResult<u64> {
    if paths.is_empty() {
        return Err(CommandError::operational("wav", "没有可合并的音频", "concat_wav"));
    }
    let first = fs::read(&paths[0]).map_err(|e| {
        CommandError::operational("io", format!("无法读取音频：{e}"), "concat_wav")
    })?;
    if first.len() < 44 || &first[0..4] != b"RIFF" || &first[8..12] != b"WAVE" {
        return Err(CommandError::operational("wav", "不是 WAV 文件", "concat_wav"));
    }
    let sig = wav_fmt_signature(&first)?;
    let (format, channels, sample_rate, bits) = sig;
    let bytes_per_frame = ((bits as usize).max(8) / 8) * (channels as usize).max(1);
    let silence_byte: u8 = if format == 1 && bits == 8 { 128 } else { 0 };
    let (fmt_start, fmt_end) = find_chunk(&first, b"fmt ").ok_or_else(|| {
        CommandError::operational("wav", "WAV 缺少 fmt 块", "concat_wav")
    })?;
    let fmt_size = (fmt_end - fmt_start) as u32;
    let mut pcm = Vec::new();
    for (idx, path) in paths.iter().enumerate() {
        if idx > 0 {
            let gap_ms = gaps_ms.and_then(|g| g.get(idx - 1)).copied().unwrap_or(0).min(10_000);
            if gap_ms > 0 && sample_rate > 0 {
                let frames = ((sample_rate as u64 * gap_ms as u64) / 1000) as usize;
                let extra = frames.saturating_mul(bytes_per_frame);
                pcm.resize(pcm.len() + extra, silence_byte);
            }
        }
        let bytes = fs::read(path).map_err(|e| {
            CommandError::operational("io", format!("无法读取音频：{e}"), "concat_wav")
        })?;
        if wav_fmt_signature(&bytes)? != sig {
            return Err(CommandError::operational(
                "wav",
                "分段音频格式不一致，无法合并",
                "concat_wav",
            ));
        }
        let (data_start, data_end) = find_chunk(&bytes, b"data").ok_or_else(|| {
            CommandError::operational("wav", "WAV 缺少 data 块", "concat_wav")
        })?;
        pcm.extend_from_slice(&bytes[data_start..data_end]);
    }
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&fmt_size.to_le_bytes());
    out.extend_from_slice(&first[fmt_start..fmt_end]);
    if fmt_size % 2 == 1 {
        out.push(0);
    }
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(&pcm);
    let size = (out.len() - 8) as u32;
    out[4..8].copy_from_slice(&size.to_le_bytes());
    save_bytes(dest, &out)?;
    Ok(out.len() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pcm16_wav(samples: &[i16]) -> Vec<u8> {
        let data_bytes = (samples.len() * 2) as u32;
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&16000u32.to_le_bytes());
        out.extend_from_slice(&32000u32.to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_bytes.to_le_bytes());
        for s in samples {
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }

    #[test]
    fn duration_and_peak_normalize() {
        let wav = pcm16_wav(&[0, 1000, -1000, 500]);
        let dur = parse_wav_duration(&wav).unwrap();
        assert!((dur - 4.0 / 16000.0).abs() < 1e-6);
        let out = peak_normalize_pcm16(&wav).unwrap();
        let (start, end) = find_chunk(&out, b"data").unwrap();
        let mut peak = 0i16;
        let mut i = start;
        while i + 1 < end {
            let s = i16::from_le_bytes([out[i], out[i + 1]]);
            peak = peak.max(s.abs());
            i += 2;
        }
        assert!(peak > 30000);
    }

    #[cfg(windows)]
    #[test]
    fn file_drop_payload_contains_wide_path_and_double_terminator() {
        use windows_sys::Win32::UI::Shell::DROPFILES;

        let payload = file_drop_payload(Path::new(r"C:\Music\song.wav"));
        let header_size = std::mem::size_of::<DROPFILES>();
        assert_eq!(&payload[0..4], &(header_size as u32).to_le_bytes());
        assert_eq!(&payload[16..20], &1i32.to_le_bytes());
        assert_eq!(&payload[payload.len() - 4..], &[0, 0, 0, 0]);
    }

    #[test]
    fn commit_pending_copies_and_keeps_source() {
        let root = std::env::temp_dir().join(format!("audiodesk-save-{}", uuid::Uuid::new_v4()));
        let pending = root.join("pending");
        fs::create_dir_all(&pending).unwrap();
        fs::write(pending.join("music.wav"), b"RIFF....WAVEfmt ").unwrap();
        let saved = commit_pending(
            &root.display().to_string(),
            "task1",
            &pending.display().to_string(),
            &serde_json::json!({"id":"task1"}),
            Some("music.wav"),
        )
        .unwrap();
        assert!(PathBuf::from(&saved.directory).join("music.wav").exists());
        assert!(pending.join("music.wav").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn clean_pending_only_removes_finished_and_stale_dirs() {
        let root = tempfile::tempdir().unwrap();
        for name in ["done", "failed", "both", "orphan"] {
            fs::create_dir_all(root.path().join(name).join("engine")).unwrap();
            fs::write(root.path().join(name).join("engine").join("a.wav"), b"12345").unwrap();
        }
        fs::write(root.path().join("note.txt"), b"x").unwrap();
        let ids = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        let left = || ["done", "failed", "both", "orphan", "note.txt"].into_iter().filter(|n| root.path().join(n).exists()).collect::<Vec<_>>();

        // 还在续做的任务引用了它，即使原任务已完成也要留着
        let freed = clean_pending(root.path(), &ids(&["done", "both"]), &ids(&["failed", "both"]), ORPHAN_PENDING_AGE);
        assert_eq!(freed, 5);
        assert_eq!(left(), ["failed", "both", "orphan", "note.txt"]);

        clean_pending(root.path(), &[], &ids(&["failed"]), std::time::Duration::ZERO);
        assert_eq!(left(), ["failed", "note.txt"]);
    }

    #[test]
    fn commit_pending_failure_keeps_pending_files() {
        let root = std::env::temp_dir().join(format!("audiodesk-save-fail-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let pending = root.join("pending");
        fs::create_dir_all(&pending).unwrap();
        fs::write(pending.join("speech.wav"), b"RIFF....WAVEfmt ").unwrap();
        let blocked = root.join("not-a-dir");
        fs::write(&blocked, b"file").unwrap();
        let err = commit_pending(
            &blocked.display().to_string(),
            "task-fail",
            &pending.display().to_string(),
            &serde_json::json!({"id":"task-fail"}),
            Some("speech.wav"),
        );
        assert!(err.is_err());
        assert!(pending.join("speech.wav").exists());
        let recovery = commit_pending(
            &root.join("writable").display().to_string(), "task-fail",
            &pending.display().to_string(), &serde_json::json!({"id":"task-fail","partial":true}), Some("speech.wav"),
        ).unwrap();
        assert_eq!(fs::read(recovery.audio_path.unwrap()).unwrap(), b"RIFF....WAVEfmt ");
        let manifest: serde_json::Value = serde_json::from_slice(&fs::read(recovery.manifest_path).unwrap()).unwrap();
        assert_eq!(manifest["partial"], true);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn concat_wav_joins_pcm() {
        let a = pcm16_wav(&[1, 2, 3, 4]);
        let b = pcm16_wav(&[5, 6]);
        let dir = std::env::temp_dir().join(format!("audiodesk-concat-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let pa = dir.join("a.wav");
        let pb = dir.join("b.wav");
        let dest = dir.join("out.wav");
        fs::write(&pa, a).unwrap();
        fs::write(&pb, b).unwrap();
        concat_wav_files(
            &[pa.display().to_string(), pb.display().to_string()],
            &dest.display().to_string(),
        )
        .unwrap();
        let out = fs::read(&dest).unwrap();
        let (start, end) = find_chunk(&out, b"data").unwrap();
        assert_eq!(end - start, 12);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concat_wav_inserts_silence_gaps_between_segments() {
        let a = pcm16_wav(&[100, 200]);
        let b = pcm16_wav(&[300, 400]);
        let dir = std::env::temp_dir().join(format!("audiodesk-concat-gap-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let pa = dir.join("a.wav");
        let pb = dir.join("b.wav");
        let dest = dir.join("out.wav");
        fs::write(&pa, a).unwrap();
        fs::write(&pb, b).unwrap();
        // 16kHz PCM16 单声道：100ms = 1600 采样 = 3200 字节静音
        concat_wav_files_with_gaps(
            &[pa.display().to_string(), pb.display().to_string()],
            &dest.display().to_string(),
            Some(&[100]),
        )
        .unwrap();
        let out = fs::read(&dest).unwrap();
        let (start, end) = find_chunk(&out, b"data").unwrap();
        assert_eq!(end - start, 8 + 3200);
        let _ = fs::remove_dir_all(&dir);
    }
}
