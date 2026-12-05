//! 音色卡批量落库。
//!
//! 语音创作页允许用户一次性收集多段不同语气的录音，再整体存成一张音色卡。
//! 这里把「新建卡」与「给已有卡补语气」收敛成一个原子操作：任何一段失败都会
//! 回滚已经写入的内容，避免留下半张卡。
//!
//! 目录约定沿用 `voice_takes`：代表段是 `{id}.wav`（普通播放器可直接播放），
//! 其余语气放在 `takes/{id}/{n}.wav`，清单在 `{id}.takes.json`。

use crate::error::{CmdResult, CommandError};
use crate::voice_takes::{self, PRIMARY_TONE};
use crate::voices;
use serde::Deserialize;
use std::path::{Path, PathBuf};

/// 前端提交的一段语气。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardTake {
    /// 语种标识，如 `zh` / `ja` / `en` / `ko`；空表示默认/未指定。
    #[serde(default)]
    pub language: String,
    /// 音频源文件路径。
    pub source: String,
    /// 语气名，如「平静」「生气」。
    pub tone: String,
    /// 这段录音实际说出的文字，必须逐字对应。
    pub prompt_text: String,
}

/// 选出代表段：优先「平静」，否则用第一段。
///
/// 代表段要能被普通播放器直接播放，所以挑最中性的一段。
fn pick_primary(takes: &[CardTake]) -> usize {
    takes
        .iter()
        .position(|t| t.tone.trim() == PRIMARY_TONE)
        .unwrap_or(0)
}

fn validate(takes: &[CardTake]) -> CmdResult<()> {
    if takes.is_empty() {
        return Err(CommandError::operational(
            "input",
            "音色卡至少需要一段录音",
            "save_voice_card",
        ));
    }
    for take in takes {
        if !Path::new(&take.source).is_file() {
            return Err(CommandError::operational(
                "io",
                format!("语气「{}」的音频不存在", take.tone.trim()),
                "save_voice_card",
            ));
        }
        if take.prompt_text.trim().is_empty() {
            return Err(CommandError::operational(
                "input",
                format!("语气「{}」缺少转录词，克隆质量会明显下降", take.tone.trim()),
                "save_voice_card",
            ));
        }
    }
    Ok(())
}

/// 保存音色卡。
///
/// - `id` 为 `None`：按 `display_name` 新建一张卡，多段语气一次写入。
/// - `id` 为 `Some`：把多段语气追加到已有音色，代表段保持不变。
pub fn save_card(
    dir: &str,
    id: Option<String>,
    display_name: &str,
    tags: Vec<String>,
    takes: &[CardTake],
    overwrite: bool,
) -> CmdResult<voices::VoiceEntry> {
    validate(takes)?;
    match id {
        Some(existing) => append_card(dir, &existing, takes),
        None => create_card(dir, display_name, tags, takes, overwrite),
    }
}

fn create_card(
    dir: &str,
    display_name: &str,
    tags: Vec<String>,
    takes: &[CardTake],
    _overwrite: bool,
) -> CmdResult<voices::VoiceEntry> {
    let root = PathBuf::from(dir);
    let stem = voices::sanitize_voice_id(display_name);
    let base = if stem.is_empty() { "voice".to_string() } else { stem };
    let mut voice_id = base.clone();
    let mut attempt = 0;
    while root.join(format!("{voice_id}.wav")).exists() {
        attempt += 1;
        if attempt > 50 {
            return Err(CommandError::operational(
                "exists",
                "无法为该名称分配唯一的音色 id，请换一个名称",
                "save_voice_card",
            ));
        }
        let salt = uuid::Uuid::new_v4().simple().to_string();
        voice_id = format!("{base}_{}", &salt[..4]);
    }

    let primary = pick_primary(takes);
    // 代表段必须先落盘：`add_take` 发现该音色还没有代表段时，会把第一段直接
    // 写成 `{id}.wav`。所以先提交代表段，再追加其余语气。
    let mut ordered: Vec<&CardTake> = Vec::with_capacity(takes.len());
    ordered.push(&takes[primary]);
    ordered.extend(takes.iter().enumerate().filter(|(i, _)| *i != primary).map(|(_, t)| t));

    for take in &ordered {
        // replace=true：同语种同名语气在本次提交内出现两次时后写胜出。
        if let Err(error) = voice_takes::add_take_with_lang(
            dir,
            &voice_id,
            &take.source,
            &take.language,
            &take.tone,
            &take.prompt_text,
            true,
        ) {
            voices::delete_voice(dir, &voice_id).ok();
            return Err(error);
        }
    }
    // `prompt_text` 映射仍要维护：老版本和 `{id}.wav` 单文件路径都依赖它。
    voices::upsert_prompt(dir, &voice_id, &takes[primary].prompt_text)?;

    let name = display_name.trim();
    if !name.is_empty() || !tags.is_empty() {
        let fallback = name.is_empty();
        voices::update_meta(
            dir,
            &voice_id,
            if fallback { &voice_id } else { name },
            tags,
        )?;
    }
    voices::get_voice(dir, &voice_id)
}

