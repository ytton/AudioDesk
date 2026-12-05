//! 原生零 Python YuE2 LoRA/LoKr 联合训练器驱动（复用开源 MIT 后端 HOT-Step-CPP `music-train.exe`）。
//!
//! 完整流程：
//! 1. 数据集扫描与 sidecar（`<stem>.txt` + `<stem>.yue2.txt`）读写；
//! 2. 5 阶段原生管线：`latents` (`yue2-preprocess`) → `codes` (`yue2-tokenize`) → `scores` (`yue2-sheet`)
//!    → `prepare` (`yue2-prepare-aitk`) → `train` (`yue2-joint-train`)；
//! 3. 实时解析 JSON 步进日志（AR CE / AR KL / NAR MSE / step_ms）、发现双轨检查点、支持取消与断点续训；
//! 4. 训练完成的检查点一键收入 `<modelsRoot>\LoRAs\` 供 AudioDesk `audio.cpp` 会话直接挂载。

use crate::engine;
use crate::error::{CmdResult, CommandError};
use crate::files;
use crate::loras;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

pub const PACK_ID: &str = "yue2_lora_trainer_pack";
pub const PACK_DIR: &str = "YuE2-LoRA-Trainer";
pub const RUNS_SUBDIR: &str = "LoRA-Runs";
const TOOLS_ARCHIVE: &str = "hotstep-tools-xcr0-cuda-windows-x64.zip";
const RUNTIME_DIR: &str = "runtime-75923e70-xcr0";
const CHECKPOINT_FILE: &str = "yue2_3b_int8_convrot.safetensors";
const VAE_FILE: &str = "yue2-vae-standard-f32.gguf";
const TOK_FILE: &str = "yue2-tok-f16.gguf";
const SHEETSAGE_FILE: &str = "sheetsage2-f16.gguf";
const COMPANION_FILE: &str = "nar_lora_joint_v9.safetensors";
const VOCAB_FILE: &str = "vocab.json";
const MERGES_FILE: &str = "merges.txt";

pub const REQUIRED_PACK_FILES: &[&str] = &[
    TOOLS_ARCHIVE,
    CHECKPOINT_FILE,
    VAE_FILE,
    TOK_FILE,
    SHEETSAGE_FILE,
    COMPANION_FILE,
    VOCAB_FILE,
    MERGES_FILE,
];

