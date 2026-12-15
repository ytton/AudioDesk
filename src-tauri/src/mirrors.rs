/// 国内高频模型托管站（与 Hugging Face 官方兼容的 HF_ENDPOINT 地址）
pub const HF_MIRROR_ENDPOINT: &str = "https://hf-mirror.com";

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
        return vec![
            format!("{HF_MIRROR_ENDPOINT}/{rest}"),
            trimmed.to_string(),
        ];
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
                "https://hf-mirror.com/audio-cpp/audio.cpp-gguf/resolve/main/kokoro.gguf",
                "https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/main/kokoro.gguf",
            ]
        );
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
