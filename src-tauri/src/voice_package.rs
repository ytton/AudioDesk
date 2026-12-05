//! 音色打包格式 `.adv`（AudioDesk Voice）。
//!
//! 设计目标：**双击就能用普通播放器听**，同时携带全部语气数据。
//!
//! 文件布局：
//! ```text
//! [代表段 WAV 完整字节] [ZIP 区：voice.json + audio/*.wav] [20 字节尾部索引]
//! ```
//!
//! - 普通播放器只读文件头部的 RIFF/WAVE，播放完 data chunk 就停止，
//!   尾部附加数据被忽略（与 WAV 尾部挂 ID3 的常见做法一致）。
//! - 尾部索引从文件末尾反向定位 ZIP 区，因此不需要把整个文件读进内存。
//! - ZIP 区里的 `voice.json` 记录名称、标签、每个语气的转录词与文件名。
//!
//! 尾部索引（小端）：
//! ```text
//! magic:   "ADV1"   (4 字节)
//! zip_off: u64      (8 字节) ZIP 区起始偏移
//! zip_len: u64      (8 字节) ZIP 区长度
//! ```

use crate::error::{CmdResult, CommandError};
use crate::voice_takes::{self, VoiceTake};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::CompressionMethod;

const MAGIC: &[u8; 4] = b"ADV1";
const TRAILER_LEN: usize = 4 + 8 + 8;
/// 打包格式自身的版本号，写进 voice.json 的 `formatVersion`。
const FORMAT_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageTake {
    /// 语种标识，如 `zh` / `ja` / `en`；老包缺省为空。
    #[serde(default)]
    pub language: String,
    /// 语气名。
    pub tone: String,
    /// 该 take 实际说出的文字。
    #[serde(default)]
    pub prompt_text: String,
    /// ZIP 区内的相对路径，代表段为 `audio/primary.wav`。
    pub file: String,
    pub primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageManifest {
    pub format_version: u32,
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub takes: Vec<PackageTake>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedVoice {
    pub id: String,
    pub display_name: String,
    pub take_count: usize,
}

fn operational(code: &str, message: impl Into<String>, op: &str) -> CommandError {
    CommandError::operational(code, message, op)
}

/// 从尾部索引解析出 ZIP 区。返回 None 表示这不是一个 `.adv` 文件。
fn locate_zip(bytes: &[u8]) -> Option<(usize, usize)> {
    if bytes.len() < TRAILER_LEN {
        return None;
    }
    let tail = &bytes[bytes.len() - TRAILER_LEN..];
    if &tail[..4] != MAGIC {
        return None;
    }
    let zip_off = u64::from_le_bytes(tail[4..12].try_into().ok()?) as usize;
    let zip_len = u64::from_le_bytes(tail[12..20].try_into().ok()?) as usize;
    let zip_end = zip_off.checked_add(zip_len)?;
    if zip_off > bytes.len() || zip_end > bytes.len() - TRAILER_LEN {
        return None;
    }
    Some((zip_off, zip_len))
}

/// 判断某个文件是否是 `.adv` 打包格式（读文件尾部 20 字节即可）。
pub fn is_package(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else { return false };
    if meta.len() < TRAILER_LEN as u64 {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else { return false };
    use std::io::{Seek, SeekFrom};
    if file.seek(SeekFrom::End(-(TRAILER_LEN as i64))).is_err() {
        return false;
    }
    let mut tail = [0u8; TRAILER_LEN];
    if file.read_exact(&mut tail).is_err() {
        return false;
    }
    &tail[..4] == MAGIC
}

fn write_zip(manifest: &PackageManifest, audio: &[(String, Vec<u8>)]) -> CmdResult<Vec<u8>> {
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let json = serde_json::to_vec_pretty(manifest)
        .map_err(|e| operational("io", format!("无法序列化音色清单：{e}"), "export_voice_package"))?;
    writer
        .start_file("voice.json", options)
        .map_err(|e| operational("io", format!("无法写入音色清单：{e}"), "export_voice_package"))?;
    writer
        .write_all(&json)
        .map_err(|e| operational("io", format!("无法写入音色清单：{e}"), "export_voice_package"))?;

    for (name, bytes) in audio {
        writer
            .start_file(name.as_str(), options)
            .map_err(|e| operational("io", format!("无法写入 {name}：{e}"), "export_voice_package"))?;
        writer
            .write_all(bytes)
            .map_err(|e| operational("io", format!("无法写入 {name}：{e}"), "export_voice_package"))?;
    }

    let cursor = writer
        .finish()
        .map_err(|e| operational("io", format!("无法完成打包：{e}"), "export_voice_package"))?;
    Ok(cursor.into_inner())
}

/// 把音色导出成 `.adv` 单文件。
///
/// 文件头部就是代表段的 WAV，因此导出后双击即可用任意播放器试听。
pub fn export_package(dir: &str, id: &str, dest: &str, display_name: &str, tags: Vec<String>) -> CmdResult<()> {
    let root = PathBuf::from(dir);
    let primary = root.join(format!("{id}.wav"));
    if !primary.is_file() {
        return Err(operational("io", "音色缺少代表段音频，无法导出", "export_voice_package"));
    }
    let takes = voice_takes::list_takes(dir, id)?;
    if takes.is_empty() {
        return Err(operational("io", "该音色没有可导出的语气音频", "export_voice_package"));
    }

    let primary_bytes = fs::read(&primary)
        .map_err(|e| operational("io", format!("无法读取代表段音频：{e}"), "export_voice_package"))?;

    let mut manifest_takes = Vec::with_capacity(takes.len());
    let mut audio: Vec<(String, Vec<u8>)> = Vec::new();
    for (index, take) in takes.iter().enumerate() {
        let source = Path::new(&take.wav_path);
        let bytes = fs::read(source)
            .map_err(|e| operational("io", format!("无法读取语气「{}」音频：{e}", take.tone), "export_voice_package"))?;
        let file = if take.primary {
            "audio/primary.wav".to_string()
        } else {
            format!("audio/take_{:02}.wav", index + 1)
        };
        manifest_takes.push(PackageTake {
            language: take.language.clone(),
            tone: take.tone.clone(),
            prompt_text: take.prompt_text.clone(),
            file: file.clone(),
            primary: take.primary,
        });
        audio.push((file, bytes));
    }

    let manifest = PackageManifest {
        format_version: FORMAT_VERSION,
        id: id.to_string(),
        display_name: display_name.to_string(),
        tags,
        takes: manifest_takes,
    };

    let zip_bytes = write_zip(&manifest, &audio)?;
    let zip_off = primary_bytes.len() as u64;
    let zip_len = zip_bytes.len() as u64;

    let mut out = Vec::with_capacity(primary_bytes.len() + zip_bytes.len() + TRAILER_LEN);
    out.extend_from_slice(&primary_bytes);
    out.extend_from_slice(&zip_bytes);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&zip_off.to_le_bytes());
    out.extend_from_slice(&zip_len.to_le_bytes());

    let dest_path = PathBuf::from(dest);
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| operational("io", format!("无法创建导出目录：{e}"), "export_voice_package"))?;
    }
    let tmp = dest_path.with_extension("adv.tmp");
    fs::write(&tmp, &out)
        .map_err(|e| operational("io", format!("无法写入导出文件：{e}"), "export_voice_package"))?;
    fs::rename(&tmp, &dest_path)
        .map_err(|e| operational("io", format!("无法提交导出文件：{e}"), "export_voice_package"))?;
    Ok(())
}