/// 支持的音频后缀，按无损优先顺序用于同名去重（与 HOT-Step 保持一致）。
const AUDIO_EXTENSIONS: &[&str] = &["flac", "wav", "m4a", "aac", "ogg", "opus", "mp3"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoraTrainRecipe {
    /// `"fast"` (100 步) | `"balanced"` (200 步，推荐) | `"thorough"` (300 步) | `"custom"`
    #[serde(default = "default_preset")]
    pub preset: String,
    /// `"lokr"` | `"lora"`
    #[serde(default = "default_adapter")]
    pub adapter: String,
    #[serde(default = "default_steps")]
    pub steps: u32,
    #[serde(default = "default_save_every")]
    pub save_every: u32,
    #[serde(default = "default_grad_accum")]
    pub grad_accum: u32,
    #[serde(default = "default_rank")]
    pub rank: u32,
    #[serde(default = "default_alpha")]
    pub alpha: f64,
    #[serde(default = "default_lokr_dim")]
    pub lokr_dim: u32,
    #[serde(default = "default_lokr_factor")]
    pub lokr_factor: u32,
    #[serde(default = "default_lr")]
    pub learning_rate: f64,
    #[serde(default = "default_seed")]
    pub seed: u32,
}

fn default_preset() -> String {
    "balanced".into()
}
fn default_adapter() -> String {
    "lokr".into()
}
fn default_steps() -> u32 {
    200
}
fn default_save_every() -> u32 {
    20
}
fn default_grad_accum() -> u32 {
    4
}
fn default_rank() -> u32 {
    64
}
fn default_alpha() -> f64 {
    256.0
}
fn default_lokr_dim() -> u32 {
    128
}
fn default_lokr_factor() -> u32 {
    4
}
fn default_lr() -> f64 {
    1e-4
}
fn default_seed() -> u32 {
    42
}

impl Default for LoraTrainRecipe {
    fn default() -> Self {
        Self {
            preset: default_preset(),
            adapter: default_adapter(),
            steps: default_steps(),
            save_every: default_save_every(),
            grad_accum: default_grad_accum(),
            rank: default_rank(),
            alpha: default_alpha(),
            lokr_dim: default_lokr_dim(),
            lokr_factor: default_lokr_factor(),
            learning_rate: default_lr(),
            seed: default_seed(),
        }
    }
}

impl LoraTrainRecipe {
    /// 按预设规范化出实际执行的配方参数（与 HOT-Step base-matched 配方一致）。
    pub fn resolved(&self) -> Self {
        let mut r = self.clone();
        match r.preset.as_str() {
            "fast" => {
                r.steps = 100;
                r.grad_accum = 4;
                r.save_every = 10;
                r.adapter = "lokr".into();
                r.lokr_dim = 128;
                r.lokr_factor = 4;
                r.alpha = 256.0;
                r.learning_rate = 1e-4;
            }
            "balanced" => {
                r.steps = 200;
                r.grad_accum = 4;
                r.save_every = 20;
                r.adapter = "lokr".into();
                r.lokr_dim = 128;
                r.lokr_factor = 4;
                r.alpha = 256.0;
                r.learning_rate = 1e-4;
            }
            "thorough" => {
                r.steps = 300;
                r.grad_accum = 8;
                r.save_every = 30;
                r.adapter = "lokr".into();
                r.lokr_dim = 128;
                r.lokr_factor = 4;
                r.alpha = 256.0;
                r.learning_rate = 1e-4;
            }
            _ => {
                r.steps = r.steps.max(1);
                r.save_every = r.save_every.max(1);
                r.grad_accum = r.grad_accum.max(1);
                r.rank = r.rank.max(1);
                r.lokr_dim = r.lokr_dim.max(1);
                r.lokr_factor = r.lokr_factor.max(1);
                if !r.alpha.is_finite() || r.alpha <= 0.0 {
                    r.alpha = 64.0;
                }
                if !r.learning_rate.is_finite() || r.learning_rate <= 0.0 {
                    r.learning_rate = 1e-4;
                }
            }
        }
        r
    }

    pub fn warmup_steps(&self) -> u32 {
        ((f64::from(self.steps) * 0.03).round() as u32).max(1)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoraTrainRequest {
    pub name: String,
    pub dataset_dir: String,
    #[serde(default)]
    pub trigger: String,
    #[serde(default)]
    pub recipe: LoraTrainRecipe,
    #[serde(default)]
    pub resume_run_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetTrack {
    pub file_name: String,
    pub stem: String,
    pub audio_path: String,
    pub size_bytes: u64,
    pub duration_sec: Option<f64>,
    pub style: String,
    pub genre: String,
    pub bpm: String,
    pub key: String,
    pub signature: String,
    pub lyrics: String,
    pub instrumental: bool,
    pub has_sidecar: bool,
    pub has_lrc: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarPayload {
    pub style: String,
    #[serde(default)]
    pub genre: String,
    #[serde(default)]
    pub bpm: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub signature: String,
    #[serde(default)]
    pub lyrics: String,
    #[serde(default)]
    pub instrumental: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainingStepPoint {
    pub step: u32,
    pub ar_ce: f64,
    pub ar_kl: f64,
    pub nar_mse: f64,
    pub loss: f64,
    pub step_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainingCheckpointInfo {
    pub step: u32,
    pub ar_path: String,
    pub nar_path: String,
    pub resumable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRunMeta {
    pub id: String,
    pub name: String,
    pub trigger: String,
    pub dataset_dir: String,
    pub run_dir: String,
    pub created_at: String,
    pub recipe: LoraTrainRecipe,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRunSummary {
    pub id: String,
    pub name: String,
    pub trigger: String,
    pub dataset_dir: String,
    pub run_dir: String,
    pub created_at: String,
    pub recipe: LoraTrainRecipe,
    pub checkpoints: Vec<TrainingCheckpointInfo>,
    pub resumable_step: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoraTrainEnvStatus {
    pub pack_id: String,
    pub pack_dir: String,
    pub pack_ready: bool,
    pub missing_files: Vec<String>,
    pub trainer_exe_ready: bool,
    pub runs_dir: String,
    pub runs: Vec<SavedRunSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoraTrainSnapshot {
    /// `"idle"` | `"running"` | `"completed"` | `"failed"` | `"cancelled"`
    pub status: String,
    pub run_id: Option<String>,
    pub run_name: Option<String>,
    pub run_dir: Option<String>,
    pub trigger: String,
    pub stage: String,
    pub stage_index: u32,
    pub stage_total: u32,
    pub sub_stage: Option<String>,
    pub current_step: u32,
    pub total_steps: u32,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub error: Option<String>,
    pub steps: Vec<TrainingStepPoint>,
    pub checkpoints: Vec<TrainingCheckpointInfo>,
    pub logs: Vec<String>,
}

impl Default for LoraTrainSnapshot {
    fn default() -> Self {
        Self {
            status: "idle".into(),
            run_id: None,
            run_name: None,
            run_dir: None,
            trigger: String::new(),
            stage: String::new(),
            stage_index: 0,
            stage_total: 5,
            sub_stage: None,
            current_step: 0,
            total_steps: 0,
            started_at: None,
            finished_at: None,
            error: None,
            steps: Vec::new(),
            checkpoints: Vec::new(),
            logs: Vec::new(),
        }
    }
}

pub struct LoraTrainManager {
    state: Arc<Mutex<LoraTrainSnapshot>>,
    cancel_flag: Arc<AtomicBool>,
    active_pid: Arc<Mutex<Option<u32>>>,
}

impl LoraTrainManager {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(LoraTrainSnapshot::default())),
            cancel_flag: Arc::new(AtomicBool::new(false)),
            active_pid: Arc::new(Mutex::new(None)),
        }
    }

    pub fn snapshot(&self) -> LoraTrainSnapshot {
        self.state.lock().unwrap().clone()
    }

    pub fn is_running(&self) -> bool {
        self.state.lock().unwrap().status == "running"
    }

    pub fn cancel(&self) {
        self.cancel_flag.store(true, Ordering::SeqCst);
        if let Some(pid) = *self.active_pid.lock().unwrap() {
            kill_process_tree(pid);
        }
    }

    pub fn start(&self, app: AppHandle, models_root: String, req: LoraTrainRequest) -> CmdResult<LoraTrainSnapshot> {
        {
            let guard = self.state.lock().unwrap();
            if guard.status == "running" {
                return Err(CommandError::operational(
                    "busy",
                    "当前已有 LoRA 训练任务正在运行，请先等待完成或取消后再启动新任务。",
                    "lora_train_start",
                ));
            }
        }

        let pack_dir = PathBuf::from(&models_root).join(PACK_DIR);
        let missing = missing_pack_files(&pack_dir);
        if !missing.is_empty() {
            return Err(CommandError::operational(
                "model_missing",
                format!("YuE2 LoRA 训练套件尚未下载完整，缺少：{}", missing.join("、")),
                "lora_train_start",
            )
            .with_details(PACK_ID));
        }

        let dataset_path = PathBuf::from(&req.dataset_dir);
        if !dataset_path.is_dir() {
            return Err(CommandError::operational(
                "input",
                "找不到指定的歌曲数据集目录",
                "lora_train_start",
            ));
        }
        let tracks = scan_dataset(&req.dataset_dir)?;
        if tracks.is_empty() {
            return Err(CommandError::operational(
                "input",
                "数据集目录中没有可训练的音频文件（支持 WAV/FLAC/MP3/M4A/OGG）",
                "lora_train_start",
            ));
        }

        let recipe = req.recipe.resolved();
        let runs_root = PathBuf::from(&models_root).join(RUNS_SUBDIR);
        fs::create_dir_all(&runs_root).map_err(|e| {
            CommandError::operational("io", format!("无法创建训练记录目录：{e}"), "lora_train_start")
        })?;

        let (run_id, run_dir, resume_file) = if let Some(ref existing_dir) = req.resume_run_dir {
            let dir = PathBuf::from(existing_dir);
            let (_, resume_path) = find_resume_point(&dir).ok_or_else(|| {
                CommandError::operational(
                    "not_found",
                    "该训练记录没有找到完整的可续训检查点（optimizer.resume）",
                    "lora_train_start",
                )
            })?;
            let id = dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| format!("run-{}", Utc::now().format("%Y%m%d-%H%M%S")));
            (id, dir, Some(resume_path))
        } else {
            let ts = Utc::now().format("%Y%m%d-%H%M%S");
            let slug = sanitize_slug(&req.name, "yue2");
            let id = format!("{slug}-{ts}");
            let dir = runs_root.join(&id);
            fs::create_dir_all(&dir).map_err(|e| {
                CommandError::operational("io", format!("无法创建本次训练目录：{e}"), "lora_train_start")
            })?;
            let meta = SavedRunMeta {
                id: id.clone(),
                name: if req.name.trim().is_empty() {
                    id.clone()
                } else {
                    req.name.trim().to_string()
                },
                trigger: req.trigger.trim().to_string(),
                dataset_dir: req.dataset_dir.clone(),
                run_dir: dir.display().to_string(),
                created_at: Utc::now().to_rfc3339(),
                recipe: recipe.clone(),
            };
            let _ = fs::write(
                dir.join("run-meta.json"),
                serde_json::to_string_pretty(&meta).unwrap_or_else(|_| "{}".into()),
            );
            (id, dir, None)
        };

        let run_name = if req.name.trim().is_empty() {
            run_id.clone()
        } else {
            req.name.trim().to_string()
        };
        let total_stages = if resume_file.is_some() { 1 } else { 5 };
        let initial = LoraTrainSnapshot {
            status: "running".into(),
            run_id: Some(run_id),
            run_name: Some(run_name),
            run_dir: Some(run_dir.display().to_string()),
            trigger: req.trigger.trim().to_string(),
            stage: if resume_file.is_some() {
                "train".into()
            } else {
                "unpack".into()
            },
            stage_index: 0,
            stage_total: total_stages,
            sub_stage: Some("准备训练环境…".into()),
            current_step: 0,
            total_steps: recipe.steps,
            started_at: Some(Utc::now().to_rfc3339()),
            finished_at: None,
            error: None,
            steps: Vec::new(),
            checkpoints: list_checkpoints(&run_dir),
            logs: vec!["正在初始化 HOT-Step-CPP 原生 YuE2 联合训练任务…".into()],
        };
        *self.state.lock().unwrap() = initial.clone();
        self.cancel_flag.store(false, Ordering::SeqCst);
        emit_update(&app, &initial);

        let state_arc = Arc::clone(&self.state);
        let cancel_arc = Arc::clone(&self.cancel_flag);
        let pid_arc = Arc::clone(&self.active_pid);
        let trigger = req.trigger.trim().to_string();

        std::thread::spawn(move || {
            let outcome = run_pipeline(
                &app,
                &state_arc,
                &cancel_arc,
                &pid_arc,
                &pack_dir,
                &dataset_path,
                &run_dir,
                &trigger,
                &recipe,
                resume_file.as_deref(),
            );
            let mut guard = state_arc.lock().unwrap();
            guard.checkpoints = list_checkpoints(&run_dir);
            guard.finished_at = Some(Utc::now().to_rfc3339());
            match outcome {
                Ok(()) => {
                    guard.status = "completed".into();
                    guard.sub_stage = Some("训练完成，可选择检查点一键入库".into());
                }
                Err(err) if cancel_arc.load(Ordering::SeqCst) => {
                    guard.status = "cancelled".into();
                    guard.error = None;
                    guard.sub_stage = Some("训练已手动停止（已保存的检查点支持续训）".into());
                    push_log(&mut guard, format!("任务已取消：{err}"));
                }
                Err(err) => {
                    guard.status = "failed".into();
                    guard.error = Some(err.clone());
                    guard.sub_stage = Some("训练失败".into());
                    push_log(&mut guard, format!("错误：{err}"));
                }
            }
            let snap = guard.clone();
            drop(guard);
            emit_update(&app, &snap);
        });

        Ok(initial)
    }
}

fn emit_update(app: &AppHandle, snap: &LoraTrainSnapshot) {
    let _ = app.emit("lora-train-update", snap);
}

fn push_log(snap: &mut LoraTrainSnapshot, line: String) {
    if snap.logs.len() >= 220 {
        snap.logs.drain(0..40);
    }
    snap.logs.push(line);
}

fn sanitize_slug(raw: &str, fallback: &str) -> String {
    let s: String = raw
        .trim()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    let trimmed = s.trim_matches('-');
    if trimmed.is_empty() {
        fallback.into()
    } else {
        trimmed.chars().take(28).collect()
    }
}

pub fn missing_pack_files(pack_dir: &Path) -> Vec<String> {
    REQUIRED_PACK_FILES
        .iter()
        .filter(|name| {
            let p = pack_dir.join(name);
            fs::metadata(&p).map(|m| !m.is_file() || m.len() == 0).unwrap_or(true)
        })
        .map(|s| (*s).to_string())
        .collect()
}

pub fn find_trainer_exe(runtime_root: &Path) -> Option<PathBuf> {
    if !runtime_root.is_dir() {
        return None;
    }
    walkdir::WalkDir::new(runtime_root)
        .max_depth(4)
        .into_iter()
        .filter_map(Result::ok)
        .find(|entry| {
            entry.file_type().is_file()
                && entry
                    .file_name()
                    .to_str()
                    .is_some_and(|n| {
                        n.eq_ignore_ascii_case("music-train.exe")
                            || n.eq_ignore_ascii_case("ace-train.exe")
                    })
        })
        .map(|entry| entry.into_path())
}

fn ensure_trainer_exe(pack_dir: &Path) -> Result<PathBuf, String> {
    let runtime = pack_dir.join(RUNTIME_DIR);
    if let Some(exe) = find_trainer_exe(&runtime) {
        return Ok(exe);
    }
    let archive = pack_dir.join(TOOLS_ARCHIVE);
    if !archive.is_file() {
        return Err(format!("缺少训练工具压缩包：{TOOLS_ARCHIVE}"));
    }
    engine::extract_zip(&archive, &runtime).map_err(|e| e.message)?;
    find_trainer_exe(&runtime)
        .ok_or_else(|| "解压训练工具包后未找到 music-train.exe / ace-train.exe，请重新下载训练套件".into())
}

pub fn env_status(models_root: &str) -> LoraTrainEnvStatus {
    let pack_dir = PathBuf::from(models_root).join(PACK_DIR);
    let missing_files = missing_pack_files(&pack_dir);
    let trainer_exe_ready = find_trainer_exe(&pack_dir.join(RUNTIME_DIR)).is_some();
    let runs_dir = PathBuf::from(models_root).join(RUNS_SUBDIR);
    let runs = list_saved_runs(&runs_dir);
    LoraTrainEnvStatus {
        pack_id: PACK_ID.into(),
        pack_dir: pack_dir.display().to_string(),
        pack_ready: missing_files.is_empty(),
        missing_files,
        trainer_exe_ready,
        runs_dir: runs_dir.display().to_string(),
        runs,
    }
}

pub fn list_saved_runs(runs_dir: &Path) -> Vec<SavedRunSummary> {
    let Ok(entries) = fs::read_dir(runs_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let meta_path = dir.join("run-meta.json");
        let meta = fs::read_to_string(&meta_path)
            .ok()
            .and_then(|s| serde_json::from_str::<SavedRunMeta>(&s).ok())
            .unwrap_or_else(|| {
                let id = dir
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                SavedRunMeta {
                    name: id.clone(),
                    id,
                    trigger: String::new(),
                    dataset_dir: String::new(),
                    run_dir: dir.display().to_string(),
                    created_at: fs::metadata(&dir)
                        .and_then(|m| m.modified())
                        .ok()
                        .map(|t| DateTime::<Utc>::from(t).to_rfc3339())
                        .unwrap_or_default(),
                    recipe: LoraTrainRecipe::default(),
                }
            });
        let checkpoints = list_checkpoints(&dir);
        let resumable_step = find_resume_point(&dir).map(|(step, _)| step);
        out.push(SavedRunSummary {
            id: meta.id,
            name: meta.name,
            trigger: meta.trigger,
            dataset_dir: meta.dataset_dir,
            run_dir: dir.display().to_string(),
            created_at: meta.created_at,
            recipe: meta.recipe,
            checkpoints,
            resumable_step,
        });
    }
    out.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    out
}

pub fn delete_run(models_root: &str, run_dir: &str) -> CmdResult<()> {
    let runs_root = PathBuf::from(models_root).join(RUNS_SUBDIR);
    let canon_root = fs::canonicalize(&runs_root).map_err(|e| {
        CommandError::operational("io", format!("训练记录目录不可访问：{e}"), "lora_train_delete_run")
    })?;
    let canon_target = fs::canonicalize(run_dir).map_err(|e| {
        CommandError::operational("not_found", format!("训练记录不存在：{e}"), "lora_train_delete_run")
    })?;
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return Err(CommandError::operational(
            "forbidden",
            "仅允许删除 LoRA-Runs 目录内的训练记录",
            "lora_train_delete_run",
        ));
    }
    fs::remove_dir_all(&canon_target).map_err(|e| {
        CommandError::operational("io", format!("删除训练记录失败：{e}"), "lora_train_delete_run")
    })
}

/// 生成与 HOT-Step-CPP 完全一致的两个 sidecar 内容：`<stem>.txt` 与 `<stem>.yue2.txt`。
pub fn format_sidecars(payload: &SidecarPayload) -> (String, String) {
    let clean_style = payload.style.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut lines = vec![format!("caption: {clean_style}")];
    let clean_genre = payload.genre.trim();
    if !clean_genre.is_empty() {
        lines.push(format!("genre: {clean_genre}"));
    }
    let clean_bpm = payload.bpm.trim();
    if !clean_bpm.is_empty() {
        lines.push(format!("bpm: {clean_bpm}"));
    }
    let clean_key = payload.key.trim();
    if !clean_key.is_empty() {
        lines.push(format!("key: {clean_key}"));
    }
    let clean_sig = payload.signature.trim();
    if !clean_sig.is_empty() {
        lines.push(format!("signature: {clean_sig}"));
    }
    lines.push(format!("is_instrumental: {}", payload.instrumental));
    lines.push("lyrics:".into());
    if !payload.instrumental && !payload.lyrics.trim().is_empty() {
        lines.push(payload.lyrics.trim().to_string());
    }
    let txt = format!("{}\n", lines.join("\n"));
    let yue2 = format!("{clean_style}\n");
    (txt, yue2)
}

fn sidecar_path_with_suffix(audio_path: &Path, suffix: &str) -> PathBuf {
    let mut os = audio_path
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .to_path_buf();
    let stem = audio_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    os.push(format!("{stem}{suffix}"));
    os
}

fn parse_sidecars(audio_path: &Path) -> (SidecarPayload, bool) {
    let txt_path = sidecar_path_with_suffix(audio_path, ".txt");
    let yue2_path = sidecar_path_with_suffix(audio_path, ".yue2.txt");
    let cap_path = sidecar_path_with_suffix(audio_path, ".caption.txt");
    let lyr_path = sidecar_path_with_suffix(audio_path, ".lyrics.txt");

    let mut out = SidecarPayload::default();
    if let Ok(s) = fs::read_to_string(&yue2_path) {
        out.style = s.trim().to_string();
    }
    let mut has_sidecar =
        yue2_path.is_file() || txt_path.is_file() || cap_path.is_file() || lyr_path.is_file();

    if let Ok(raw) = fs::read_to_string(&txt_path) {
        has_sidecar = true;
        let mut saw_kv = false;
        let mut in_lyrics = false;
        let mut lyric_lines = Vec::new();
        for line in raw.lines() {
            if in_lyrics {
                lyric_lines.push(line);
                continue;
            }
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("caption:") {
                saw_kv = true;
                if out.style.is_empty() {
                    out.style = rest.trim().to_string();
                }
            } else if let Some(rest) = trimmed.strip_prefix("genre:") {
                saw_kv = true;
                out.genre = rest.trim().to_string();
            } else if let Some(rest) = trimmed.strip_prefix("bpm:") {
                saw_kv = true;
                out.bpm = rest.trim().to_string();
            } else if let Some(rest) = trimmed.strip_prefix("key:") {
                saw_kv = true;
                out.key = rest.trim().to_string();
            } else if let Some(rest) = trimmed.strip_prefix("signature:") {
                saw_kv = true;
                out.signature = rest.trim().to_string();
            } else if let Some(rest) = trimmed.strip_prefix("is_instrumental:") {
                saw_kv = true;
                out.instrumental = rest.trim().eq_ignore_ascii_case("true");
            } else if let Some(rest) = trimmed.strip_prefix("lyrics:") {
                saw_kv = true;
                in_lyrics = true;
                if !rest.trim().is_empty() {
                    lyric_lines.push(rest.trim());
                }
            }
        }
        if saw_kv {
            out.lyrics = lyric_lines.join("\n").trim().to_string();
        } else if !raw.trim().is_empty() {
            // 纯歌词 .txt 约定（与 HOT-Step 一致：保留为歌词，等待补风格）
            out.lyrics = raw.trim().to_string();
        }
    }

    if out.style.is_empty() {
        if let Ok(cap) = fs::read_to_string(&cap_path) {
            out.style = cap.trim().to_string();
        }
    }
    if out.lyrics.is_empty() {
        if let Ok(lyr) = fs::read_to_string(&lyr_path) {
            out.lyrics = lyr.trim().to_string();
        }
    }
    (out, has_sidecar)
}

pub fn scan_dataset(dir: &str) -> CmdResult<Vec<DatasetTrack>> {
    let root = PathBuf::from(dir);
    if !root.is_dir() {
        return Err(CommandError::operational("input", "数据集目录不存在", "lora_train_scan_dataset"));
    }
    let mut by_stem: std::collections::BTreeMap<String, (usize, PathBuf)> =
        std::collections::BTreeMap::new();
    let entries = fs::read_dir(&root).map_err(|e| {
        CommandError::operational("io", format!("无法读取数据集目录：{e}"), "lora_train_scan_dataset")
    })?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if file_name.to_ascii_lowercase().ends_with(".engine.wav") {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let Some(priority) = AUDIO_EXTENSIONS.iter().position(|e| *e == ext.as_str()) else {
            continue;
        };
        let stem_key = path
            .file_stem()
            .map(|s| s.to_string_lossy().to_lowercase())
            .unwrap_or_else(|| file_name.to_lowercase());
        match by_stem.get(&stem_key) {
            Some((existing_prio, _)) if *existing_prio <= priority => {}
            _ => {
                by_stem.insert(stem_key, (priority, path));
            }
        }
    }

    let mut tracks = Vec::new();
    for (_, (_, path)) in by_stem {
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let stem = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| file_name.clone());
        let size_bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let duration_sec = if ext == "wav" {
            files::wav_duration_sec(&path).map(f64::from)
        } else {
            None
        };
        let (sidecar, has_sidecar) = parse_sidecars(&path);
        let has_lrc = sidecar_path_with_suffix(&path, ".lrc").is_file();
        tracks.push(DatasetTrack {
            file_name,
            stem,
            audio_path: path.display().to_string(),
            size_bytes,
            duration_sec,
            style: sidecar.style,
            genre: sidecar.genre,
            bpm: sidecar.bpm,
            key: sidecar.key,
            signature: sidecar.signature,
            lyrics: sidecar.lyrics,
            instrumental: sidecar.instrumental,
            has_sidecar,
            has_lrc,
        });
    }
    tracks.sort_by(|a, b| a.file_name.to_lowercase().cmp(&b.file_name.to_lowercase()));
    Ok(tracks)
}

pub fn save_sidecar(audio_path: &str, payload: &SidecarPayload) -> CmdResult<()> {
    let path = PathBuf::from(audio_path);
    if !path.is_file() {
        return Err(CommandError::operational("not_found", "音频文件不存在", "lora_train_save_sidecar"));
    }
    let (txt, yue2) = format_sidecars(payload);
    fs::write(sidecar_path_with_suffix(&path, ".txt"), txt).map_err(|e| {
        CommandError::operational("io", format!("写入 .txt 标注失败：{e}"), "lora_train_save_sidecar")
    })?;
    fs::write(sidecar_path_with_suffix(&path, ".yue2.txt"), yue2).map_err(|e| {
        CommandError::operational("io", format!("写入 .yue2.txt 风格失败：{e}"), "lora_train_save_sidecar")
    })
}

/// 校验 HOT-Step `optimizer.resume` 44 字节魔数头，避免误判未写完的断点文件。
pub fn is_complete_resume_file(path: &Path) -> bool {
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut header = [0u8; 44];
    if file.read_exact(&mut header).is_err() || &header[..8] != b"Y2RSUME1" {
        return false;
    }
    let version = u32::from_le_bytes(header[8..12].try_into().unwrap());
    let payload = u64::from_le_bytes(header[12..20].try_into().unwrap());
    let metadata = u64::from_le_bytes(header[20..28].try_into().unwrap());
    (1..=3).contains(&version)
        && (1..=(16u64 << 30)).contains(&payload)
        && metadata <= (16 << 20)
        && header[20..28] == header[36..44]
        && file
            .metadata()
            .is_ok_and(|info| info.len() == 44 + metadata + payload)
}

fn checkpoint_dirs(run_dir: &Path) -> Vec<(u32, PathBuf)> {
    let Ok(outputs) = fs::read_dir(run_dir) else {
        return Vec::new();
    };
    outputs
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n == "output" || n.starts_with("output-"))
        })
        .filter_map(|e| fs::read_dir(e.path()).ok())
        .flat_map(|entries| entries.flatten())
        .filter_map(|e| {
            let step = e
                .file_name()
                .to_str()?
                .strip_prefix("checkpoint-step")?
                .parse::<u32>()
                .ok()?;
            Some((step, e.path()))
        })
        .collect()
}

fn find_native_export(dir: &Path, half: &str) -> Option<PathBuf> {
    let legacy = dir.join(format!("native-{half}.safetensors"));
    if legacy.is_file() {
        return Some(legacy);
    }
    let needle = format!("_joint_{half}_step");
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n.ends_with(".safetensors") && n.contains(&needle))
        })
        .map(|e| e.path())
        .max_by_key(|p| fs::metadata(p).and_then(|m| m.modified()).ok())
}

