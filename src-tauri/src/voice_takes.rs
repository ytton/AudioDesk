//! 音色「多语气 take」的存储层。
//!
//! 目录约定（`voice_dir` 下）：
//! - `{id}.wav`            —— 代表段（平静 / 基准语气），普通播放器可直接播放
//! - `{id}.takes.json`     —— take 清单（语气名、文件、转录词、是否代表段）
//! - `takes/{id}/{n}.wav`  —— 其余语气的录音
//!
//! `voice_index.json`（见 voices.rs）里只放展示名与标签，与 take 清单解耦，
//! 这样老版本仅靠 `{id}.wav` 仍能完整工作。

use crate::error::{CmdResult, CommandError};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// 代表段（能被普通播放器直接播放的那一段）的固定语气名。
pub const PRIMARY_TONE: &str = "平静";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTake {
    /// 语种标识，如 `zh` / `ja` / `en` / `ko` / `yue` 或自定义语种；空字符串表示默认/未指定（兼容老数据）。
    #[serde(default)]
    pub language: String,
    /// 语气名，如「平静」「生气」「温柔」；同一音色内 `(language, tone)` 唯一。
    pub tone: String,
    /// 该 take 的 WAV 绝对路径。代表段指向 `{id}.wav`。
    pub wav_path: String,
    /// 这段录音实际说出的文字。
    pub prompt_text: String,
    /// 是否为代表段（普通播放器可见的那一段）。
    pub primary: bool,
    #[serde(default)]
    pub duration_sec: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TakeManifest {
    version: u32,
    #[serde(default)]
    takes: Vec<VoiceTake>,
}

impl Default for TakeManifest {
    fn default() -> Self {
        Self { version: 1, takes: Vec::new() }
    }
}

fn manifest_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.takes.json"))
}

fn takes_dir(dir: &Path, id: &str) -> PathBuf {
    dir.join("takes").join(id)
}

fn primary_wav(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.wav"))
}

