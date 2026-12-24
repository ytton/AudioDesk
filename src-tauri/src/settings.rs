use crate::error::{CmdResult, CommandError};
use crate::paths;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

impl WindowState {
    pub const DEFAULT_SIZE: (u32, u32) = (1280, 840);
    pub const MIN_SIZE: (u32, u32) = (960, 672);
    /// 0.2.0 及更早的默认值。存着这个尺寸说明用户没调过，跟着用新的默认值。
    pub const PREVIOUS_DEFAULT_SIZE: (u32, u32) = (1180, 812);
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            width: Self::DEFAULT_SIZE.0,
            height: Self::DEFAULT_SIZE.1,
            maximized: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineSettings {
    pub install_root: String,
    pub active_version_dir: String,
    pub backend: String,
    pub last_check_at: Option<String>,
    pub last_check_tag: Option<String>,
    pub last_check_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathSettings {
    pub models_root: String,
    pub results_dir: String,
    pub voice_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSettings {
    pub auto_start_service: bool,
    pub idle_unload: String,
    pub port: u16,
    pub host: String,
    pub device: i32,
    pub threads: i32,
    pub max_loaded_models: i32,
    pub lazy_load: bool,
}

fn default_true() -> bool {
    true
}

fn default_ai_provider_mode() -> String {
    "auto".into()
}

fn default_local_llm_model() -> String {
    "qwen2_5_3b_q4_k_m".into()
}

fn default_local_backend() -> String {
    "auto".into()
}

fn default_idle_unload_sec() -> u64 {
    45
}

fn default_mcp_port() -> u16 {
    8788
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettings {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub max_context_tokens: u64,
    pub max_output_tokens: u64,
    pub vision: bool,
    /// 思考内容显示方式：hidden / collapsed / inline
    pub thinking_display: String,
    /// 推理等级：none / off / low / medium / high
    pub reasoning_level: String,
    /// 推理参数格式：effort（reasoning_effort）/ thinking（enable_thinking）/ budget（thinking.budget_tokens）
    pub reasoning_param: String,
    /// 允许内置 AI 助手调用软件功能（工具）
    #[serde(default = "default_true")]
    pub tools_enabled: bool,
    /// 模型来源策略：auto（外部优先，未配置自动用内置本地模型）/ local / external
    #[serde(default = "default_ai_provider_mode")]
    pub provider_mode: String,
    /// 内置本地文本/翻译模型预设 ID
    #[serde(default = "default_local_llm_model")]
    pub local_model_id: String,
    /// 可选自定义本地 .gguf 文件路径
    #[serde(default)]
    pub local_custom_gguf: String,
    /// 内置本地文本推理后端：auto / cuda / vulkan / cpu
    #[serde(default = "default_local_backend")]
    pub local_backend: String,
    /// 内置本地文本模型闲置自动释放秒数（0 表示不自动停止）
    #[serde(default = "default_idle_unload_sec")]
    pub local_idle_unload_sec: u64,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            base_url: String::new(),
            api_key: String::new(),
            model: String::new(),
            max_context_tokens: 32768,
            max_output_tokens: 4096,
            vision: false,
            thinking_display: "collapsed".into(),
            reasoning_level: "none".into(),
            reasoning_param: "effort".into(),
            tools_enabled: true,
            provider_mode: default_ai_provider_mode(),
            local_model_id: default_local_llm_model(),
            local_custom_gguf: String::new(),
            local_backend: default_local_backend(),
            local_idle_unload_sec: default_idle_unload_sec(),
        }
    }
}

/// 对外 MCP 服务设置：外部 agent（ZCode/Claude/Codex 等）通过本地 HTTP 调用软件能力
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_mcp_port")]
    pub port: u16,
    #[serde(default = "default_mcp_host")]
    pub host: String,
    #[serde(default)]
    pub access_token: String,
}

fn default_mcp_host() -> String { "127.0.0.1".into() }

impl Default for McpSettings {
    fn default() -> Self {
        Self { enabled: true, port: default_mcp_port(), host: default_mcp_host(), access_token: String::new() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub schema_version: u32,
    pub auto_start: bool,
    pub silent_start: bool,
    pub close_to_tray: bool,
    pub notify_on_complete: bool,
    pub last_page: String,
    pub last_speech_mode: String,
    pub last_audio_tool: String,
    pub close_hint_shown: bool,
    #[serde(default = "default_true")]
    pub prefer_china_mirror: bool,
    #[serde(default = "default_true")]
    pub auto_check_update: bool,
    #[serde(default)]
    pub config_warning: Option<String>,
    #[serde(default)]
    pub model_defaults: BTreeMap<String, String>,
    pub window: WindowState,
    pub engine: EngineSettings,
    pub paths: PathSettings,
    pub runtime: RuntimeSettings,
    #[serde(default)]
    pub ai: AiSettings,
    #[serde(default)]
    pub mcp: McpSettings,
}

pub const CURRENT_SCHEMA_VERSION: u32 = 2;
pub const DEFAULT_ENGINE_PORT: u16 = 18080;

impl Settings {
    pub fn default_from_paths() -> Self {
        let p = paths::resolve();
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            auto_start: false,
            silent_start: false,
            close_to_tray: true,
            notify_on_complete: true,
            last_page: "speech".into(),
            last_speech_mode: "tts".into(),
            last_audio_tool: "asr".into(),
            close_hint_shown: false,
            prefer_china_mirror: true,
            auto_check_update: true,
            config_warning: None,
            model_defaults: BTreeMap::new(),
            window: WindowState::default(),
            engine: EngineSettings {
                install_root: p.engines_root.clone(),
                active_version_dir: String::new(),
                backend: "auto".into(),
                last_check_at: None,
                last_check_tag: None,
                last_check_error: None,
            },
            paths: PathSettings {
                models_root: p.models_root.clone(),
                results_dir: p.results_dir.clone(),
                voice_dir: p.voices_dir.clone(),
            },
            runtime: RuntimeSettings {
                auto_start_service: true,
                idle_unload: "immediate".into(),
                port: DEFAULT_ENGINE_PORT,
                host: "127.0.0.1".into(),
                device: 0,
                threads: 4,
                max_loaded_models: 1,
                lazy_load: true,
            },
            ai: AiSettings::default(),
            mcp: McpSettings::default(),
        }
    }
}

fn config_path() -> PathBuf {
    PathBuf::from(paths::resolve().config_file)
}

fn json_str(v: &Value, camel: &str, snake: &str) -> Option<String> {
    v.get(camel)
        .or_else(|| v.get(snake))
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
}

pub fn recover_from_value(value: &Value) -> Settings {
    let mut settings = Settings::default_from_paths();
    if let Some(defaults) = value.get("modelDefaults").or_else(|| value.get("model_defaults")).and_then(Value::as_object) {
        settings.model_defaults = defaults.iter().filter_map(|(key, value)| value.as_str().map(|id| (key.clone(), id.into()))).collect();
    }
    if let Some(v) = value.get("schemaVersion").or_else(|| value.get("schema_version")).and_then(|x| x.as_u64()) {
        settings.schema_version = v as u32;
    }
    if let Some(b) = value.get("autoStart").or_else(|| value.get("auto_start")).and_then(|x| x.as_bool()) {
        settings.auto_start = b;
    }
    if let Some(b) = value.get("silentStart").or_else(|| value.get("silent_start")).and_then(|x| x.as_bool()) {
        settings.silent_start = b;
    }
    if let Some(b) = value.get("closeToTray").or_else(|| value.get("close_to_tray")).and_then(|x| x.as_bool()) {
        settings.close_to_tray = b;
    }
    if let Some(b) = value.get("preferChinaMirror").or_else(|| value.get("prefer_china_mirror")).and_then(|x| x.as_bool()) {
        settings.prefer_china_mirror = b;
    }
    if let Some(b) = value.get("autoCheckUpdate").or_else(|| value.get("auto_check_update")).and_then(|x| x.as_bool()) {
        settings.auto_check_update = b;
    }
    if let Some(page) = json_str(value, "lastPage", "last_page") {
        settings.last_page = page;
    }
    if let Some(engine) = value.get("engine") {
        if let Some(v) = json_str(engine, "installRoot", "install_root") {
            settings.engine.install_root = v;
        }
        if let Some(v) = json_str(engine, "activeVersionDir", "active_version_dir") {
            settings.engine.active_version_dir = v;
        }
        if let Some(v) = json_str(engine, "backend", "backend") {
            settings.engine.backend = v;
        }
    }
    if let Some(p) = value.get("paths") {
        if let Some(v) = json_str(p, "modelsRoot", "models_root") {
            settings.paths.models_root = v;
        }
        if let Some(v) = json_str(p, "resultsDir", "results_dir") {
            settings.paths.results_dir = v;
        }
        if let Some(v) = json_str(p, "voiceDir", "voice_dir") {
            if !paths::is_temp_voice_dir(&v) {
                settings.paths.voice_dir = v;
            }
        }
    }
    if let Some(w) = value.get("window") {
        settings.window.x = w.get("x").and_then(|x| x.as_i64()).map(|n| n as i32);
        settings.window.y = w.get("y").and_then(|x| x.as_i64()).map(|n| n as i32);
        if let Some(n) = w.get("width").and_then(|x| x.as_u64()) {
            settings.window.width = n as u32;
        }
        if let Some(n) = w.get("height").and_then(|x| x.as_u64()) {
            settings.window.height = n as u32;
        }
        if let Some(b) = w.get("maximized").and_then(|x| x.as_bool()) {
            settings.window.maximized = b;
        }
    }
    if let Some(r) = value.get("runtime") {
        if let Some(b) = r.get("autoStartService").or_else(|| r.get("auto_start_service")).and_then(|x| x.as_bool()) {
            settings.runtime.auto_start_service = b;
        }
        if let Some(n) = r.get("port").and_then(|x| x.as_u64()) {
            settings.runtime.port = n as u16;
        }
        if let Some(v) = json_str(r, "host", "host") {
            settings.runtime.host = v;
        }
    }
    if let Some(a) = value.get("ai") {
        if let Ok(ai) = serde_json::from_value::<AiSettings>(a.clone()) {
            settings.ai = ai;
        }
    }
    if let Some(m) = value.get("mcp") {
        if let Ok(mcp) = serde_json::from_value::<McpSettings>(m.clone()) {
            settings.mcp = mcp;
        }
    }
    migrate_settings(&mut settings);
    settings
}

fn migrate_settings(settings: &mut Settings) -> bool {
    let mut changed = false;
    if settings.schema_version < CURRENT_SCHEMA_VERSION {
        // 早期版本默认使用 8080，容易与其他本机服务冲突；迁移到 18080，保留用户自定义非 8080 端口。
        if settings.runtime.port == 8080 {
            settings.runtime.port = DEFAULT_ENGINE_PORT;
        }
        settings.schema_version = CURRENT_SCHEMA_VERSION;
        changed = true;
    }
    if settings.runtime.port == 0 {
        settings.runtime.port = DEFAULT_ENGINE_PORT;
        changed = true;
    }
    changed
}

pub fn to_disk_value(settings: &Settings) -> Value {
    let mut value = serde_json::to_value(settings).unwrap_or_else(|_| Value::Object(Default::default()));
    value["runtime"]["idleUnload"] = Value::String("immediate".into());
    value["runtime"]["lazyLoad"] = Value::Bool(true);
    if let Some(obj) = value.as_object_mut() {
        obj.remove("configWarning");
        obj.remove("config_warning");
    }
    value
}

pub fn backup_corrupt_config(original: &Path) -> Result<PathBuf, String> {
    let sidecar = original.with_file_name("config.json.corrupt");
    let ts = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let stamped = original.with_file_name(format!("config.json.corrupt.{ts}"));
    fs::copy(original, &stamped).map_err(|e| format!("无法复制损坏配置到时间戳备份：{e}"))?;
    fs::copy(original, &sidecar).map_err(|e| format!("无法复制损坏配置到 config.json.corrupt：{e}"))?;
    Ok(sidecar)
}

pub fn load() -> Settings {
    let path = config_path();
    match fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<Settings>(&text) {
            Ok(mut settings) => {
                settings.runtime.idle_unload = "immediate".into();
                settings.runtime.lazy_load = true;
                let mut should_save = migrate_settings(&mut settings);
                if paths::is_temp_voice_dir(&settings.paths.voice_dir) || settings.paths.voice_dir.is_empty() {
                    settings.paths.voice_dir = paths::resolve().voices_dir;
                }
                if settings.engine.active_version_dir.is_empty() {
                    if let Some(found) = crate::engine::prefer_existing_install(&settings.engine.install_root) {
                        settings.engine.active_version_dir = found;
                        should_save = true;
                    }
                }
                if should_save {
                    let _ = save(&settings);
                }
                settings.config_warning = None;
                settings
            }
            Err(_) => {
                let backup_note = match backup_corrupt_config(&path) {
                    Ok(backup) => format!("原文件已保留，备份为 {}", backup.display()),
                    Err(e) => format!("原文件仍在 {}，备份未完成：{}", path.display(), e),
                };
                let mut settings = match serde_json::from_str::<Value>(&text) {
                    Ok(value) => recover_from_value(&value),
                    Err(_) => Settings::default_from_paths(),
                };
                settings.config_warning = Some(format!(
                    "配置文件损坏，{backup_note}。已尽量恢复安装与路径。保存设置前不会覆盖原文件。"
                ));
                settings
            }
        },
        Err(_) => {
            let mut settings = Settings::default_from_paths();
            if let Some(found) = crate::engine::prefer_existing_install(&settings.engine.install_root) {
                settings.engine.active_version_dir = found;
                let _ = save(&settings);
            }
            settings
        }
    }
}

pub fn save(settings: &Settings) -> CmdResult<()> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            CommandError::operational("io", format!("无法创建配置目录：{e}"), "save_settings")
        })?;
    }
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(&to_disk_value(settings)).map_err(|e| {
        CommandError::fault("serialize", format!("配置序列化失败：{e}"), "save_settings")
    })?;
    fs::write(&tmp, json).map_err(|e| {
        CommandError::operational("io", format!("无法写入配置：{e}"), "save_settings")
    })?;
    fs::rename(&tmp, &path).map_err(|e| {
        CommandError::operational("io", format!("无法提交配置：{e}"), "save_settings")
    })?;
    Ok(())
}