pub fn list_checkpoints(run_dir: &Path) -> Vec<TrainingCheckpointInfo> {
    let mut found: Vec<(TrainingCheckpointInfo, Option<std::time::SystemTime>)> = checkpoint_dirs(run_dir)
        .into_iter()
        .filter_map(|(step, dir)| {
            let ar = find_native_export(&dir, "ar")?;
            let nar = find_native_export(&dir, "nar")?;
            let mtime = fs::metadata(&ar).and_then(|m| m.modified()).ok();
            let resumable = is_complete_resume_file(&dir.join("optimizer.resume"));
            Some((
                TrainingCheckpointInfo {
                    step,
                    ar_path: ar.display().to_string(),
                    nar_path: nar.display().to_string(),
                    resumable,
                },
                mtime,
            ))
        })
        .collect();
    found.sort_by(|a, b| b.0.step.cmp(&a.0.step).then_with(|| b.1.cmp(&a.1)));
    let mut deduped: Vec<TrainingCheckpointInfo> = Vec::new();
    for (item, _) in found {
        if !deduped.iter().any(|existing| existing.step == item.step) {
            deduped.push(item);
        }
    }
    deduped
}

pub fn find_resume_point(run_dir: &Path) -> Option<(u32, PathBuf)> {
    let mut dirs = checkpoint_dirs(run_dir);
    dirs.sort_by(|a, b| {
        b.0.cmp(&a.0).then_with(|| {
            fs::metadata(b.1.join("optimizer.resume"))
                .and_then(|m| m.modified())
                .ok()
                .cmp(
                    &fs::metadata(a.1.join("optimizer.resume"))
                        .and_then(|m| m.modified())
                        .ok(),
                )
        })
    });
    dirs.into_iter().find_map(|(step, dir)| {
        let state = dir.join("optimizer.resume");
        is_complete_resume_file(&state).then_some((step, state))
    })
}

