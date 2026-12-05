use crate::error::{CmdResult, CommandError};
use crate::paths;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceEntry {
    pub id: String,
    pub display_name: String,
    pub wav_path: String,
    pub prompt_text: String,
    pub tags: Vec<String>,
    pub duration_sec: Option<f32>,
    pub updated_at: String,
    pub owned: bool,
    /// 多语气 take。没有清单时是「只有一个代表段」的单元素数组。
    #[serde(default)]
    pub takes: Vec<crate::voice_takes::VoiceTake>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceList {
    pub voices: Vec<VoiceEntry>,
    pub warning: Option<String>,
}

fn prompt_file(dir: &Path) -> PathBuf {
    dir.join("prompt_text")
}

pub fn parse_prompt_text(text: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((id, rest)) = line.split_once('|') {
            map.insert(id.trim().to_string(), rest.to_string());
        }
    }
    map
}

pub fn render_prompt_text(map: &BTreeMap<String, String>) -> String {
    let mut lines: Vec<String> = map.iter().map(|(k, v)| format!("{k}|{v}")).collect();
    lines.sort();
    if lines.is_empty() {
        String::new()
    } else {
        lines.join("\n") + "\n"
    }
}

pub fn id_has_illegal_path(id: &str) -> bool {
    id.contains('/') || id.contains('\\') || id.contains("..") || id.contains('\0')
}

pub fn validate_voice_id(id: &str) -> CmdResult<String> {
    if id_has_illegal_path(id) {
        return Err(CommandError::operational(
            "voice_id",
            "音色 id 不能包含路径分隔符",
            "import_wav",
        ));
    }
    let sanitized = sanitize_voice_id(id);
    if sanitized.is_empty() {
        return Err(CommandError::operational("voice_id", "音色 id 无效", "import_wav"));
    }
    Ok(sanitized)
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct VoiceMeta {
    display_name: Option<String>,
    tags: Option<Vec<String>>,
}

fn index_file(dir: &Path) -> PathBuf {
    dir.join("voice_index.json")
}

fn load_index(dir: &Path) -> BTreeMap<String, VoiceMeta> {
    let path = index_file(dir);
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_index(dir: &Path, map: &BTreeMap<String, VoiceMeta>) -> CmdResult<()> {
    fs::create_dir_all(dir).map_err(|e| {
        CommandError::operational("io", format!("无法创建音色目录：{e}"), "voice_index")
    })?;
    let json = serde_json::to_string_pretty(map).unwrap_or_else(|_| "{}".into());
    let tmp = dir.join("voice_index.json.tmp");
    fs::write(&tmp, json).map_err(|e| {
        CommandError::operational("io", format!("无法写入音色索引：{e}"), "voice_index")
    })?;
    fs::rename(&tmp, index_file(dir)).map_err(|e| {
        CommandError::operational("io", format!("无法提交音色索引：{e}"), "voice_index")
    })?;
    Ok(())
}

fn entry_from_wav(id: &str, wav: &Path, prompt: &str, owned: bool, meta: Option<&VoiceMeta>, dir: &Path) -> VoiceEntry {
    let updated = wav
        .metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .map(|t| {
            let dt: chrono::DateTime<chrono::Local> = t.into();
            dt.to_rfc3339()
        })
        .unwrap_or_default();
    let mut takes = crate::voice_takes::list_takes(&dir.display().to_string(), id).unwrap_or_default();
    // 清单里没存转录词时，回退到 prompt_text（老数据迁移路径）。
    for take in takes.iter_mut() {
        if take.prompt_text.is_empty() && take.primary {
            take.prompt_text = prompt.to_string();
        }
    }
    VoiceEntry {
        id: id.to_string(),
        display_name: meta
            .and_then(|m| m.display_name.clone())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| id.to_string()),
        wav_path: wav.display().to_string(),
        prompt_text: prompt.to_string(),
        tags: meta.and_then(|m| m.tags.clone()).unwrap_or_default(),
        duration_sec: crate::files::wav_duration_sec(wav),
        updated_at: updated,
        owned,
        takes,
    }
}

pub fn list_voices(dir: &str) -> CmdResult<VoiceList> {
    let root = PathBuf::from(dir);
    let mut warning = None;
    if paths::is_temp_voice_dir(dir) {
        warning = Some("当前路径是引擎临时演示目录，不会作为用户音色库写入。".into());
    }
    if !root.exists() {
        fs::create_dir_all(&root).map_err(|e| {
            CommandError::operational("io", format!("无法创建音色目录：{e}"), "list_voices")
        })?;
    }
    let prompt_path = prompt_file(&root);
    let prompts = if prompt_path.exists() {
        match fs::read_to_string(&prompt_path) {
            Ok(text) => parse_prompt_text(&text),
            Err(e) => {
                warning = Some(format!("无法读取 prompt_text：{e}。已列出 WAV，未改写映射。"));
                BTreeMap::new()
            }
        }
    } else {
        BTreeMap::new()
    };
    let index = load_index(&root);
    let mut seen = BTreeMap::<String, VoiceEntry>::new();
    let entries = fs::read_dir(&root).map_err(|e| {
        CommandError::operational("io", format!("无法读取音色目录：{e}"), "list_voices")
    })?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()).map(|s| s.eq_ignore_ascii_case("wav")) != Some(true) {
            continue;
        }
        let id = path.file_stem().unwrap_or_default().to_string_lossy().to_string();
        if id.is_empty() || id_has_illegal_path(&id) {
            continue;
        }
        let prompt = prompts.get(&id).cloned().unwrap_or_default();
        seen.insert(id.clone(), entry_from_wav(&id, &path, &prompt, true, index.get(&id), &root));
    }
    for (id, prompt) in &prompts {
        if seen.contains_key(id) {
            continue;
        }
        let meta = index.get(id);
        seen.insert(
            id.clone(),
            VoiceEntry {
                id: id.clone(),
                display_name: meta
                    .and_then(|m| m.display_name.clone())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| id.clone()),
                wav_path: String::new(),
                prompt_text: prompt.clone(),
                tags: meta.and_then(|m| m.tags.clone()).unwrap_or_default(),
                duration_sec: None,
                updated_at: String::new(),
                owned: false,
                takes: Vec::new(),
            },
        );
    }
    let mut out: Vec<VoiceEntry> = seen.into_values().collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(VoiceList {
        voices: out,
        warning,
    })
}

