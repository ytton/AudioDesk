use crate::engine;
use crate::error::{CmdResult, CommandError};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub const PACKAGE_ID: &str = "moss_music_style_q4";
const PACKAGE_DIR: &str = "Music-Style-Recognizer";
const CAPTION_ARCHIVE: &str = "ace-caption-windows-x64.zip";
const AUDIO_TOWER: &str = "moss-aud-f16.gguf";
const LANGUAGE_MODEL: &str = "moss-lm-q4_k_m.gguf";
const RUNTIME_DIR: &str = "runtime-75923e70";

// HOT-Step's full dataset-caption prompt is intentionally detailed. A shorter
// version caused MOSS to omit the required caption line for ordinary songs.
const PROSE_PROMPT: &str = r#"Write music dataset metadata grounded in the song's audible content. If audio is attached, describe what you actually HEAR and use title, artist, and lyrics only as weak secondary context.

Return EXACTLY 5 lines in plain text and nothing else. Each field must start at the beginning of its own new line. Never place two fields on the same line.

Use this exact output template:
genre: <comma-separated genre/style tags, most specific first>
caption: <2 to 4 sentences on one line>
bpm: <estimated BPM as integer, e.g. 120>
key: <note plus lowercase mode, e.g. 'C minor' or 'F# major'>
signature: <numerator only - one of 2, 3, 4, 6>

Caption rules:
- Line 1 is REQUIRED and must begin with `genre:`. Line 2 is REQUIRED and must begin with `caption:` followed by the description. Never omit it, never leave it blank, and never answer with the metadata fields alone. If you are unsure of everything else, still write the caption.
- The caption is 2 to 4 sentences, roughly 25 to 60 words, on a single line. Reference captions average about 30 words; a longer caption is not a better one, and padding it with invented detail is worse than stopping.
- Cover these, woven into flowing description rather than listed:
    - genre and subgenre, named plainly
    - the instruments actually present, named concretely
    - vocal character (or state that the track is instrumental and name what carries the lead line)
    - mood and atmosphere
    - production style and sonic character
- NEVER state BPM, key, or time signature in the caption text. They have dedicated fields below, and repeating them in the caption does not match how this model was trained.
- The genre you name in the caption MUST agree with the `genre:` field. Contradicting yourself between the two is worse than naming neither.
- Describe the WHOLE track, weighted by how much of it each part occupies. Intros, outros, interludes and breakdowns are often unrepresentative: a quiet piano or percussion intro before a heavy song does not make the song ambient or classical. Base the genre and caption on the style that dominates most of the running time; mention a contrasting intro or outro only as a secondary detail.
- Name things concretely: `808 bass`, `brushed snare`, `detuned saw lead`, `palm-muted guitar`, `upright piano` - not `interesting textures` or `lush soundscapes`.
- No vague imagery or stacked adjectives ('neon skies, electric hearts'), no marketing copy, and no listener-reaction language ('keeps you moving', 'emotionally resonant').
- Avoid generic openings like 'This track is' when more specific wording can be used immediately.
- If the track is instrumental, say so and name the instrument carrying the lead line.
- Start `genre:` on line 1, `caption:` on line 2, `bpm:` on line 3, `key:` on line 4, and `signature:` on line 5.
- Do not merge fields together. For example, do not output `genre: ... bpm: ... key: ...` on one line.
- Do not use markdown, bullets, numbering, code fences, labels before the template, or commentary after the template.
- Do not mention the artist name or song title in the caption.
- If audio is not attached or a field cannot be determined from available evidence, write N/A for that field instead of guessing."#;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MusicStyleAnalysis {
    pub style: String,
    pub genre: String,
    pub caption: String,
    pub bpm: Option<u32>,
    pub key: Option<String>,
    pub signature: Option<String>,
}

struct WorkDir(PathBuf);