pub fn parse_training_step(line: &str) -> Option<TrainingStepPoint> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    if value.get("stage")?.as_str()? != "joint" {
        return None;
    }
    let num = |k: &str| value.get(k).and_then(serde_json::Value::as_f64).filter(|v| v.is_finite());
    let ar_ce = num("ar_ce")?;
    let ar_kl = num("ar_kl")?;
    let nar_mse = num("nar_mse")?;
    Some(TrainingStepPoint {
        step: value.get("step")?.as_u64()? as u32,
        ar_ce,
        ar_kl,
        nar_mse,
        loss: ar_ce + 0.2 * ar_kl + nar_mse,
        step_ms: num("step_ms"),
    })
}

pub fn parse_step_substage(line: &str) -> Option<(u32, String)> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    let stage = value.get("stage")?.as_str()?;
    if stage == "joint" {
        return None;
    }
    let step = value.get("step")?.as_u64()? as u32;
    Some((step, stage.to_string()))
}

#[derive(Debug, Clone)]
pub struct PipelineStage {
    pub id: &'static str,
    pub label: &'static str,
    pub args: Vec<OsString>,
}

pub fn build_train_args(
    pack_dir: &Path,
    run_dir: &Path,
    recipe: &LoraTrainRecipe,
    output_dir: &Path,
    resume_file: Option<&Path>,
) -> Vec<OsString> {
    let r = recipe.resolved();
    let arg = |s: &str| OsString::from(s);
    let num_arg = |v: &dyn ToString| OsString::from(v.to_string());
    let p_arg = |p: &Path| p.as_os_str().to_owned();

    let mut args = vec![
        arg("yue2-joint-train"),
        arg("--checkpoint"),
        p_arg(&pack_dir.join(CHECKPOINT_FILE)),
        arg("--companion"),
        p_arg(&pack_dir.join(COMPANION_FILE)),
        arg("--dataset"),
        p_arg(&run_dir.join("prepared").join("dataset.json")),
        arg("--output"),
        p_arg(output_dir),
        arg("--steps"),
        num_arg(&r.steps),
        arg("--save-every"),
        num_arg(&r.save_every.max(1)),
        arg("--seed"),
        num_arg(&r.seed),
        arg("--device"),
        arg("CUDA0"),
        arg("--rank"),
        num_arg(&r.rank),
        arg("--alpha"),
        num_arg(&r.alpha),
        arg("--adapter-type"),
        arg(&r.adapter),
    ];
    if r.adapter == "lokr" {
        args.extend([
            arg("--lokr-dim"),
            num_arg(&r.lokr_dim),
            arg("--lokr-factor"),
            num_arg(&r.lokr_factor),
        ]);
    }
    args.extend(
        [
            "--optimizer", "adamw-lm",
            "--weight-decay", "0.1",
            "--beta1", "0.9",
            "--beta2", "0.95",
            "--kl-weight", "0",
            "--caption-dropout", "0",
            "--abc-dropout", "0.5",
            "--planner-lr-scale", "1",
            "--lr-schedule", "cosine-floor",
            "--lr-floor", "0.1",
            "--ar-loss-weight", "0.25",
            "--ar-targets", "base",
            "--nar-crop-frames", "1500",
            "--text-dropout", "0.1",
            "--lyric-dropout", "0.1",
            "--both-dropout", "0.1",
            "--cursor-weight", "0",
        ]
        .map(arg),
    );
    args.extend([
        arg("--lr"),
        num_arg(&r.learning_rate),
        arg("--warmup"),
        num_arg(&r.warmup_steps()),
        arg("--grad-accum"),
        num_arg(&r.grad_accum.max(1)),
    ]);
    if let Some(resume) = resume_file {
        args.extend([arg("--resume"), p_arg(resume)]);
    }
    args
}