pub fn upsert_prompt(dir: &str, id: &str, text: &str) -> CmdResult<()> {
    if id_has_illegal_path(id) {
        return Err(CommandError::operational(
            "voice_id",
            "音色 id 不能包含路径分隔符",
            "upsert_prompt",
        ));
    }
    let root = PathBuf::from(dir);
    fs::create_dir_all(&root).map_err(|e| {
        CommandError::operational("io", format!("无法创建音色目录：{e}"), "upsert_prompt")
    })?;
    let file = prompt_file(&root);
    let backup = root.join("prompt_text.bak");
    let mut map = if file.exists() {
        let raw = fs::read_to_string(&file).map_err(|e| {
            CommandError::operational(
                "io",
                format!("无法读取 prompt_text，已中止写入以免丢失映射：{e}"),
                "upsert_prompt",
            )
        })?;
        parse_prompt_text(&raw)
    } else {
        BTreeMap::new()
    };
    if file.exists() {
        let _ = fs::copy(&file, &backup);
    }
    if text.is_empty() {
        map.remove(id);
    } else {
        map.insert(id.to_string(), text.to_string());
    }
    let rendered = render_prompt_text(&map);
    let tmp = root.join("prompt_text.tmp");
    {
        let mut f = fs::File::create(&tmp).map_err(|e| {
            CommandError::operational("io", format!("无法写入临时 prompt_text：{e}"), "upsert_prompt")
        })?;
        f.write_all(rendered.as_bytes()).map_err(|e| {
            CommandError::operational("io", format!("无法写入 prompt_text：{e}"), "upsert_prompt")
        })?;
    }
    fs::rename(&tmp, &file).map_err(|e| {
        CommandError::operational("io", format!("无法提交 prompt_text：{e}"), "upsert_prompt")
    })?;
    Ok(())
}