impl WorkDir {
    fn create() -> CmdResult<Self> {
        let path =
            std::env::temp_dir().join(format!("audiodesk-music-style-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).map_err(|err| {
            CommandError::operational(
                "io",
                format!("无法创建曲风识别临时目录：{err}"),
                "recognize_music_style",
            )
        })?;
        Ok(Self(path))
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn recognize(models_root: &str, audio_path: &str) -> CmdResult<MusicStyleAnalysis> {
    let package = PathBuf::from(models_root).join(PACKAGE_DIR);
    let archive = package.join(CAPTION_ARCHIVE);
    let audio_tower = package.join(AUDIO_TOWER);
    let language_model = package.join(LANGUAGE_MODEL);
    let missing = [
        archive.as_path(),
        audio_tower.as_path(),
        language_model.as_path(),
    ]
    .into_iter()
    .filter(|path| {
        fs::metadata(path)
            .map(|meta| !meta.is_file() || meta.len() == 0)
            .unwrap_or(true)
    })
    .map(|path| {
        path.file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    })
    .collect::<Vec<_>>();
    if !missing.is_empty() {
        return Err(CommandError::operational(
            "model_missing",
            format!("曲风识别包不完整，缺少：{}", missing.join("、")),
            "recognize_music_style",
        )
        .with_details(PACKAGE_ID));
    }

    let source = PathBuf::from(audio_path);
    if !source.is_file() {
        return Err(CommandError::operational(
            "input",
            "找不到待识别的音频文件",
            "recognize_music_style",
        ));
    }

    let runtime = package.join(RUNTIME_DIR);
    let exe = match find_captioner(&runtime) {
        Some(path) => path,
        None => {
            engine::extract_zip(&archive, &runtime)?;
            find_captioner(&runtime).ok_or_else(|| {
                CommandError::operational(
                    "runtime",
                    "Captioner 压缩包中没有 ace-caption.exe，请重新下载该文件",
                    "recognize_music_style",
                )
            })?
        }
    };

    let work = WorkDir::create()?;
    let prompt = work.0.join("prompt.prose.txt");
    let list = work.0.join("songs.tsv");
    let output_base = work.0.join("0");
    fs::write(&prompt, PROSE_PROMPT).map_err(|err| {
        CommandError::operational(
            "io",
            format!("无法写入曲风提示词：{err}"),
            "recognize_music_style",
        )
    })?;
    fs::write(
        &list,
        format!("{}\t{}", source.display(), output_base.display()),
    )
    .map_err(|err| {
        CommandError::operational(
            "io",
            format!("无法写入曲风任务清单：{err}"),
            "recognize_music_style",
        )
    })?;

    let mut command = Command::new(&exe);
    command
        .arg("--models")
        .arg(&package)
        .arg("--lm")
        .arg(&language_model)
        .arg("--max-seconds")
        .arg("120")
        .arg("--src-list")
        .arg(&list)
        .args([
            "--mode",
            "prose",
            "--temperature",
            "0",
            "--rep-penalty",
            "1.0",
            "--freq-penalty",
            "0.3",
        ])
        .arg("--prompt-file")
        .arg(format!("prose={}", prompt.display()))
        .env("CUDA_VISIBLE_DEVICES", "-1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if let Some(parent) = exe.parent() {
        command.current_dir(parent);
    }
    hide_console(&mut command);

    let output = command.output().map_err(|err| {
        CommandError::operational(
            "runtime",
            format!("无法启动 HOT-Step captioner：{err}"),
            "recognize_music_style",
        )
    })?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        return Err(CommandError::operational(
            "captioner",
            format!("曲风识别进程异常结束（{}）", output.status),
            "recognize_music_style",
        )
        .with_details(log_tail(&stderr)));
    }

    let caption_path = reported_output_path(&stderr)
        .filter(|path| path.is_file())
        .or_else(|| output_base.is_file().then_some(output_base.clone()))
        .or_else(|| find_generated_output(&work.0));
    let caption_path = caption_path.ok_or_else(|| {
        CommandError::operational(
            "empty",
            "曲风模型运行完成，但没有生成分析结果",
            "recognize_music_style",
        )
        .with_details(log_tail(&stderr))
    })?;
    let prose = fs::read_to_string(&caption_path).map_err(|err| {
        CommandError::operational(
            "io",
            format!("无法读取曲风分析结果：{err}"),
            "recognize_music_style",
        )
    })?;
    parse_analysis(&prose)
}

fn find_captioner(root: &Path) -> Option<PathBuf> {
    if !root.is_dir() {
        return None;
    }
    walkdir::WalkDir::new(root)
        .max_depth(4)
        .into_iter()
        .filter_map(Result::ok)
        .find(|entry| {
            entry.file_type().is_file()
                && entry
                    .file_name()
                    .to_string_lossy()
                    .eq_ignore_ascii_case("ace-caption.exe")
        })
        .map(|entry| entry.into_path())
}

fn reported_output_path(stderr: &str) -> Option<PathBuf> {
    stderr.lines().find_map(|line| {
        if !line.contains("[MOSS]") || !line.contains("prose") {
            return None;
        }
        let rest = line.split_once("->")?.1.trim();
        let path = rest
            .rsplit_once(" (")
            .map(|(path, _)| path)
            .unwrap_or(rest)
            .trim()
            .trim_matches('"');
        (!path.is_empty()).then(|| PathBuf::from(path))
    })
}

fn find_generated_output(root: &Path) -> Option<PathBuf> {
    walkdir::WalkDir::new(root)
        .max_depth(2)
        .into_iter()
        .filter_map(Result::ok)
        .find(|entry| {
            entry.file_type().is_file()
                && entry.file_name().to_string_lossy().starts_with('0')
                && entry.path().extension().and_then(|value| value.to_str()) != Some("wav")
        })
        .map(|entry| entry.into_path())
}

fn parse_analysis(text: &str) -> CmdResult<MusicStyleAnalysis> {
    let fields = parse_fields(text);
    let genre = useful(fields.get("genre")).unwrap_or_default();
    let caption = useful(fields.get("caption")).unwrap_or_default();
    if genre.is_empty() || caption.is_empty() {
        return Err(CommandError::operational(
            "invalid_output",
            "曲风模型返回的不是 genre/caption 音乐分析，已拒绝把它写入风格框",
            "recognize_music_style",
        )
        .with_details(text.trim().chars().take(800).collect::<String>()));
    }
    let bpm = useful(fields.get("bpm")).and_then(|value| {
        value
            .split(|ch: char| !ch.is_ascii_digit())
            .find(|part| !part.is_empty())
            .and_then(|part| part.parse::<u32>().ok())
            .filter(|value| (30..=300).contains(value))
    });
    let key = useful(fields.get("key"));
    let signature = useful(fields.get("signature")).and_then(|value| {
        let number = value.split('/').next().unwrap_or(&value).trim();
        matches!(number, "2" | "3" | "4" | "6").then(|| number.to_string())
    });
    let mut parts = vec![genre.clone(), caption.clone()];
    if let Some(value) = bpm {
        parts.push(format!("{value} BPM"));
    }
    Ok(MusicStyleAnalysis {
        style: parts.join(", "),
        genre,
        caption,
        bpm,
        key,
        signature,
    })
}

fn parse_fields(text: &str) -> HashMap<String, String> {
    const LABELS: [&str; 5] = ["genre", "caption", "bpm", "key", "signature"];
    let mut fields = HashMap::new();
    let mut last: Option<String> = None;
    for raw in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if raw.starts_with("```") {
            continue;
        }
        let line = raw.trim_start_matches(['*', '-', ' ']);
        let found = LABELS.iter().find_map(|label| {
            let prefix = line.get(..label.len())?;
            if !prefix.eq_ignore_ascii_case(label) {
                return None;
            }
            let rest = line.get(label.len()..)?.trim_start();
            let value = rest.strip_prefix(':').or_else(|| rest.strip_prefix('：'))?;
            Some((*label, value.trim().trim_matches(['*', '`']).trim()))
        });
        if let Some((label, value)) = found {
            fields.insert(label.to_string(), value.to_string());
            last = Some(label.to_string());
        } else if let Some(label) = &last {
            let value = fields.entry(label.clone()).or_insert_with(String::new);
            if !value.is_empty() {
                value.push(' ');
            }
            value.push_str(line);
        }
    }
    fields
}