pub fn build_pipeline_stages(
    pack_dir: &Path,
    dataset_dir: &Path,
    run_dir: &Path,
    trigger: &str,
    recipe: &LoraTrainRecipe,
    resume_file: Option<&Path>,
) -> Vec<PipelineStage> {
    if let Some(resume) = resume_file {
        let cont_out = run_dir.join(format!("output-cont-{}", Utc::now().format("%Y%m%d-%H%M%S")));
        return vec![PipelineStage {
            id: "train",
            label: "联合续训 AR + NAR LoRA",
            args: build_train_args(pack_dir, run_dir, recipe, &cont_out, Some(resume)),
        }];
    }

    let arg = |s: &str| OsString::from(s);
    let p_arg = |p: &Path| p.as_os_str().to_owned();
    let model_arg = |name: &str, file: &str| OsString::from(format!("{name}={}", pack_dir.join(file).display()));
    let cache_dir = run_dir.join("cache");
    let manifest = cache_dir.join("yue2_preprocess.json");
    let prepared_dir = run_dir.join("prepared");
    let output_dir = run_dir.join("output");

    let mut prepare_args = vec![
        arg("yue2-prepare-aitk"),
        arg("--legacy-manifest"),
        p_arg(&manifest),
        arg("--checkpoint"),
        p_arg(&pack_dir.join(CHECKPOINT_FILE)),
        arg("--tokenizer"),
        p_arg(pack_dir),
        arg("--output"),
        p_arg(&prepared_dir),
        arg("--model"),
        model_arg("vae", VAE_FILE),
        arg("--model"),
        model_arg("semantic", TOK_FILE),
        arg("--model"),
        model_arg("sheetsage", SHEETSAGE_FILE),
        arg("--lyric-timing"),
        arg("0"),
    ];
    if !trigger.trim().is_empty() {
        prepare_args.extend([arg("--trigger"), arg(trigger.trim())]);
    }

    vec![
        PipelineStage {
            id: "latents",
            label: "编码 VAE 音频潜变量",
            args: vec![
                arg("yue2-preprocess"),
                arg("--audio"),
                p_arg(dataset_dir),
                arg("--out"),
                p_arg(&cache_dir),
                arg("--models"),
                p_arg(pack_dir),
                arg("--vae"),
                arg("standard"),
                arg("--caption-mode"),
                arg("yue2"),
                arg("--loudness-lufs"),
                arg("0"),
            ],
        },
        PipelineStage {
            id: "codes",
            label: "提取语义音频编码",
            args: vec![
                arg("yue2-tokenize"),
                arg("--manifest"),
                p_arg(&manifest),
                arg("--models"),
                p_arg(pack_dir),
            ],
        },
        PipelineStage {
            id: "scores",
            label: "提取 SheetSage2 旋律谱",
            args: vec![
                arg("yue2-sheet"),
                arg("--manifest"),
                p_arg(&manifest),
                arg("--models"),
                p_arg(pack_dir),
            ],
        },
        PipelineStage {
            id: "prepare",
            label: "组装联合训练集",
            args: prepare_args,
        },
        PipelineStage {
            id: "train",
            label: "联合训练 AR + NAR LoRA",
            args: build_train_args(pack_dir, run_dir, recipe, &output_dir, None),
        },
    ]
}