fn read_manifest(dir: &Path, id: &str) -> TakeManifest {
    fs::read_to_string(manifest_path(dir, id))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_manifest(dir: &Path, id: &str, manifest: &TakeManifest) -> CmdResult<()> {
    let json = serde_json::to_string_pretty(manifest).map_err(|e| {
        CommandError::operational("io", format!("无法序列化 take 清单：{e}"), "voice_takes")
    })?;
    let target = manifest_path(dir, id);
    let tmp = dir.join(format!("{id}.takes.json.tmp"));
    fs::write(&tmp, json).map_err(|e| {
        CommandError::operational("io", format!("无法写入 take 清单：{e}"), "voice_takes")
    })?;
    fs::rename(&tmp, &target).map_err(|e| {
        CommandError::operational("io", format!("无法提交 take 清单：{e}"), "voice_takes")
    })?;
    Ok(())
}

/// 规范化语种标识，使「中文 / Mandarin / zh-CN」归并到同一键，便于同角色跨语言去重与检索。
pub fn normalize_language(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    match trimmed.to_lowercase().as_str() {
        "默认" | "通用" | "default" | "auto" => String::new(),
        "zh" | "zh-cn" | "zh_cn" | "zh-hans" | "cmn" | "mandarin" | "chinese" | "中文" | "普通话" | "国语" | "汉语" => "zh".to_string(),
        "yue" | "zh-yue" | "cantonese" | "粤语" | "广东话" => "yue".to_string(),
        "ja" | "jp" | "ja-jp" | "ja_jp" | "japanese" | "日语" | "日文" | "日本语" => "ja".to_string(),
        "en" | "en-us" | "en_us" | "en-gb" | "en_gb" | "english" | "英语" | "英文" => "en".to_string(),
        "ko" | "kr" | "ko-kr" | "ko_kr" | "korean" | "韩语" | "韩文" | "朝鲜语" => "ko".to_string(),
        "fr" | "fr-fr" | "french" | "法语" | "法文" => "fr".to_string(),
        "de" | "de-de" | "german" | "德语" | "德文" => "de".to_string(),
        "es" | "es-es" | "spanish" | "西班牙语" | "西语" => "es".to_string(),
        "ru" | "ru-ru" | "russian" | "俄语" | "俄文" => "ru".to_string(),
        _ => trimmed.to_string(),
    }
}

fn sanitize_tone(tone: &str) -> String {
    let trimmed = tone.trim();
    if trimmed.is_empty() {
        PRIMARY_TONE.to_string()
    } else {
        trimmed.to_string()
    }
}

fn same_take_key(take: &VoiceTake, language: &str, tone: &str) -> bool {
    normalize_language(&take.language) == normalize_language(language) && take.tone == tone
}

fn find_take_index(takes: &[VoiceTake], tone: &str, language: Option<&str>) -> Option<usize> {
    let target_tone = tone.trim();
    if let Some(lang) = language {
        let norm = normalize_language(lang);
        if let Some(pos) = takes.iter().position(|t| t.tone == target_tone && normalize_language(&t.language) == norm) {
            return Some(pos);
        }
        if norm.is_empty() {
            return takes.iter().position(|t| t.tone == target_tone);
        }
        return None;
    }
    takes
        .iter()
        .position(|t| t.tone == target_tone && normalize_language(&t.language).is_empty())
        .or_else(|| takes.iter().position(|t| t.tone == target_tone))
}

fn next_take_wav_path(folder: &Path, start: usize) -> PathBuf {
    let mut index = start.max(1);
    loop {
        let candidate = folder.join(format!("{index:02}.wav"));
        if !candidate.exists() {
            return candidate;
        }
        index += 1;
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

/// 列出某音色的全部 take。
///
/// 没有 take 清单时（老数据 / 刚导入的单文件音色），退化成
/// 「只有一个代表段」的结果，调用方无需区分新旧格式。
pub fn list_takes(dir: &str, id: &str) -> CmdResult<Vec<VoiceTake>> {
    let root = PathBuf::from(dir);
    let primary = primary_wav(&root, id);
    let mut manifest = read_manifest(&root, id);

    if manifest.takes.is_empty() {
        if !primary.is_file() {
            return Ok(Vec::new());
        }
        return Ok(vec![VoiceTake {
            language: String::new(),
            tone: PRIMARY_TONE.to_string(),
            wav_path: primary.display().to_string(),
            prompt_text: String::new(),
            primary: true,
            duration_sec: crate::files::wav_duration_sec(&primary),
        }]);
    }

    // 代表段始终以 `{id}.wav` 为准，防止清单里残留旧路径。
    for take in manifest.takes.iter_mut() {
        if take.primary {
            take.wav_path = primary.display().to_string();
            take.duration_sec = crate::files::wav_duration_sec(&primary);
        } else if !Path::new(&take.wav_path).is_file() {
            take.duration_sec = None;
        } else {
            take.duration_sec = crate::files::wav_duration_sec(Path::new(&take.wav_path));
        }
    }
    Ok(manifest.takes)
}

/// 新增一段语气 take（默认语种为空，兼容老接口）。
pub fn add_take(
    dir: &str,
    id: &str,
    source: &str,
    tone: &str,
    prompt_text: &str,
    replace: bool,
) -> CmdResult<VoiceTake> {
    add_take_with_lang(dir, id, source, "", tone, prompt_text, replace)
}

/// 新增一段带语种的语气 take，把 `source` 复制进音色目录。
///
/// - 同一角色内 `(language, tone)` 唯一，不同语种可以各自拥有「平静」「生气」等语气。
/// - 若该音色还没有代表段，这段 take 直接成为代表段（`{id}.wav`）。
/// - 若老音色已有 `{id}.wav` 但尚无 `.takes.json`，会自动把原代表段纳入清单，防止丢失。
pub fn add_take_with_lang(
    dir: &str,
    id: &str,
    source: &str,
    language: &str,
    tone: &str,
    prompt_text: &str,
    replace: bool,
) -> CmdResult<VoiceTake> {
    let root = PathBuf::from(dir);
    fs::create_dir_all(&root).map_err(|e| {
        CommandError::operational("io", format!("无法创建音色目录：{e}"), "add_take")
    })?;
    let src = PathBuf::from(source);
    if !src.is_file() {
        return Err(CommandError::operational("io", "语气音频不存在", "add_take"));
    }
    let lang = normalize_language(language);
    let tone = sanitize_tone(tone);
    let mut manifest = read_manifest(&root, id);

    let p_wav = primary_wav(&root, id);
    if manifest.takes.is_empty() && p_wav.is_file() {
        let existing_prompt = crate::voices::read_prompt(&root, id);
        manifest.takes.push(VoiceTake {
            language: String::new(),
            tone: PRIMARY_TONE.to_string(),
            wav_path: p_wav.display().to_string(),
            prompt_text: existing_prompt,
            primary: true,
            duration_sec: crate::files::wav_duration_sec(&p_wav),
        });
    }

    // 同语种同语气覆盖：先删掉旧的音频文件。`replace=false` 时拒绝覆盖，
    // 让批量建卡的调用方能自己决定冲突如何处理。
    let mut replaced_primary = false;
    if let Some(pos) = manifest.takes.iter().position(|t| same_take_key(t, &lang, &tone)) {
        if !replace {
            return Err(CommandError::operational(
                "exists",
                format!("语气「{tone}」已存在"),
                "add_take",
            ));
        }
        let old = manifest.takes[pos].clone();
        replaced_primary = old.primary;
        if !old.primary && Path::new(&old.wav_path).is_file() && !same_path(&src, Path::new(&old.wav_path)) {
            let _ = fs::remove_file(&old.wav_path);
        }
        manifest.takes.remove(pos);
    }

    let has_primary = manifest.takes.iter().any(|t| t.primary);
    let make_primary = !has_primary || replaced_primary;

    if make_primary {
        let next_slot = manifest.takes.len() + 1;
        if let Some(old_primary) = manifest.takes.iter_mut().find(|t| t.primary && !same_take_key(t, &lang, &tone)) {
            let folder = takes_dir(&root, id);
            if fs::create_dir_all(&folder).is_ok() {
                let backup = next_take_wav_path(&folder, next_slot);
                if fs::copy(&p_wav, &backup).is_ok() {
                    old_primary.primary = false;
                    old_primary.wav_path = backup.display().to_string();
                }
            }
        }
    }

    let dest = if make_primary {
        p_wav.clone()
    } else {
        let folder = takes_dir(&root, id);
        fs::create_dir_all(&folder).map_err(|e| {
            CommandError::operational("io", format!("无法创建 takes 目录：{e}"), "add_take")
        })?;
        next_take_wav_path(&folder, manifest.takes.len() + 1)
    };

    if !same_path(&src, &dest) {
        fs::copy(&src, &dest).map_err(|e| {
            CommandError::operational("io", format!("无法复制语气音频：{e}"), "add_take")
        })?;
    }

    let take = VoiceTake {
        language: lang,
        tone: tone.clone(),
        wav_path: dest.display().to_string(),
        prompt_text: prompt_text.to_string(),
        primary: make_primary,
        duration_sec: crate::files::wav_duration_sec(&dest),
    };
    manifest.takes.push(take.clone());
    manifest.version = 2;
    write_manifest(&root, id, &manifest)?;
    if make_primary {
        let _ = crate::voices::upsert_prompt(dir, id, prompt_text);
    }
    Ok(take)
}

/// 修改某段 take 的转录词（以及可选的新语气名），兼容老调用。
pub fn update_take(
    dir: &str,
    id: &str,
    tone: &str,
    prompt_text: Option<String>,
    new_tone: Option<String>,
) -> CmdResult<()> {
    update_take_with_lang(dir, id, tone, None, prompt_text, new_tone, None)
}

/// 修改某段 take 的转录词、语气名或语种。
pub fn update_take_with_lang(
    dir: &str,
    id: &str,
    tone: &str,
    language: Option<&str>,
    prompt_text: Option<String>,
    new_tone: Option<String>,
    new_language: Option<String>,
) -> CmdResult<()> {
    let root = PathBuf::from(dir);
    let mut manifest = read_manifest(&root, id);
    if manifest.takes.is_empty() && primary_wav(&root, id).is_file() {
        let p_wav = primary_wav(&root, id);
        manifest.takes.push(VoiceTake {
            language: String::new(),
            tone: PRIMARY_TONE.to_string(),
            wav_path: p_wav.display().to_string(),
            prompt_text: crate::voices::read_prompt(&root, id),
            primary: true,
            duration_sec: crate::files::wav_duration_sec(&p_wav),
        });
    }
    let Some(pos) = find_take_index(&manifest.takes, tone, language) else {
        return Err(CommandError::operational(
            "not_found",
            format!("音色 {id} 没有语气「{tone}」"),
            "update_take",
        ));
    };

    let target_lang = new_language
        .map(|l| normalize_language(&l))
        .unwrap_or_else(|| normalize_language(&manifest.takes[pos].language));
    let target_tone = new_tone
        .map(|t| sanitize_tone(&t))
        .unwrap_or_else(|| manifest.takes[pos].tone.clone());

    let conflict = manifest
        .takes
        .iter()
        .enumerate()
        .any(|(idx, t)| idx != pos && same_take_key(t, &target_lang, &target_tone));
    if conflict {
        return Err(CommandError::operational(
            "exists",
            format!("该语种下的语气「{target_tone}」已存在"),
            "update_take",
        ));
    }

    manifest.takes[pos].language = target_lang;
    manifest.takes[pos].tone = target_tone;
    if let Some(text) = prompt_text {
        manifest.takes[pos].prompt_text = text.clone();
        if manifest.takes[pos].primary {
            let _ = crate::voices::upsert_prompt(dir, id, &text);
        }
    }
    manifest.version = 2;
    write_manifest(&root, id, &manifest)
}

/// 删除一段 take（兼容老接口）。
pub fn remove_take(dir: &str, id: &str, tone: &str) -> CmdResult<()> {
    remove_take_with_lang(dir, id, tone, None)
}

/// 删除一段 take。代表段不允许删除（它承载能被普通播放器播放的那段音频）。
pub fn remove_take_with_lang(dir: &str, id: &str, tone: &str, language: Option<&str>) -> CmdResult<()> {
    let root = PathBuf::from(dir);
    let mut manifest = read_manifest(&root, id);
    let Some(pos) = find_take_index(&manifest.takes, tone, language) else {
        return Ok(());
    };
    if manifest.takes[pos].primary {
        return Err(CommandError::operational(
            "primary",
            "代表段不能删除，它是对外可见的那段音频。可以先把其他录音设为代表段后再删。",
            "remove_take",
        ));
    }
    let removed = manifest.takes.remove(pos);
    if Path::new(&removed.wav_path).is_file() {
        let _ = fs::remove_file(&removed.wav_path);
    }
    write_manifest(&root, id, &manifest)
}

/// 把某段 take 设为代表段（兼容老接口）。
pub fn promote_take(dir: &str, id: &str, tone: &str) -> CmdResult<()> {
    promote_take_with_lang(dir, id, tone, None)
}

/// 把某段 take 设为代表段：内容拷到 `{id}.wav`，原代表段降级保留，并同步 `prompt_text`。
pub fn promote_take_with_lang(dir: &str, id: &str, tone: &str, language: Option<&str>) -> CmdResult<()> {
    let root = PathBuf::from(dir);
    let mut manifest = read_manifest(&root, id);
    let Some(pos) = find_take_index(&manifest.takes, tone, language) else {
        return Err(CommandError::operational(
            "not_found",
            format!("音色 {id} 没有语气「{tone}」"),
            "promote_take",
        ));
    };
    if manifest.takes[pos].primary {
        return Ok(());
    }
    let source = PathBuf::from(&manifest.takes[pos].wav_path);
    if !source.is_file() {
        return Err(CommandError::operational("io", "该语气音频已丢失", "promote_take"));
    }
    let folder = takes_dir(&root, id);
    fs::create_dir_all(&folder).map_err(|e| {
        CommandError::operational("io", format!("无法创建 takes 目录：{e}"), "promote_take")
    })?;

    // 先把当前代表段备份成普通 take，再覆盖 `{id}.wav`。
    let p_wav = primary_wav(&root, id);
    let backup = next_take_wav_path(&folder, manifest.takes.len() + 1);
    if let Some(old) = manifest.takes.iter_mut().find(|t| t.primary) {
        if fs::copy(&p_wav, &backup).is_ok() {
            old.primary = false;
            old.wav_path = backup.display().to_string();
        }
    }
    fs::copy(&source, &p_wav).map_err(|e| {
        CommandError::operational("io", format!("无法写入代表段：{e}"), "promote_take")
    })?;
    if !same_path(&source, &p_wav) {
        let _ = fs::remove_file(&source);
    }
    let promoted_prompt = manifest.takes[pos].prompt_text.clone();
    manifest.takes[pos].primary = true;
    manifest.takes[pos].wav_path = p_wav.display().to_string();
    manifest.version = 2;
    write_manifest(&root, id, &manifest)?;
    let _ = crate::voices::upsert_prompt(dir, id, &promoted_prompt);
    Ok(())
}

/// 删除整个音色的 take 目录与清单（由 delete_voice 调用）。
pub fn purge(dir: &str, id: &str) {
    let root = PathBuf::from(dir);
    let _ = fs::remove_file(manifest_path(&root, id));
    let _ = fs::remove_dir_all(takes_dir(&root, id));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("audiodesk-takes-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn wav_bytes(tag: u8) -> Vec<u8> {
        let mut v = b"RIFF".to_vec();
        v.extend_from_slice(&[tag; 32]);
        v
    }

    #[test]
    fn single_file_voice_degrades_to_one_take() {
        let dir = temp_dir();
        fs::write(dir.join("solo.wav"), wav_bytes(1)).unwrap();
        let takes = list_takes(&dir.display().to_string(), "solo").unwrap();
        assert_eq!(takes.len(), 1);
        assert!(takes[0].primary);
        assert_eq!(takes[0].tone, PRIMARY_TONE);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn add_takes_keeps_primary_and_copies_files() {
        let dir = temp_dir();
        let root = dir.display().to_string();
        let calm = dir.join("calm.wav");
        let angry = dir.join("angry.wav");
        fs::write(&calm, wav_bytes(1)).unwrap();
        fs::write(&angry, wav_bytes(2)).unwrap();

        let first = add_take(&root, "hero", &calm.display().to_string(), "平静", "我回来了", true).unwrap();
        assert!(first.primary);
        let second = add_take(&root, "hero", &angry.display().to_string(), "生气", "滚开", true).unwrap();
        assert!(!second.primary);

        let takes = list_takes(&root, "hero").unwrap();
        assert_eq!(takes.len(), 2);
        assert!(takes.iter().any(|t| t.tone == "生气" && t.prompt_text == "滚开"));
        assert_eq!(fs::read(dir.join("hero.wav")).unwrap(), wav_bytes(1));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn promote_swaps_primary_audio() {
        let dir = temp_dir();
        let root = dir.display().to_string();
        let calm = dir.join("c.wav");
        let angry = dir.join("a.wav");
        fs::write(&calm, wav_bytes(1)).unwrap();
        fs::write(&angry, wav_bytes(2)).unwrap();
        add_take(&root, "v", &calm.display().to_string(), "平静", "一", true).unwrap();
        add_take(&root, "v", &angry.display().to_string(), "生气", "二", true).unwrap();
        promote_take(&root, "v", "生气").unwrap();

        assert_eq!(fs::read(dir.join("v.wav")).unwrap(), wav_bytes(2));
        let takes = list_takes(&root, "v").unwrap();
        let primary: Vec<_> = takes.iter().filter(|t| t.primary).collect();
        assert_eq!(primary.len(), 1);
        assert_eq!(primary[0].tone, "生气");
        // 原代表段降级但音频仍在
        let calm_take = takes.iter().find(|t| t.tone == "平静").unwrap();
        assert!(!calm_take.primary);
        assert_eq!(fs::read(&calm_take.wav_path).unwrap(), wav_bytes(1));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn primary_cannot_be_removed() {
        let dir = temp_dir();
        let root = dir.display().to_string();
        let calm = dir.join("c.wav");
        fs::write(&calm, wav_bytes(1)).unwrap();
        add_take(&root, "v", &calm.display().to_string(), "平静", "一", true).unwrap();
        assert!(remove_take(&root, "v", "平静").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn same_tone_overwrites_in_place() {
        let dir = temp_dir();
        let root = dir.display().to_string();
        let a = dir.join("a.wav");
        let b = dir.join("b.wav");
        fs::write(&a, wav_bytes(1)).unwrap();
        fs::write(&b, wav_bytes(2)).unwrap();
        add_take(&root, "v", &a.display().to_string(), "平静", "旧", true).unwrap();
        add_take(&root, "v", &b.display().to_string(), "平静", "新", true).unwrap();
        let takes = list_takes(&root, "v").unwrap();
        assert_eq!(takes.len(), 1);
        assert_eq!(takes[0].prompt_text, "新");
        assert_eq!(fs::read(dir.join("v.wav")).unwrap(), wav_bytes(2));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn multi_language_same_tone_coexists_on_same_character() {
        let dir = temp_dir();
        let root = dir.display().to_string();
        let zh = dir.join("zh.wav");
        let ja = dir.join("ja.wav");
        let en = dir.join("en.wav");
        fs::write(&zh, wav_bytes(1)).unwrap();
        fs::write(&ja, wav_bytes(2)).unwrap();
        fs::write(&en, wav_bytes(3)).unwrap();

        let t1 = add_take_with_lang(&root, "qianyu", &zh.display().to_string(), "中文", "平静", "你好，我是千语。", true).unwrap();
        let t2 = add_take_with_lang(&root, "qianyu", &ja.display().to_string(), "日语", "平静", "こんにちは、千語です。", true).unwrap();
        let t3 = add_take_with_lang(&root, "qianyu", &en.display().to_string(), "English", "平静", "Hello, I am Qianyu.", true).unwrap();

        assert!(t1.primary);
        assert_eq!(t1.language, "zh");
        assert!(!t2.primary);
        assert_eq!(t2.language, "ja");
        assert!(!t3.primary);
        assert_eq!(t3.language, "en");

        let takes = list_takes(&root, "qianyu").unwrap();
        assert_eq!(takes.len(), 3);
        assert_eq!(takes.iter().filter(|t| t.primary).count(), 1);
        assert_eq!(fs::read(dir.join("qianyu.wav")).unwrap(), wav_bytes(1));

        // 提升日语平静为代表段，同时不丢中文与英语
        promote_take_with_lang(&root, "qianyu", "平静", Some("ja")).unwrap();
        assert_eq!(fs::read(dir.join("qianyu.wav")).unwrap(), wav_bytes(2));
        let takes = list_takes(&root, "qianyu").unwrap();
        assert_eq!(takes.iter().find(|t| t.primary).unwrap().language, "ja");

        // 删除英语平静，只影响 en
        remove_take_with_lang(&root, "qianyu", "平静", Some("en")).unwrap();
        let takes = list_takes(&root, "qianyu").unwrap();
        assert_eq!(takes.len(), 2);
        assert!(takes.iter().any(|t| t.language == "zh"));
        assert!(takes.iter().any(|t| t.language == "ja"));
        let _ = fs::remove_dir_all(&dir);
    }
}