pub fn idle_unload_ms(_value: &str) -> i32 {
    // The client explicitly unloads at the end of a complete task. An idle timer
    // can unload between load and inference or between speech segments.
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_unload_mapping() {
        assert_eq!(idle_unload_ms("5"), 0);
        assert_eq!(idle_unload_ms("keep"), 0);
        assert_eq!(idle_unload_ms("immediate"), 0);
        let mut legacy = Settings::default_from_paths();
        legacy.runtime.idle_unload = "keep".into();
        legacy.runtime.lazy_load = false;
        let value = to_disk_value(&legacy);
        assert_eq!(value["runtime"]["idleUnload"], "immediate");
        assert_eq!(value["runtime"]["lazyLoad"], true);
        assert_eq!(recover_from_value(&value).runtime.idle_unload, "immediate");
    }

    #[test]
    fn recover_keeps_engine_and_path_fields() {
        let value = serde_json::json!({
            "engine": {
                "installRoot": "C:/AudioDesk/engines",
                "activeVersionDir": "C:/AudioDesk/engines/v0.9.2-cuda13.3",
                "backend": "cuda"
            },
            "paths": {
                "modelsRoot": "C:/AudioDesk/models",
                "resultsDir": "C:/Music/AudioDesk",
                "voiceDir": "C:/AudioDesk/voices"
            },
            "silentStart": true,
            "window": { "x": 40, "y": 80, "width": 1200, "height": 800, "maximized": false }
        });
        let recovered = recover_from_value(&value);
        assert_eq!(recovered.engine.active_version_dir, "C:/AudioDesk/engines/v0.9.2-cuda13.3");
        assert_eq!(recovered.paths.models_root, "C:/AudioDesk/models");
        assert_eq!(recovered.paths.voice_dir, "C:/AudioDesk/voices");
        assert!(recovered.silent_start);
        assert_eq!(recovered.window.x, Some(40));
    }

    #[test]
    fn recover_skips_temp_voice_dir() {
        let value = serde_json::json!({
            "paths": { "voiceDir": "C:/Users/x/AppData/Local/Temp/audiocpp-ui-1/demo_voices" }
        });
        let recovered = recover_from_value(&value);
        assert!(!paths::is_temp_voice_dir(&recovered.paths.voice_dir));
    }

    #[test]
    fn save_omits_config_warning() {
        let mut settings = Settings::default_from_paths();
        settings.config_warning = Some("损坏".into());
        let json = serde_json::to_string(&to_disk_value(&settings)).unwrap();
        assert!(!json.contains("configWarning"));
        assert!(!json.contains("config_warning"));
        let ipc = serde_json::to_string(&settings).unwrap();
        assert!(ipc.contains("configWarning"));
    }

    #[test]
    fn old_settings_without_model_defaults_keep_paths_and_preferences() {
        let mut old = to_disk_value(&Settings::default_from_paths());
        old.as_object_mut().unwrap().remove("modelDefaults");
        old["paths"]["modelsRoot"] = serde_json::json!("E:/audio-v0.9.1/models");
        old["silentStart"] = serde_json::json!(true);
        let settings: Settings = serde_json::from_value(old).unwrap();
        assert!(settings.model_defaults.is_empty());
        assert_eq!(settings.paths.models_root, "E:/audio-v0.9.1/models");
        assert!(settings.silent_start);
    }

    #[test]
    fn old_settings_without_ai_section_get_defaults_and_round_trip() {
        let mut old = to_disk_value(&Settings::default_from_paths());
        old.as_object_mut().unwrap().remove("ai");
        let settings: Settings = serde_json::from_value(old).unwrap();
        assert_eq!(settings.ai, AiSettings::default());
        let mut customized = settings.clone();
        customized.ai.base_url = "https://api.example.com/v1".into();
        customized.ai.model = "gpt-test".into();
        customized.ai.max_output_tokens = 1024;
        let value = to_disk_value(&customized);
        assert_eq!(recover_from_value(&value).ai, customized.ai);
    }

    #[test]
    fn operation_defaults_survive_serialization_and_recovery() {
        let mut settings = Settings::default_from_paths();
        settings.model_defaults.insert("asr".into(), "qwen3_asr_1_7b_q8_0".into());
        settings.model_defaults.insert("clone".into(), "qwen3_tts_1_7b_base_q8_0".into());
        let value = to_disk_value(&settings);
        let read: Settings = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(read.model_defaults, settings.model_defaults);
        assert_eq!(recover_from_value(&value).model_defaults, settings.model_defaults);
        let legacy = serde_json::json!({ "model_defaults": value["modelDefaults"], "window": "damaged" });
        assert_eq!(recover_from_value(&legacy).model_defaults, settings.model_defaults);
    }

    #[test]
    fn recovery_keeps_valid_model_defaults_when_one_entry_is_damaged() {
        let value = serde_json::json!({ "modelDefaults": { "asr": "qwen3_asr_1_7b_q8_0", "clone": 123, "tts": null } });
        let recovered = recover_from_value(&value);
        assert_eq!(recovered.model_defaults.len(), 1);
        assert_eq!(recovered.model_defaults["asr"], "qwen3_asr_1_7b_q8_0");
    }

    #[test]
    fn backup_corrupt_keeps_original_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        fs::write(&path, "{not json").unwrap();
        let backup = backup_corrupt_config(&path).unwrap();
        assert!(backup.exists());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{not json");
        assert_eq!(fs::read_to_string(&backup).unwrap(), "{not json");
    }

    #[test]
    fn v1_default_port_8080_migrates_to_18080_while_custom_and_v2_ports_stay() {
        let mut v1_default = Settings::default_from_paths();
        v1_default.schema_version = 1;
        v1_default.runtime.port = 8080;
        assert!(migrate_settings(&mut v1_default));
        assert_eq!(v1_default.schema_version, CURRENT_SCHEMA_VERSION);
        assert_eq!(v1_default.runtime.port, 18080);

        let mut v1_custom = Settings::default_from_paths();
        v1_custom.schema_version = 1;
        v1_custom.runtime.port = 9090;
        assert!(migrate_settings(&mut v1_custom));
        assert_eq!(v1_custom.schema_version, CURRENT_SCHEMA_VERSION);
        assert_eq!(v1_custom.runtime.port, 9090);

        let mut v2_explicit = Settings::default_from_paths();
        v2_explicit.schema_version = 2;
        v2_explicit.runtime.port = 8080;
        assert!(!migrate_settings(&mut v2_explicit));
        assert_eq!(v2_explicit.runtime.port, 8080);
    }
}