#[allow(clippy::too_many_arguments)]
fn run_pipeline(
    app: &AppHandle,
    state: &Arc<Mutex<LoraTrainSnapshot>>,
    cancel: &Arc<AtomicBool>,
    active_pid: &Arc<Mutex<Option<u32>>>,
    pack_dir: &Path,
    dataset_dir: &Path,
    run_dir: &Path,
    trigger: &str,
    recipe: &LoraTrainRecipe,
    resume_file: Option<&Path>,
) -> Result<(), String> {
    let exe = ensure_trainer_exe(pack_dir)?;
    let stages = build_pipeline_stages(pack_dir, dataset_dir, run_dir, trigger, recipe, resume_file);
    let total = stages.len() as u32;

    for (idx, stage) in stages.into_iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            return Err("用户已取消训练".into());
        }
        {
            let mut guard = state.lock().unwrap();
            guard.stage = stage.id.into();
            guard.stage_index = idx as u32 + 1;
            guard.stage_total = total;
            guard.sub_stage = Some(stage.label.into());
            push_log(&mut guard, format!("── 阶段 {}/{}: {} ({}) ──", idx + 1, total, stage.label, stage.id));
            emit_update(app, &guard);
        }

        let mut cmd = Command::new(&exe);
        cmd.args(&stage.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(parent) = exe.parent() {
            cmd.current_dir(parent);
        }
        hide_console(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动训练进程 ({})：{e}", stage.id))?;
        *active_pid.lock().unwrap() = Some(child.id());

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let err_tail = Arc::new(Mutex::new(Vec::<String>::new()));

        let spawn_reader = |reader: Box<dyn Read + Send>, is_stderr: bool| {
            let app_c = app.clone();
            let state_c = Arc::clone(state);
            let run_dir_c = run_dir.to_path_buf();
            let err_c = Arc::clone(&err_tail);
            std::thread::spawn(move || {
                let buf = BufReader::new(reader);
                for line in buf.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Some(point) = parse_training_step(trimmed) {
                        let mut guard = state_c.lock().unwrap();
                        guard.current_step = point.step;
                        guard.steps.push(point.clone());
                        guard.checkpoints = list_checkpoints(&run_dir_c);
                        let total_steps = guard.total_steps;
                        push_log(
                            &mut guard,
                            format!(
                                "Step {}/{} · Loss {:.4} (AR CE {:.4} · KL {:.3} · NAR MSE {:.4})",
                                point.step, total_steps, point.loss, point.ar_ce, point.ar_kl, point.nar_mse
                            ),
                        );
                        emit_update(&app_c, &guard);
                        continue;
                    }
                    if let Some((step, sub)) = parse_step_substage(trimmed) {
                        let mut guard = state_c.lock().unwrap();
                        guard.current_step = step;
                        guard.sub_stage = Some(format!("Step {step} · {sub}"));
                        emit_update(&app_c, &guard);
                        continue;
                    }
                    if is_stderr {
                        let mut et = err_c.lock().unwrap();
                        if et.len() >= 12 {
                            et.remove(0);
                        }
                        et.push(trimmed.to_string());
                    }
                    let mut guard = state_c.lock().unwrap();
                    push_log(&mut guard, trimmed.to_string());
                    emit_update(&app_c, &guard);
                }
            })
        };

        let h_out = stdout.map(|s| spawn_reader(Box::new(s), false));
        let h_err = stderr.map(|s| spawn_reader(Box::new(s), true));

        let status = child
            .wait()
            .map_err(|e| format!("等待训练阶段 {} 结束失败：{e}", stage.id))?;
        *active_pid.lock().unwrap() = None;
        if let Some(h) = h_out {
            let _ = h.join();
        }
        if let Some(h) = h_err {
            let _ = h.join();
        }

        if cancel.load(Ordering::SeqCst) {
            return Err("用户已取消训练".into());
        }
        if !status.success() {
            let tail = err_tail.lock().unwrap().join(" | ");
            return Err(format!(
                "阶段「{}」执行失败（{}）{}",
                stage.label,
                status,
                if tail.is_empty() {
                    String::new()
                } else {
                    format!("：{tail}")
                }
            ));
        }
    }
    Ok(())
}