fn useful(value: Option<&String>) -> Option<String> {
    value
        .map(|value| value.trim())
        .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("n/a"))
        .map(str::to_string)
}

fn log_tail(log: &str) -> String {
    let lines = log
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect::<Vec<_>>();
    lines
        .iter()
        .skip(lines.len().saturating_sub(10))
        .copied()
        .collect::<Vec<_>>()
        .join("\n")
}

fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let _ = command;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hot_step_five_line_output() {
        let result = parse_analysis(
            "genre: synth-pop, dance-pop\ncaption: Bright female lead vocals ride analog pads, a pulsing bass synth and crisp electronic drums. The production is glossy and energetic.\nbpm: 118\nkey: F# minor\nsignature: 4/4",
        )
        .unwrap();
        assert_eq!(result.genre, "synth-pop, dance-pop");
        assert_eq!(result.bpm, Some(118));
        assert_eq!(result.key.as_deref(), Some("F# minor"));
        assert_eq!(result.signature.as_deref(), Some("4"));
        assert!(result.style.contains("analog pads"));
    }

    #[test]
    fn parses_markdown_and_spaced_labels_without_accepting_arbitrary_text() {
        let result = parse_analysis(
            "```text\n- **Genre :** dream pop, electronic ballad\n- **Caption：** Breathy female vocals float over synth pads and sparse piano. The production is spacious and intimate.\n- **BPM:** 98\n- **Key:** Ab minor\n- **Signature:** 4/4\n```",
        )
        .unwrap();
        assert_eq!(result.genre, "dream pop, electronic ballad");
        assert_eq!(result.bpm, Some(98));
        assert_eq!(result.signature.as_deref(), Some("4"));
    }

    #[test]
    fn rejects_metadata_that_omits_the_music_description() {
        let err = parse_analysis("genre: pop, vocaloid\nbpm: 100\nkey: Ab minor\nsignature: 4/4")
            .unwrap_err();
        assert_eq!(err.code, "invalid_output");
    }

    #[test]
    fn rejects_lyrics_instead_of_music_metadata() {
        let err = parse_analysis("不小心惹了洛丽 想钻进她的心里\n他们都一起同归").unwrap_err();
        assert_eq!(err.code, "invalid_output");
    }

    #[test]
    fn reads_reported_output_path() {
        let path =
            reported_output_path("[MOSS] prose   -> C:\\Temp\\style output\\0 (6.1s)").unwrap();
        assert_eq!(path, PathBuf::from("C:\\Temp\\style output\\0"));
    }
}