pub fn import_wav(dir: &str, source: &str, id: &str, prompt: &str, overwrite: bool) -> CmdResult<VoiceEntry> {
    if paths::is_temp_voice_dir(dir) {
        return Err(CommandError::operational(
            "temp_voice_dir",
            "当前路径是引擎临时演示目录，已拒绝写入。请使用持久音色目录。",
            "import_wav",
        ));
    }
    let voice_id = validate_voice_id(id)?;
    let root = PathBuf::from(dir);
    fs::create_dir_all(&root).map_err(|e| {
        CommandError::operational("io", format!("无法创建音色目录：{e}"), "import_wav")
    })?;
    let dest = root.join(format!("{voice_id}.wav"));
    let src = PathBuf::from(source);
    if !src.is_file() {
        return Err(CommandError::operational("io", "参考音频不存在", "import_wav"));
    }
    if dest.exists() {
        if same_file(&src, &dest) {
            upsert_prompt(dir, &voice_id, prompt)?;
            return Ok(entry_from_wav(&voice_id, &dest, prompt, true, load_index(&root).get(&voice_id), &root));
        }
        if !overwrite {
            return Err(CommandError::operational(
                "exists",
                format!("音色 {voice_id} 已存在"),
                "import_wav",
            ));
        }
    }
    fs::copy(&src, &dest).map_err(|e| {
        CommandError::operational("io", format!("无法复制参考音频：{e}"), "import_wav")
    })?;
    upsert_prompt(dir, &voice_id, prompt)?;
    Ok(entry_from_wav(&voice_id, &dest, prompt, true, load_index(&root).get(&voice_id), &root))
}

pub fn update_meta(dir: &str, id: &str, display_name: &str, tags: Vec<String>) -> CmdResult<()> {
    if id_has_illegal_path(id) {
        return Err(CommandError::operational("voice_id", "音色 id 无效", "update_voice_meta"));
    }
    let root = PathBuf::from(dir);
    let mut map = load_index(&root);
    map.insert(
        id.to_string(),
        VoiceMeta {
            display_name: Some(display_name.to_string()),
            tags: Some(tags),
        },
    );
    save_index(&root, &map)
}

pub fn export_voice(dir: &str, id: &str, dest: &str) -> CmdResult<()> {
    if id_has_illegal_path(id) {
        return Err(CommandError::operational("voice_id", "音色 id 无效", "export_voice"));
    }
    let wav = PathBuf::from(dir).join(format!("{id}.wav"));
    if !wav.is_file() {
        return Err(CommandError::operational("io", "音色文件不存在", "export_voice"));
    }
    crate::files::copy_file(&wav.display().to_string(), dest)?;
    Ok(())
}

pub fn get_voice(dir: &str, id: &str) -> CmdResult<VoiceEntry> {
    let root = PathBuf::from(dir);
    let wav = root.join(format!("{id}.wav"));
    if !wav.is_file() {
        return Err(CommandError::operational(
            "not_found",
            format!("音色 {id} 不存在"),
            "get_voice",
        ));
    }
    let prompt = read_prompt(&root, id);
    Ok(entry_from_wav(id, &wav, &prompt, true, load_index(&root).get(id), &root))
}

pub fn read_prompt(root: &Path, id: &str) -> String {
    fs::read_to_string(prompt_file(root))
        .ok()
        .map(|text| parse_prompt_text(&text).get(id).cloned().unwrap_or_default())
        .unwrap_or_default()
}

