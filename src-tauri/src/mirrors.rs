/// 国内高频模型托管站（与 Hugging Face 官方兼容的 HF_ENDPOINT 地址）
pub const HF_MIRROR_ENDPOINT: &str = "https://hf-mirror.com";

/// ModelScope（魔搭）上与 Hugging Face 同步的仓库：(HF 前缀, ModelScope 前缀)。
/// 同名仓库未必是同一作者，只列逐个文件比对过 sha256、确认内容一致的。
const MODELSCOPE_REPOS: [(&str, &str); 6] = [
    ("audio-cpp/", "audio-cpp/"),
    ("Qwen/", "Qwen/"),
    ("tencent/HY-MT1.5-1.8B-GGUF/", "Tencent-Hunyuan/HY-MT1.5-1.8B-GGUF/"),
    ("ampixa/sanoTTS/", "ampixa/sanoTTS/"),
    ("microsoft/VibeVoice-ASR-BitNet/", "microsoft/VibeVoice-ASR-BitNet/"),
    ("samuel-vitorino/sopro-v2-turbo/", "samuel-vitorino/sopro-v2-turbo/"),
];

/// `rest` 形如 `owner/repo/resolve/main/file`；锁定了具体提交的文件不走 ModelScope，两边的提交号对不上
fn modelscope_url(rest: &str) -> Option<String> {
    let (from, to) = MODELSCOPE_REPOS.iter().find(|(from, _)| rest.starts_with(from))?;
    let (repo, file) = rest[from.len()..].split_once("resolve/main/")?;
    Some(format!("https://modelscope.cn/models/{to}{repo}resolve/master/{file}"))
}

const GITHUB_MIRROR_PREFIXES: [&str; 2] = ["https://ghfast.top/", "https://gh-proxy.com/"];

/// 生成按优先级排序的下载候选地址列表：开启国内镜像优先时先走镜像，失败后自动回退原始官方地址。
pub fn candidate_download_urls(url: &str, prefer_china_mirror: bool) -> Vec<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if !prefer_china_mirror {
        return vec![trimmed.to_string()];
    }
    if let Some(rest) = trimmed.strip_prefix("https://huggingface.co/") {
        let mut out: Vec<String> = modelscope_url(rest).into_iter().collect();
        out.push(format!("{HF_MIRROR_ENDPOINT}/{rest}"));
        out.push(trimmed.to_string());
        return out;
    }
    if trimmed.starts_with("https://github.com/")
        || trimmed.starts_with("https://raw.githubusercontent.com/")
    {
        let mut out: Vec<String> = GITHUB_MIRROR_PREFIXES
            .iter()
            .map(|prefix| format!("{prefix}{trimmed}"))
            .collect();
        out.push(trimmed.to_string());
        return out;
    }
    vec![trimmed.to_string()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_huggingface_to_hf_mirror_with_official_fallback() {
        let urls = candidate_download_urls(
            "https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/main/kokoro.gguf",
            true,
        );
        assert_eq!(
            urls,
            vec![
                "https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/kokoro.gguf",
                "https://hf-mirror.com/audio-cpp/audio.cpp-gguf/resolve/main/kokoro.gguf",
                "https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/main/kokoro.gguf",
            ]
        );
    }

    #[test]
    fn modelscope_only_covers_verified_repos_on_main() {
        assert_eq!(
            modelscope_url("tencent/HY-MT1.5-1.8B-GGUF/resolve/main/HY-MT1.5-1.8B-Q8_0.gguf").as_deref(),
            Some("https://modelscope.cn/models/Tencent-Hunyuan/HY-MT1.5-1.8B-GGUF/resolve/master/HY-MT1.5-1.8B-Q8_0.gguf")
        );
        assert_eq!(modelscope_url("someone/else-GGUF/resolve/main/a.gguf"), None);
        assert_eq!(modelscope_url("audio-cpp/audio.cpp-gguf/resolve/0123abcd/a.gguf"), None);
    }

    #[test]
    fn rewrites_github_release_to_mirrors_with_official_fallback() {
        let urls = candidate_download_urls(
            "https://github.com/0xShug0/audio.cpp/releases/download/v0.9.5/engine.zip",
            true,
        );
        assert_eq!(
            urls,
            vec![
                "https://ghfast.top/https://github.com/0xShug0/audio.cpp/releases/download/v0.9.5/engine.zip",
                "https://gh-proxy.com/https://github.com/0xShug0/audio.cpp/releases/download/v0.9.5/engine.zip",
                "https://github.com/0xShug0/audio.cpp/releases/download/v0.9.5/engine.zip",
            ]
        );
    }

    #[test]
    fn keeps_original_url_when_mirror_disabled_or_already_mirrored() {
        assert_eq!(
            candidate_download_urls("https://huggingface.co/a/b", false),
            vec!["https://huggingface.co/a/b"]
        );
        assert_eq!(
            candidate_download_urls("https://ghfast.top/https://github.com/a/b.zip", true),
            vec!["https://ghfast.top/https://github.com/a/b.zip"]
        );
        assert_eq!(
            candidate_download_urls("http://127.0.0.1:8080/test.bin", true),
            vec!["http://127.0.0.1:8080/test.bin"]
        );
    }
}