pub fn adopt_checkpoint(
    models_root: &str,
    run_dir: &str,
    step: u32,
    display_name: &str,
    trigger: &str,
) -> CmdResult<loras::LoraPair> {
    let checkpoints = list_checkpoints(Path::new(run_dir));
    let hit = checkpoints
        .into_iter()
        .find(|c| c.step == step)
        .ok_or_else(|| {
            CommandError::operational(
                "not_found",
                format!("找不到第 {step} 步的完整 AR/NAR 检查点"),
                "lora_train_adopt_checkpoint",
            )
        })?;
    let name = if display_name.trim().is_empty() {
        format!("YuE2 LoRA step{step}")
    } else {
        display_name.trim().to_string()
    };
    loras::import_lora_pair(
        models_root,
        Path::new(&hit.ar_path),
        Path::new(&hit.nar_path),
        &name,
        trigger,
    )
}

#[cfg(target_os = "windows")]
fn hide_console(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(target_os = "windows"))]
fn hide_console(_cmd: &mut Command) {}

#[cfg(target_os = "windows")]
fn kill_process_tree(pid: u32) {
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_console(&mut cmd);
    let _ = cmd.status();
}

#[cfg(not(target_os = "windows"))]
fn kill_process_tree(_pid: u32) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_and_parses_hotstep_sidecars_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let wav = dir.path().join("feat. jo.demo.wav");
        fs::write(&wav, b"RIFF0000WAVE").unwrap();
        fs::write(dir.path().join("feat. jo.demo.lrc"), b"[00:01.00]hello").unwrap();
        save_sidecar(
            wav.to_str().unwrap(),
            &SidecarPayload {
                style: "Mandarin,  indie pop,\nfemale vocal, 96 BPM".into(),
                genre: "indie pop".into(),
                bpm: "96".into(),
                key: "C major".into(),
                signature: "4/4".into(),
                lyrics: "[Verse]\n霓虹闪过街角\n[Chorus]\n一起奔跑".into(),
                instrumental: false,
            },
        )
        .unwrap();
        let tracks = scan_dataset(dir.path().to_str().unwrap()).unwrap();
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].style, "Mandarin, indie pop, female vocal, 96 BPM");
        assert_eq!(tracks[0].genre, "indie pop");
        assert_eq!(tracks[0].bpm, "96");
        assert_eq!(tracks[0].key, "C major");
        assert_eq!(tracks[0].signature, "4/4");
        assert!(tracks[0].lyrics.contains("[Verse]"));
        assert!(!tracks[0].instrumental);
        assert!(tracks[0].has_sidecar);
        assert!(tracks[0].has_lrc);
    }

    #[test]
    fn prefers_lossless_and_reads_plain_lyrics_txt() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("song.mp3"), b"mp3").unwrap();
        fs::write(dir.path().join("song.flac"), b"flac").unwrap();
        fs::write(dir.path().join("song.txt"), "[Verse]\n纯歌词文件\n").unwrap();
        let tracks = scan_dataset(dir.path().to_str().unwrap()).unwrap();
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].file_name, "song.flac");
        assert_eq!(tracks[0].style, "");
        assert_eq!(tracks[0].lyrics, "[Verse]\n纯歌词文件");
        assert!(tracks[0].has_sidecar);
    }

    #[test]
    fn builds_five_stage_base_matched_pipeline_and_continuation() {
        let pack = Path::new("C:\\models\\YuE2-LoRA-Trainer");
        let ds = Path::new("C:\\songs\\album");
        let run = Path::new("C:\\models\\LoRA-Runs\\run1");
        let stages = build_pipeline_stages(pack, ds, run, "sks_band", &LoraTrainRecipe::default(), None);
        assert_eq!(
            stages.iter().map(|s| s.id).collect::<Vec<_>>(),
            ["latents", "codes", "scores", "prepare", "train"]
        );
        let prep_args: Vec<String> = stages[3]
            .args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(prep_args.windows(2).any(|w| w == ["--trigger", "sks_band"]));
        assert!(prep_args.windows(2).any(|w| w == ["--lyric-timing", "0"]));

        let train_args: Vec<String> = stages[4]
            .args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(train_args[0], "yue2-joint-train");
        assert!(train_args.windows(2).any(|w| w == ["--steps", "200"]));
        assert!(train_args.windows(2).any(|w| w == ["--grad-accum", "4"]));
        assert!(train_args.windows(2).any(|w| w == ["--lokr-dim", "128"]));

        let cont = build_pipeline_stages(
            pack,
            ds,
            run,
            "sks_band",
            &LoraTrainRecipe {
                preset: "custom".into(),
                steps: 350,
                ..LoraTrainRecipe::default()
            },
            Some(Path::new("C:\\models\\LoRA-Runs\\run1\\output\\checkpoint-step200\\optimizer.resume")),
        );
        assert_eq!(cont.len(), 1);
        assert_eq!(cont[0].id, "train");
        let cont_args: Vec<String> = cont[0]
            .args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(cont_args.iter().any(|a| a == "--resume"));
    }

    #[test]
    fn parses_json_step_and_discovers_both_checkpoint_naming_conventions() {
        let step = parse_training_step(
            r#"{"stage":"joint","step":20,"ar_ce":1.8,"ar_kl":0.5,"nar_mse":0.25,"step_ms":1400}"#,
        )
        .unwrap();
        assert_eq!(step.step, 20);
        assert!((step.loss - 2.15).abs() < 1e-9);
        assert_eq!(
            parse_step_substage(r#"{"stage":"NAR forward","step":21}"#),
            Some((21, "NAR forward".into()))
        );

        let run = tempfile::tempdir().unwrap();
        let ck1 = run.path().join("output").join("checkpoint-step20");
        let ck2 = run.path().join("output").join("checkpoint-step40");
        fs::create_dir_all(&ck1).unwrap();
        fs::create_dir_all(&ck2).unwrap();
        fs::write(ck1.join("native-ar.safetensors"), b"a").unwrap();
        fs::write(ck1.join("native-nar.safetensors"), b"n").unwrap();
        fs::write(ck2.join("sks_yue2_joint_ar_step40.safetensors"), b"a2").unwrap();
        fs::write(ck2.join("sks_yue2_joint_nar_step40.safetensors"), b"n2").unwrap();

        let list = list_checkpoints(run.path());
        assert_eq!(list.iter().map(|c| c.step).collect::<Vec<_>>(), [40, 20]);
    }
}
