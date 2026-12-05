use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPaths {
    pub app_data: String,
    pub config_file: String,
    pub engines_root: String,
    pub models_root: String,
    pub voices_dir: String,
    pub results_dir: String,
    pub logs_dir: String,
    pub downloads_dir: String,
    pub cache_dir: String,
}

pub fn known_music_dir() -> PathBuf {
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let music = PathBuf::from(profile).join("Music");
        if music.exists() {
            return music;
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

pub fn default_app_data() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into()))
                .join("AppData")
                .join("Local")
        });
    base.join("AudioDesk")
}

pub fn resolve() -> AppPaths {
    let app_data = default_app_data();
    let music = known_music_dir().join("AudioDesk");
    AppPaths {
        app_data: app_data.display().to_string(),
        config_file: app_data.join("config.json").display().to_string(),
        engines_root: app_data.join("engines").display().to_string(),
        models_root: app_data.join("models").display().to_string(),
        voices_dir: app_data.join("voices").display().to_string(),
        results_dir: music.display().to_string(),
        logs_dir: app_data.join("logs").display().to_string(),
        downloads_dir: app_data.join("downloads").display().to_string(),
        cache_dir: app_data.join("cache").display().to_string(),
    }
}

pub fn ensure_dir(path: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(path)
}

pub fn is_temp_voice_dir(path: &str) -> bool {
    let lower = path.replace('\\', "/").to_lowercase();
    lower.contains("/demo_voices")
        || lower.contains("audiocpp-ui-")
        || ((lower.contains("/temp/") || lower.contains("/tmp/"))
            && (lower.contains("demo") || lower.contains("audiocpp")))
}

pub fn looks_like_engine_dir(dir: &Path) -> bool {
    dir.join("audiocpp_server.exe").is_file()
}

pub fn find_server_exe(dir: &Path) -> Option<PathBuf> {
    let direct = dir.join("audiocpp_server.exe");
    if direct.is_file() {
        return Some(direct);
    }
    for name in ["bin", "release", "debug"] {
        let nested = dir.join(name).join("audiocpp_server.exe");
        if nested.is_file() {
            return Some(nested);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temp_voice_dir_detection() {
        assert!(is_temp_voice_dir(r"C:\Users\x\AppData\Local\Temp\audiocpp-ui-123\demo_voices"));
        assert!(!is_temp_voice_dir(r"C:\Users\x\AppData\Local\AudioDesk\voices"));
        assert!(!is_temp_voice_dir(r"C:\Users\x\AppData\Local\Temp\audiodesk-voice-test"));
    }
}