/// 读取 `.adv` 文件里的清单（不落盘），用于导入前预览。
pub fn read_package_manifest(path: &Path) -> CmdResult<PackageManifest> {
    let bytes = fs::read(path)
        .map_err(|e| operational("io", format!("无法读取文件：{e}"), "read_voice_package"))?;
    let Some((off, len)) = locate_zip(&bytes) else {
        return Err(operational("format", "不是有效的 AudioDesk 音色包", "read_voice_package"));
    };
    let zip_slice = &bytes[off..off + len];
    let mut archive = zip::ZipArchive::new(Cursor::new(zip_slice))
        .map_err(|e| operational("format", format!("音色包内容损坏：{e}"), "read_voice_package"))?;
    let mut json = String::new();
    archive
        .by_name("voice.json")
        .map_err(|e| operational("format", format!("音色包缺少 voice.json：{e}"), "read_voice_package"))?
        .read_to_string(&mut json)
        .map_err(|e| operational("format", format!("无法读取音色包清单：{e}"), "read_voice_package"))?;
    serde_json::from_str(&json)
        .map_err(|e| operational("format", format!("音色包清单格式错误：{e}"), "read_voice_package"))
}

/// 导入 `.adv` 音色包：名称、标签、全部语气音频与转录词一次性还原。
///
/// `id_override` 为空时使用包内 id。同名音色已存在时需 `overwrite` 才覆盖。
pub fn import_package(dir: &str, source: &str, id_override: Option<String>, overwrite: bool) -> CmdResult<ImportedVoice> {
    let src = PathBuf::from(source);
    if !src.is_file() {
        return Err(operational("io", "音色包文件不存在", "import_voice_package"));
    }
    let bytes = fs::read(&src)
        .map_err(|e| operational("io", format!("无法读取音色包：{e}"), "import_voice_package"))?;
    let Some((off, len)) = locate_zip(&bytes) else {
        return Err(operational("format", "不是有效的 AudioDesk 音色包", "import_voice_package"));
    };

    let mut archive = zip::ZipArchive::new(Cursor::new(&bytes[off..off + len]))
        .map_err(|e| operational("format", format!("音色包内容损坏：{e}"), "import_voice_package"))?;

    let manifest: PackageManifest = {
        let mut json = String::new();
        archive
            .by_name("voice.json")
            .map_err(|e| operational("format", format!("音色包缺少 voice.json：{e}"), "import_voice_package"))?
            .read_to_string(&mut json)
            .map_err(|e| operational("format", format!("无法读取音色包清单：{e}"), "import_voice_package"))?;
        serde_json::from_str(&json)
            .map_err(|e| operational("format", format!("音色包清单格式错误：{e}"), "import_voice_package"))?
    };

    let raw_id = id_override
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| manifest.id.clone());
    let id = crate::voices::validate_voice_id(&raw_id)?;

    let root = PathBuf::from(dir);
    if crate::paths::is_temp_voice_dir(dir) {
        return Err(operational(
            "temp_voice_dir",
            "当前路径是引擎临时演示目录，已拒绝写入。请使用持久音色目录。",
            "import_voice_package",
        ));
    }
    fs::create_dir_all(&root)
        .map_err(|e| operational("io", format!("无法创建音色目录：{e}"), "import_voice_package"))?;

    let exists = root.join(format!("{id}.wav")).exists() || root.join(format!("{id}.takes.json")).exists();
    if exists && !overwrite {
        return Err(operational("exists", format!("音色 {id} 已存在"), "import_voice_package"));
    }
    if exists {
        crate::voices::delete_voice(dir, &id)?;
    }

    // 先解出全部音频到临时目录，全部成功后再提交，避免半成品。
    let staging = root.join(format!(".import-{id}-{}", &uuid::Uuid::new_v4().to_string()[..8]));
    fs::create_dir_all(&staging)
        .map_err(|e| operational("io", format!("无法创建临时目录：{e}"), "import_voice_package"))?;

    let result = (|| -> CmdResult<ImportedVoice> {
        let mut staged: Vec<(String, String, String, bool, String)> = Vec::new(); // (language, tone, path, primary, prompt)
        for take in &manifest.takes {
            let mut buf = Vec::new();
            archive
                .by_name(&take.file)
                .map_err(|e| operational("format", format!("音色包缺少 {}：{e}", take.file), "import_voice_package"))?
                .read_to_end(&mut buf)
                .map_err(|e| operational("format", format!("无法读取 {}：{e}", take.file), "import_voice_package"))?;
            if buf.is_empty() {
                return Err(operational("format", format!("{} 内容为空", take.file), "import_voice_package"));
            }
            let safe_name = take.file.replace(['/', '\\'], "_");
            let path = staging.join(safe_name);
            fs::write(&path, &buf)
                .map_err(|e| operational("io", format!("无法解压音频：{e}"), "import_voice_package"))?;
            staged.push((
                take.language.clone(),
                take.tone.clone(),
                path.display().to_string(),
                take.primary,
                take.prompt_text.clone(),
            ));
        }
        if staged.is_empty() {
            return Err(operational("format", "音色包里没有任何语气音频", "import_voice_package"));
        }

        // 保证有且仅有一个代表段。
        if !staged.iter().any(|t| t.3) {
            if let Some(first) = staged.first_mut() {
                first.3 = true;
            }
        }
        let mut seen_primary = false;
        for item in staged.iter_mut() {
            if item.3 {
                if seen_primary {
                    item.3 = false;
                }
                seen_primary = true;
            }
        }

        // 代表段先落地为 {id}.wav，其余按语种+语气逐条写入。
        for (lang, tone, path, primary, prompt) in &staged {
            if *primary {
                voice_takes::add_take_with_lang(dir, &id, path, lang, tone, prompt, true)?;
            }
        }
        for (lang, tone, path, primary, prompt) in &staged {
            if !*primary {
                voice_takes::add_take_with_lang(dir, &id, path, lang, tone, prompt, true)?;
            }
        }

        // 名称与标签
        crate::voices::update_meta(dir, &id, &manifest.display_name, manifest.tags.clone())?;

        Ok(ImportedVoice {
            id: id.clone(),
            display_name: manifest.display_name.clone(),
            take_count: staged.len(),
        })
    })();

    let _ = fs::remove_dir_all(&staging);
    if result.is_err() {
        // 失败时清理半成品，保持目录干净。
        let _ = crate::voices::delete_voice(dir, &id);
    }
    result
}