pub fn delete_voice(dir: &str, id: &str) -> CmdResult<()> {
    if id_has_illegal_path(id) {
        return Err(CommandError::operational(
            "voice_id",
            "音色 id 不能包含路径分隔符",
            "delete_voice",
        ));
    }
    let wav = PathBuf::from(dir).join(format!("{id}.wav"));
    if wav.exists() {
        fs::remove_file(&wav).map_err(|e| {
            CommandError::operational("io", format!("无法删除音色文件：{e}"), "delete_voice")
        })?;
    }
    crate::voice_takes::purge(dir, id);
    upsert_prompt(dir, id, "")?;
    Ok(())
}

pub fn sanitize_voice_id(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else if ch == ' ' {
            out.push('_');
        }
    }
    if out.is_empty() || out.chars().all(|c| c == '_') {
        format!("voice_{}", &uuid::Uuid::new_v4().to_string()[..8])
    } else {
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("audiodesk-voice-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn prompt_text_roundtrip() {
        let raw = "demo_01_man|hello\ndemo_02_woman|你好\n";
        let map = parse_prompt_text(raw);
        assert_eq!(map.get("demo_01_man").unwrap(), "hello");
        let rendered = render_prompt_text(&map);
        let again = parse_prompt_text(&rendered);
        assert_eq!(map, again);
    }

    #[test]
    fn sanitize_keeps_ascii() {
        assert!(sanitize_voice_id("旁白 女声").starts_with("voice_"));
        assert_eq!(sanitize_voice_id("narrator_01"), "narrator_01");
    }

    #[test]
    fn rejects_path_separator_id() {
        assert!(validate_voice_id("../x").is_err());
        assert!(validate_voice_id("a/b").is_err());
        assert!(validate_voice_id("a\\b").is_err());
        assert_eq!(validate_voice_id("ok_id").unwrap(), "ok_id");
    }

    #[test]
    fn import_protects_overwrite_and_keeps_prompt_only() {
        let dir = temp_dir();
        let src = dir.join("src.wav");
        fs::write(&src, b"RIFF....WAVEfmt ").unwrap();
        let dir_s = dir.display().to_string();
        import_wav(&dir_s, &src.display().to_string(), "v1", "hello", false).unwrap();
        let other = dir.join("other.wav");
        fs::write(&other, b"RIFF....WAVEfmt ").unwrap();
        let err = import_wav(&dir_s, &other.display().to_string(), "v1", "nope", false).unwrap_err();
        assert!(err.message.contains("已存在"));
        import_wav(&dir_s, &other.display().to_string(), "v1", "over", true).unwrap();
        upsert_prompt(&dir_s, "external_only", "keep me").unwrap();
        update_meta(&dir_s, "v1", "旁白", vec!["zh".into()]).unwrap();
        let list = list_voices(&dir_s).unwrap();
        assert!(list.voices.iter().any(|v| v.id == "external_only" && !v.owned));
        let v1 = list.voices.iter().find(|v| v.id == "v1").unwrap();
        assert_eq!(v1.prompt_text, "over");
        assert_eq!(v1.display_name, "旁白");
        assert_eq!(v1.tags, vec!["zh".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn upsert_aborts_when_prompt_unreadable() {
        let dir = temp_dir();
        let prompt = dir.join("prompt_text");
        fs::create_dir_all(&prompt).unwrap();
        let err = upsert_prompt(&dir.display().to_string(), "v1", "x").unwrap_err();
        assert!(err.message.contains("中止"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn same_source_updates_prompt_without_copy_error() {
        let dir = temp_dir();
        let src = dir.join("v1.wav");
        fs::write(&src, b"RIFF....WAVEfmt ").unwrap();
        let dir_s = dir.display().to_string();
        import_wav(&dir_s, &src.display().to_string(), "v1", "one", false).unwrap();
        let again = import_wav(&dir_s, &src.display().to_string(), "v1", "two", false).unwrap();
        assert_eq!(again.prompt_text, "two");
        let _ = fs::remove_dir_all(&dir);
    }
}