fn append_card(dir: &str, id: &str, takes: &[CardTake]) -> CmdResult<voices::VoiceEntry> {
    let root = PathBuf::from(dir);
    let voice_id = voices::validate_voice_id(id)?;
    if !root.join(format!("{voice_id}.wav")).is_file() {
        return Err(CommandError::operational(
            "not_found",
            format!("音色 {voice_id} 不存在"),
            "save_voice_card",
        ));
    }
    // 补丁语义：追加/覆盖语气，但不改卡名和标签。
    // 与已有语气撞名（包括代表段）时一律覆盖——用户在确认框里已经被告知；
    // 覆盖代表段时新音频会接任代表段（`add_take` 内部处理）。
    let mut added: Vec<(String, String)> = Vec::new();
    for take in takes {
        match voice_takes::add_take_with_lang(
            dir,
            &voice_id,
            &take.source,
            &take.language,
            &take.tone,
            &take.prompt_text,
            true,
        ) {
            Ok(saved) => added.push((saved.language, saved.tone)),
            Err(error) => {
                for (lang, tone) in &added {
                    let _ = voice_takes::remove_take_with_lang(dir, &voice_id, tone, Some(lang));
                }
                return Err(error);
            }
        }
    }
    // 代表段的转录词可能刚被覆盖，`prompt_text` 映射得跟着更新，
    // 否则旧版本与 `{id}.wav` 单文件路径会拿到过期的转录词。
    if let Some(primary) = voice_takes::list_takes(dir, &voice_id)?
        .into_iter()
        .find(|t| t.primary)
    {
        voices::upsert_prompt(dir, &voice_id, &primary.prompt_text)?;
    }
    voices::get_voice(dir, &voice_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("audiodesk-card-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn wav(tag: u8) -> Vec<u8> {
        let mut v = b"RIFF".to_vec();
        v.extend_from_slice(&[tag; 64]);
        v
    }

    fn take(dir: &Path, name: &str, tag: u8, tone: &str, text: &str) -> CardTake {
        take_lang(dir, name, tag, "", tone, text)
    }

    fn take_lang(dir: &Path, name: &str, tag: u8, language: &str, tone: &str, text: &str) -> CardTake {
        let path = dir.join(name);
        fs::write(&path, wav(tag)).unwrap();
        CardTake {
            language: language.into(),
            source: path.display().to_string(),
            tone: tone.into(),
            prompt_text: text.into(),
        }
    }

    #[test]
    fn creates_card_with_every_tone_at_once() {
        let dir = temp_dir();
        let voice_dir = dir.join("voices");
        let takes = vec![
            take(&dir, "a.wav", 1, "生气", "滚开"),
            take(&dir, "b.wav", 2, "平静", "我回来了"),
            take(&dir, "c.wav", 3, "温柔", "别怕"),
        ];
        let entry = save_card(
            &voice_dir.display().to_string(),
            None,
            "测试音色",
            vec!["男声".into()],
            &takes,
            false,
        )
        .unwrap();
        assert_eq!(entry.display_name, "测试音色");
        assert_eq!(entry.takes.len(), 3);
        // 「平静」被选为代表段，其余保留为普通语气
        let primary = entry.takes.iter().find(|t| t.primary).unwrap();
        assert_eq!(primary.tone, "平静");
        assert_eq!(primary.prompt_text, "我回来了");
        assert_eq!(entry.takes.iter().filter(|t| t.primary).count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn falls_back_to_first_take_when_no_calm_tone() {
        let dir = temp_dir();
        let voice_dir = dir.join("voices");
        let takes = vec![
            take(&dir, "a.wav", 1, "生气", "滚开"),
            take(&dir, "b.wav", 2, "悲伤", "算了"),
        ];
        let entry = save_card(
            &voice_dir.display().to_string(),
            None,
            "无平静",
            vec![],
            &takes,
            false,
        )
        .unwrap();
        assert_eq!(entry.takes.iter().find(|t| t.primary).unwrap().tone, "生气");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn appends_takes_without_touching_primary() {
        let dir = temp_dir();
        let voice_dir = dir.join("voices").display().to_string();
        let first = vec![take(&dir, "a.wav", 1, "平静", "你好")];
        let entry = save_card(&voice_dir, None, "补丁音色", vec![], &first, false).unwrap();
        let id = entry.id.clone();
        let primary_path = entry.wav_path.clone();

        let patch = vec![
            take(&dir, "b.wav", 2, "生气", "走开"),
            take(&dir, "c.wav", 3, "开心", "太好了"),
        ];
        let entry = save_card(&voice_dir, Some(id), "", vec![], &patch, false).unwrap();
        assert_eq!(entry.takes.len(), 3);
        assert_eq!(entry.takes.iter().find(|t| t.primary).unwrap().tone, "平静");
        // 代表段文件没被替换
        assert_eq!(entry.wav_path, primary_path);
        assert_eq!(fs::read(&primary_path).unwrap(), wav(1));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn overwrites_existing_non_primary_tone_when_patching() {
        let dir = temp_dir();
        let voice_dir = dir.join("voices").display().to_string();
        let first = vec![take(&dir, "a.wav", 1, "平静", "你好")];
        let entry = save_card(&voice_dir, None, "覆盖音色", vec![], &first, false).unwrap();
        let id = entry.id.clone();
        let primary_path = entry.wav_path.clone();

        let first_patch = vec![take(&dir, "b.wav", 2, "生气", "走开")];
        let entry = save_card(&voice_dir, Some(id.clone()), "", vec![], &first_patch, false).unwrap();
        assert_eq!(entry.takes.len(), 2);

        // 再补一次同名「生气」：应该覆盖而不是报错，总段数不变。
        let second_patch = vec![take(&dir, "c.wav", 3, "生气", "滚出去")];
        let entry = save_card(&voice_dir, Some(id), "", vec![], &second_patch, false).unwrap();
        assert_eq!(entry.takes.len(), 2);
        let angry = entry.takes.iter().find(|t| t.tone == "生气").unwrap();
        assert_eq!(angry.prompt_text, "滚出去");
        // 代表段仍是「平静」且文件未被换掉。
        assert_eq!(entry.takes.iter().find(|t| t.primary).unwrap().tone, "平静");
        assert_eq!(entry.wav_path, primary_path);
        assert_eq!(fs::read(&primary_path).unwrap(), wav(1));
        let _ = fs::remove_dir_all(&dir);
    }

    // 补丁撞上代表段语气：允许覆盖，新音频接任代表段，旧音频降级为普通 take 保留。
    #[test]
    fn patch_over_primary_tone_promotes_new_audio_and_keeps_old() {
        let dir = temp_dir();
        let voice_dir = dir.join("voices").display().to_string();
        let first = vec![take(&dir, "a.wav", 1, "平静", "你好")];
        let entry = save_card(&voice_dir, None, "覆盖代表段", vec![], &first, false).unwrap();
        let id = entry.id.clone();
        let primary_path = entry.wav_path.clone();

        let patch = vec![take(&dir, "b.wav", 2, "平静", "换掉代表段")];
        let entry = save_card(&voice_dir, Some(id.clone()), "", vec![], &patch, false).unwrap();

        // 仍然只有一段（同名覆盖而非追加），但它已经是新音频。
        assert_eq!(entry.takes.len(), 1);
        let primary = entry.takes.iter().find(|t| t.primary).unwrap();
        assert_eq!(primary.tone, "平静");
        assert_eq!(primary.prompt_text, "换掉代表段");
        assert_eq!(entry.wav_path, primary_path);
        assert_eq!(fs::read(&primary_path).unwrap(), wav(2));
        // `prompt_text` 映射跟着代表段走，否则老路径会拿到过期转录词。
        assert_eq!(entry.prompt_text, "换掉代表段");
        let _ = fs::remove_dir_all(&dir);
    }

    // 覆盖代表段时，如果卡里还有别的语气，它们不能被误降级或丢音频。
    #[test]
    fn patch_over_primary_tone_leaves_other_takes_intact() {
        let dir = temp_dir();
        let voice_dir = dir.join("voices").display().to_string();
        let first = vec![
            take(&dir, "a.wav", 1, "平静", "你好"),
            take(&dir, "b.wav", 2, "生气", "走开"),
        ];
        let entry = save_card(&voice_dir, None, "多段覆盖", vec![], &first, false).unwrap();
        let id = entry.id.clone();

        let patch = vec![take(&dir, "c.wav", 3, "平静", "新的平静")];
        let entry = save_card(&voice_dir, Some(id), "", vec![], &patch, false).unwrap();

        assert_eq!(entry.takes.len(), 2);
        let primaries: Vec<_> = entry.takes.iter().filter(|t| t.primary).collect();
        assert_eq!(primaries.len(), 1, "只能有一个代表段");
        assert_eq!(primaries[0].prompt_text, "新的平静");
        let angry = entry.takes.iter().find(|t| t.tone == "生气").unwrap();
        assert_eq!(angry.prompt_text, "走开");
        assert!(Path::new(&angry.wav_path).is_file(), "其他语气音频不能丢");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_missing_transcript_and_leaves_nothing_behind() {
        let dir = temp_dir();
        let voice_dir = dir.join("voices");
        let takes = vec![
            take(&dir, "a.wav", 1, "平静", "你好"),
            take(&dir, "b.wav", 2, "生气", "   "),
        ];
        let error = save_card(
            &voice_dir.display().to_string(),
            None,
            "缺转录词",
            vec![],
            &takes,
            false,
        )
        .unwrap_err();
        assert!(error.to_string().contains("转录词"), "{error}");
        // 校验在落盘之前，目录里不应出现任何 wav
        let leftover: Vec<_> = fs::read_dir(&voice_dir)
            .map(|it| it.flatten().collect())
            .unwrap_or_default();
        assert!(leftover.is_empty(), "不应留下半张卡：{leftover:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn duplicate_display_name_gets_a_distinct_id() {
        let dir = temp_dir();
        let voice_dir = dir.join("voices").display().to_string();
        let takes = vec![take(&dir, "a.wav", 1, "平静", "你好")];
        let first = save_card(&voice_dir, None, "同名", vec![], &takes, false).unwrap();
        let second = save_card(&voice_dir, None, "同名", vec![], &takes, false).unwrap();
        assert_ne!(first.id, second.id);
        assert_eq!(voices::list_voices(&voice_dir).unwrap().voices.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn creates_and_appends_multilingual_role_voice_card() {
        let dir = temp_dir();
        let voice_dir = dir.join("voices").display().to_string();
        let initial = vec![
            take_lang(&dir, "zh_calm.wav", 1, "zh", "平静", "你好，我是千语。"),
            take_lang(&dir, "ja_calm.wav", 2, "ja", "平静", "こんにちは、千語です。"),
        ];
        let entry = save_card(&voice_dir, None, "陈千语", vec!["女声".into()], &initial, false).unwrap();
        assert_eq!(entry.takes.len(), 2);
        assert_eq!(entry.takes.iter().find(|t| t.primary).unwrap().language, "zh");

        // 补充英语平静 + 日语温柔，不覆盖中文代表段
        let more = vec![
            take_lang(&dir, "en_calm.wav", 3, "en", "平静", "Hello, I am Qianyu."),
            take_lang(&dir, "ja_soft.wav", 4, "ja", "温柔", "大丈夫だよ。"),
        ];
        let updated = save_card(&voice_dir, Some(entry.id), "", vec![], &more, false).unwrap();
        assert_eq!(updated.takes.len(), 4);
        assert_eq!(updated.takes.iter().filter(|t| t.primary).count(), 1);
        assert_eq!(updated.takes.iter().find(|t| t.primary).unwrap().language, "zh");
        let _ = fs::remove_dir_all(&dir);
    }
}