/// 把 take 列表转成前端展示用的紧凑结构（供导出前确认）。
pub fn summarize(takes: &[VoiceTake]) -> Vec<(String, bool)> {
    takes.iter().map(|t| (t.tone.clone(), t.primary)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("audiodesk-adv-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn wav_bytes(tag: u8, len: usize) -> Vec<u8> {
        let mut v = b"RIFF".to_vec();
        v.extend_from_slice(&(len as u32).to_le_bytes());
        v.extend_from_slice(b"WAVEfmt ");
        v.extend(std::iter::repeat_n(tag, len));
        v
    }

    fn seed_voice(dir: &Path) -> String {
        let root = dir.display().to_string();
        let calm = dir.join("calm.wav");
        let angry = dir.join("angry.wav");
        fs::write(&calm, wav_bytes(1, 64)).unwrap();
        fs::write(&angry, wav_bytes(2, 64)).unwrap();
        voice_takes::add_take(&root, "hero", &calm.display().to_string(), "平静", "我回来了", true).unwrap();
        voice_takes::add_take(&root, "hero", &angry.display().to_string(), "生气", "滚开", true).unwrap();
        root
    }

    #[test]
    fn exported_file_starts_with_playable_wav() {
        let dir = temp_dir();
        let root = seed_voice(&dir);
        let dest = dir.join("hero.adv");
        export_package(&root, "hero", &dest.display().to_string(), "英雄", vec!["男声".into()]).unwrap();

        let bytes = fs::read(&dest).unwrap();
        // 文件头必须是代表段的 WAV
        assert_eq!(&bytes[..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");
        assert_eq!(bytes[12..16].to_vec(), wav_bytes(1, 64)[12..16].to_vec());
        // 尾部索引可定位
        assert!(locate_zip(&bytes).is_some());
        assert!(is_package(&dest));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn roundtrip_preserves_names_tones_and_prompts() {
        let dir = temp_dir();
        let root = seed_voice(&dir);
        let dest = dir.join("hero.adv");
        export_package(&root, "hero", &dest.display().to_string(), "英雄", vec!["男声".into()]).unwrap();

        let manifest = read_package_manifest(&dest).unwrap();
        assert_eq!(manifest.display_name, "英雄");
        assert_eq!(manifest.tags, vec!["男声".to_string()]);
        assert_eq!(manifest.takes.len(), 2);
        assert!(manifest.takes.iter().any(|t| t.tone == "生气" && t.prompt_text == "滚开"));

        // 导入到新目录
        let target = temp_dir();
        let imported = import_package(&target.display().to_string(), &dest.display().to_string(), None, false).unwrap();
        assert_eq!(imported.id, "hero");
        assert_eq!(imported.display_name, "英雄");
        assert_eq!(imported.take_count, 2);

        let takes = voice_takes::list_takes(&target.display().to_string(), "hero").unwrap();
        assert_eq!(takes.len(), 2);
        let calm = takes.iter().find(|t| t.tone == "平静").unwrap();
        assert!(calm.primary);
        assert_eq!(calm.prompt_text, "我回来了");
        let angry = takes.iter().find(|t| t.tone == "生气").unwrap();
        assert!(!angry.primary);
        assert_eq!(angry.prompt_text, "滚开");
        // 代表段音频内容正确
        assert_eq!(fs::read(target.join("hero.wav")).unwrap(), wav_bytes(1, 64));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&target);
    }

    #[test]
    fn import_rejects_existing_without_overwrite() {
        let dir = temp_dir();
        let root = seed_voice(&dir);
        let dest = dir.join("hero.adv");
        export_package(&root, "hero", &dest.display().to_string(), "英雄", vec![]).unwrap();

        let target = temp_dir();
        let t = target.display().to_string();
        import_package(&t, &dest.display().to_string(), None, false).unwrap();
        let err = import_package(&t, &dest.display().to_string(), None, false).unwrap_err();
        assert!(err.message.contains("已存在"));
        // 覆盖导入成功
        import_package(&t, &dest.display().to_string(), None, true).unwrap();
        let takes = voice_takes::list_takes(&t, "hero").unwrap();
        assert_eq!(takes.len(), 2);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&target);
    }

    #[test]
    fn plain_wav_is_not_a_package() {
        let dir = temp_dir();
        let wav = dir.join("plain.wav");
        fs::write(&wav, wav_bytes(1, 64)).unwrap();
        assert!(!is_package(&wav));
        assert!(read_package_manifest(&wav).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn promote_then_export_changes_playable_head() {
        let dir = temp_dir();
        let root = seed_voice(&dir);
        voice_takes::promote_take(&root, "hero", "生气").unwrap();
        let dest = dir.join("hero2.adv");
        export_package(&root, "hero", &dest.display().to_string(), "英雄", vec![]).unwrap();
        let bytes = fs::read(&dest).unwrap();
        // 现在文件头应该是「生气」那段的音频内容
        assert_eq!(&bytes[..4], b"RIFF");
        assert_eq!(bytes[12..16].to_vec(), wav_bytes(2, 64)[12..16].to_vec());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn roundtrip_preserves_multilingual_takes() {
        let dir = temp_dir();
        let root = dir.display().to_string();
        let zh = dir.join("zh.wav");
        let ja = dir.join("ja.wav");
        fs::write(&zh, wav_bytes(1, 64)).unwrap();
        fs::write(&ja, wav_bytes(2, 64)).unwrap();
        voice_takes::add_take_with_lang(&root, "role", &zh.display().to_string(), "zh", "平静", "你好", true).unwrap();
        voice_takes::add_take_with_lang(&root, "role", &ja.display().to_string(), "ja", "平静", "こんにちは", true).unwrap();

        let dest = dir.join("role.adv");
        export_package(&root, "role", &dest.display().to_string(), "角色", vec!["女声".into()]).unwrap();

        let target = temp_dir();
        let t = target.display().to_string();
        let imported = import_package(&t, &dest.display().to_string(), None, false).unwrap();
        assert_eq!(imported.take_count, 2);
        let takes = voice_takes::list_takes(&t, "role").unwrap();
        assert_eq!(takes.len(), 2);
        assert!(takes.iter().any(|x| x.language == "zh" && x.tone == "平静" && x.primary));
        assert!(takes.iter().any(|x| x.language == "ja" && x.tone == "平静" && !x.primary));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&target);
    }
}
