use crate::error::{CmdResult, CommandError};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub const LORAS_SUBDIR: &str = "LoRAs";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoraMetaFile {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub trigger: String,
    #[serde(default = "default_family")]
    pub family: String,
}

fn default_family() -> String {
    "yue2".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoraEntry {
    pub id: String,
    pub name: String,
    pub file_name: String,
    pub path: String,
    /// `"ar"` | `"nar"` | `"generic"`
    pub role: String,
    pub family: String,
    pub size_bytes: u64,
    pub updated_at: String,
    pub pair_group: Option<String>,
    pub trigger: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoraPair {
    pub group: String,
    pub name: String,
    pub trigger: String,
    pub ar_path: String,
    pub nar_path: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoraInventory {
    pub dir: String,
    pub items: Vec<LoraEntry>,
    pub pairs: Vec<LoraPair>,
}

pub fn loras_dir(models_root: &str) -> PathBuf {
    PathBuf::from(models_root).join(LORAS_SUBDIR)
}

pub fn detect_lora_role(file_name: &str) -> &'static str {
    let lower = file_name.to_ascii_lowercase();
    let stem = lower
        .strip_suffix(".safetensors")
        .or_else(|| lower.strip_suffix(".pt"))
        .or_else(|| lower.strip_suffix(".ckpt"))
        .or_else(|| lower.strip_suffix(".bin"))
        .unwrap_or(&lower);
    // 先检查 nar，避免 "nar" 里的 "ar" 被误判为 ar
    if stem == "nar"
        || stem.starts_with("nar_")
        || stem.starts_with("nar-")
        || stem.ends_with("_nar")
        || stem.ends_with("-nar")
        || stem.contains("_nar_")
        || stem.contains("-nar-")
        || stem.contains("native-nar")
        || stem.contains("_joint_nar")
    {
        return "nar";
    }
    if stem == "ar"
        || stem.starts_with("ar_")
        || stem.starts_with("ar-")
        || stem.ends_with("_ar")
        || stem.ends_with("-ar")
        || stem.contains("_ar_")
        || stem.contains("-ar-")
        || stem.contains("native-ar")
        || stem.contains("_joint_ar")
    {
        return "ar";
    }
    "generic"
}

fn is_lora_file(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "safetensors" | "pt" | "pth" | "ckpt" | "bin"
                )
            })
}

fn format_mtime(path: &Path) -> String {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .map(|st| DateTime::<Utc>::from(st).to_rfc3339())
        .unwrap_or_default()
}

fn sanitize_segment(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(|c| c == '.' || c == ' ');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn read_folder_meta(dir: &Path) -> Option<LoraMetaFile> {
    let text = fs::read_to_string(dir.join("lora.json")).ok()?;
    serde_json::from_str::<LoraMetaFile>(&text).ok()
}

pub fn list_loras(models_root: &str) -> CmdResult<LoraInventory> {
    let root = loras_dir(models_root);
    let _ = fs::create_dir_all(&root);
    let mut items = Vec::new();
    let mut pair_ar: BTreeMap<String, (String, String, String, String)> = BTreeMap::new();
    let mut pair_nar: BTreeMap<String, (String, String, String, String)> = BTreeMap::new();

    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if is_lora_file(&path) {
                upgrade_in_place(&path);
                let file_name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let stem = path
                    .file_stem()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| file_name.clone());
                let size_bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                let role = detect_lora_role(&file_name).to_string();
                items.push(LoraEntry {
                    id: file_name.clone(),
                    name: stem,
                    file_name,
                    path: path.display().to_string(),
                    role,
                    family: "yue2".into(),
                    size_bytes,
                    updated_at: format_mtime(&path),
                    pair_group: None,
                    trigger: None,
                });
            } else if path.is_dir() {
                let folder_name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let meta = read_folder_meta(&path);
                let display_group = meta
                    .as_ref()
                    .map(|m| m.name.trim())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&folder_name)
                    .to_string();
                let trigger = meta
                    .as_ref()
                    .map(|m| m.trigger.trim().to_string())
                    .filter(|s| !s.is_empty());
                let family = meta
                    .as_ref()
                    .map(|m| m.family.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "yue2".into());

                if let Ok(sub_entries) = fs::read_dir(&path) {
                    for sub in sub_entries.flatten() {
                        let sub_path = sub.path();
                        if !is_lora_file(&sub_path) {
                            continue;
                        }
                        upgrade_in_place(&sub_path);
                        let file_name = sub_path
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default();
                        let size_bytes = fs::metadata(&sub_path).map(|m| m.len()).unwrap_or(0);
                        let role = detect_lora_role(&file_name).to_string();
                        let updated_at = format_mtime(&sub_path);
                        let path_str = sub_path.display().to_string();
                        if role == "ar" {
                            pair_ar.insert(
                                folder_name.clone(),
                                (
                                    display_group.clone(),
                                    trigger.clone().unwrap_or_default(),
                                    path_str.clone(),
                                    updated_at.clone(),
                                ),
                            );
                        } else if role == "nar" {
                            pair_nar.insert(
                                folder_name.clone(),
                                (
                                    display_group.clone(),
                                    trigger.clone().unwrap_or_default(),
                                    path_str.clone(),
                                    updated_at.clone(),
                                ),
                            );
                        }
                        items.push(LoraEntry {
                            id: format!("{folder_name}/{file_name}"),
                            name: format!(
                                "{display_group} ({})",
                                if role == "ar" {
                                    "AR"
                                } else if role == "nar" {
                                    "NAR"
                                } else {
                                    file_name.as_str()
                                }
                            ),
                            file_name,
                            path: path_str,
                            role,
                            family: family.clone(),
                            size_bytes,
                            updated_at,
                            pair_group: Some(folder_name.clone()),
                            trigger: trigger.clone(),
                        });
                    }
                }
            }
        }
    }

    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.name.cmp(&b.name)));

    let mut pairs = Vec::new();
    for (group, (name, trigger, ar_path, ar_time)) in pair_ar {
        if let Some((_, _, nar_path, nar_time)) = pair_nar.get(&group) {
            let updated_at = if ar_time >= *nar_time {
                ar_time
            } else {
                nar_time.clone()
            };
            pairs.push(LoraPair {
                group,
                name,
                trigger,
                ar_path,
                nar_path: nar_path.clone(),
                updated_at,
            });
        }
    }
    pairs.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.name.cmp(&b.name)));

    Ok(LoraInventory {
        dir: root.display().to_string(),
        items,
        pairs,
    })
}

/// 训练器导出的张量名 → audio.cpp 认识的名字；不是训练器命名则返回 None。
/// 例：`yue2.blk.3.nar_attn_q.lokr_w1` → `model.layers.3.nar_self_attn.q_proj.lokr_w1`
fn engine_tensor_name(name: &str) -> Option<String> {
    let (layer, rest) = name.strip_prefix("yue2.blk.")?.split_once('.')?;
    let (module, factor) = rest.split_once('.')?;
    let (nar, module) = match module.strip_prefix("nar_") {
        Some(m) => ("nar_", m),
        None => ("", module),
    };
    let target = match module {
        "attn_q" => "self_attn.q_proj",
        "attn_k" => "self_attn.k_proj",
        "attn_v" => "self_attn.v_proj",
        "attn_output" => "self_attn.o_proj",
        "ffn_gate" => "mlp.gate_proj",
        "ffn_up" => "mlp.up_proj",
        "ffn_down" => "mlp.down_proj",
        _ => return None,
    };
    Some(format!("model.layers.{layer}.{nar}{target}.{factor}"))
}

/// 读取 safetensors 头，返回头 JSON 与数据区起点；不是 safetensors 则为 None
fn read_safetensors_header(file: &mut fs::File) -> Option<(serde_json::Map<String, Value>, u64)> {
    let total = file.metadata().ok()?.len();
    let mut len = [0u8; 8];
    file.read_exact(&mut len).ok()?;
    let len = u64::from_le_bytes(len);
    if len > 64 * 1024 * 1024 || len + 8 > total {
        return None;
    }
    let mut raw = vec![0u8; len as usize];
    file.read_exact(&mut raw).ok()?;
    match serde_json::from_slice(&raw).ok()? {
        Value::Object(map) => Some((map, len + 8)),
        _ => None,
    }
}

/// 把训练器权重改写成 audio.cpp 能加载的布局，返回是否做了转换。
/// 训练器把 alpha 只写在文件元数据里，引擎却只读 `<模块>.alpha` 张量，缺了会按 1 倍而非 alpha/rank 合并，
/// 所以除了改名还要补上 alpha。
fn convert_trainer_weights(src: &Path, dest: &Path) -> std::io::Result<bool> {
    let mut input = fs::File::open(src)?;
    let Some((mut header, data_start)) = read_safetensors_header(&mut input) else {
        return Ok(false);
    };
    if !header.keys().any(|k| engine_tensor_name(k).is_some()) {
        return Ok(false);
    }
    let meta = header.remove("__metadata__");
    let alpha = meta
        .as_ref()
        .and_then(|m| m.get("alpha"))
        .and_then(Value::as_str)
        .and_then(|v| v.trim().parse::<f32>().ok())
        .filter(|v| v.is_finite() && *v > 0.0);
    let mut out = serde_json::Map::new();
    if let Some(meta) = meta {
        out.insert("__metadata__".into(), meta);
    }
    let mut end = input.metadata()?.len() - data_start;
    let mut modules = std::collections::BTreeSet::new();
    for (name, info) in header {
        let name = engine_tensor_name(&name).unwrap_or(name);
        // 完整的 lokr_w2 不按 rank 缩放，引擎同样如此，补 alpha 也不会改变结果
        if let Some(i) = name.find(".lokr_").or_else(|| name.find(".lora_")) {
            modules.insert(name[..i].to_string());
        }
        out.insert(name, info);
    }
    let mut tail = Vec::new();
    if let Some(alpha) = alpha {
        for module in modules {
            let key = format!("{module}.alpha");
            if !out.contains_key(&key) {
                out.insert(key, serde_json::json!({ "dtype": "F32", "shape": [1], "data_offsets": [end, end + 4] }));
                tail.extend_from_slice(&alpha.to_le_bytes());
                end += 4;
            }
        }
    }
    let mut raw = serde_json::to_vec(&out)?;
    raw.resize(raw.len().next_multiple_of(8), b' ');
    // 先写临时文件再改名，中途失败不会留下半个权重，也允许 src 与 dest 相同
    let partial = dest.with_extension("safetensors.partial");
    let written = (|| {
        let mut output = std::io::BufWriter::new(fs::File::create(&partial)?);
        output.write_all(&(raw.len() as u64).to_le_bytes())?;
        output.write_all(&raw)?;
        std::io::copy(&mut input, &mut output)?;
        output.write_all(&tail)?;
        output.flush()
    })();
    drop(input);
    if let Err(e) = written.and_then(|_| fs::rename(&partial, dest)) {
        let _ = fs::remove_file(&partial);
        return Err(e);
    }
    Ok(true)
}

/// 旧版入库时原样复制了训练器权重，引擎加载不了；扫描到就地转换一次。失败不影响列表展示。
fn upgrade_in_place(path: &Path) {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _ = convert_trainer_weights(path, path);
}

fn copy_lora(src: &Path, dest: &Path) -> std::io::Result<()> {
    if !convert_trainer_weights(src, dest)? {
        fs::copy(src, dest)?;
    }
    Ok(())
}

pub fn import_lora(
    models_root: &str,
    source: &str,
    name: Option<&str>,
    role: Option<&str>,
) -> CmdResult<LoraEntry> {
    let src = PathBuf::from(source);
    if !is_lora_file(&src) {
        return Err(CommandError::operational(
            "input",
            "请选择有效的 .safetensors / .pt / .ckpt LoRA 权重文件",
            "import_lora",
        ));
    }
    let root = loras_dir(models_root);
    fs::create_dir_all(&root).map_err(|e| {
        CommandError::operational("io", format!("无法创建 LoRA 目录：{e}"), "import_lora")
    })?;
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("safetensors");
    let raw_stem = name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            src.file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "lora".into())
        });
    let mut safe_stem = sanitize_segment(&raw_stem, "lora");
    if let Some(r) = role.map(|v| v.trim().to_ascii_lowercase()) {
        if (r == "ar" || r == "nar") && detect_lora_role(&format!("{safe_stem}.{ext}")) != r {
            safe_stem = format!("{safe_stem}_{r}");
        }
    }
    let mut dest = root.join(format!("{safe_stem}.{ext}"));
    if dest.exists() {
        let mut idx = 2u32;
        while dest.exists() {
            dest = root.join(format!("{safe_stem}_{idx}.{ext}"));
            idx += 1;
        }
    }
    copy_lora(&src, &dest).map_err(|e| {
        CommandError::operational("io", format!("复制 LoRA 文件失败：{e}"), "import_lora")
    })?;
    let file_name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let size_bytes = fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    Ok(LoraEntry {
        id: file_name.clone(),
        name: dest
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| file_name.clone()),
        role: detect_lora_role(&file_name).to_string(),
        file_name,
        path: dest.display().to_string(),
        family: "yue2".into(),
        size_bytes,
        updated_at: format_mtime(&dest),
        pair_group: None,
        trigger: None,
    })
}

pub fn import_lora_pair(
    models_root: &str,
    ar_source: &Path,
    nar_source: &Path,
    display_name: &str,
    trigger: &str,
) -> CmdResult<LoraPair> {
    if !ar_source.is_file() || !nar_source.is_file() {
        return Err(CommandError::operational(
            "input",
            "AR 或 NAR 检查点权重文件不存在，无法导入 LoRA 库",
            "import_lora_pair",
        ));
    }
    let root = loras_dir(models_root);
    fs::create_dir_all(&root).map_err(|e| {
        CommandError::operational("io", format!("无法创建 LoRA 目录：{e}"), "import_lora_pair")
    })?;
    let base_folder = sanitize_segment(display_name, "yue2_lora");
    let mut folder = base_folder.clone();
    let mut dest_dir = root.join(&folder);
    let mut idx = 2u32;
    while dest_dir.exists() {
        folder = format!("{base_folder}_{idx}");
        dest_dir = root.join(&folder);
        idx += 1;
    }
    fs::create_dir_all(&dest_dir).map_err(|e| {
        CommandError::operational("io", format!("无法创建 LoRA 组合目录：{e}"), "import_lora_pair")
    })?;

    let ar_dest = dest_dir.join(format!("{base_folder}_ar.safetensors"));
    let nar_dest = dest_dir.join(format!("{base_folder}_nar.safetensors"));
    copy_lora(ar_source, &ar_dest).map_err(|e| {
        CommandError::operational("io", format!("复制 AR LoRA 失败：{e}"), "import_lora_pair")
    })?;
    copy_lora(nar_source, &nar_dest).map_err(|e| {
        CommandError::operational("io", format!("复制 NAR LoRA 失败：{e}"), "import_lora_pair")
    })?;
    let meta = LoraMetaFile {
        name: display_name.trim().to_string(),
        trigger: trigger.trim().to_string(),
        family: "yue2".into(),
    };
    let meta_json = serde_json::to_string_pretty(&meta).unwrap_or_else(|_| "{}".into());
    let _ = fs::write(dest_dir.join("lora.json"), meta_json);

    Ok(LoraPair {
        group: folder,
        name: meta.name,
        trigger: meta.trigger,
        ar_path: ar_dest.display().to_string(),
        nar_path: nar_dest.display().to_string(),
        updated_at: format_mtime(&ar_dest),
    })
}

pub fn delete_lora(models_root: &str, target_path: &str) -> CmdResult<()> {
    let root = loras_dir(models_root);
    let canon_root = fs::canonicalize(&root).map_err(|e| {
        CommandError::operational("io", format!("LoRA 目录不可访问：{e}"), "delete_lora")
    })?;
    let canon_target = fs::canonicalize(target_path).map_err(|e| {
        CommandError::operational("not_found", format!("目标 LoRA 不存在：{e}"), "delete_lora")
    })?;
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return Err(CommandError::operational(
            "forbidden",
            "仅允许删除 AudioDesk LoRA 目录内的文件",
            "delete_lora",
        ));
    }
    if canon_target.is_dir() {
        fs::remove_dir_all(&canon_target)
    } else {
        fs::remove_file(&canon_target)
    }
    .map_err(|e| CommandError::operational("io", format!("删除 LoRA 失败：{e}"), "delete_lora"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_ar_nar_and_generic_roles_without_substring_false_positives() {
        assert_eq!(detect_lora_role("my_style_ar.safetensors"), "ar");
        assert_eq!(detect_lora_role("anm_yue2_joint_ar_step200.safetensors"), "ar");
        assert_eq!(detect_lora_role("native-ar.safetensors"), "ar");
        assert_eq!(detect_lora_role("nar_lora_joint_v9.safetensors"), "nar");
        assert_eq!(detect_lora_role("anm_yue2_joint_nar_step200.safetensors"), "nar");
        assert_eq!(detect_lora_role("native-nar.safetensors"), "nar");
        assert_eq!(detect_lora_role("guitar_star_v2.safetensors"), "generic");
    }

    fn write_safetensors(path: &Path, meta: Value, tensors: &[(&str, &[u8])]) {
        let mut header = serde_json::Map::new();
        header.insert("__metadata__".into(), meta);
        let mut data = Vec::new();
        for (name, bytes) in tensors {
            let start = data.len();
            data.extend_from_slice(bytes);
            header.insert(name.to_string(), serde_json::json!({ "dtype": "BF16", "shape": [1, bytes.len() / 2], "data_offsets": [start, data.len()] }));
        }
        let raw = serde_json::to_vec(&header).unwrap();
        let mut out = (raw.len() as u64).to_le_bytes().to_vec();
        out.extend(raw);
        out.extend(data);
        fs::write(path, out).unwrap();
    }

    #[test]
    fn trainer_weights_are_converted_for_the_engine() {
        let root = tempfile::tempdir().unwrap();
        let src = tempfile::tempdir().unwrap();
        let ar = src.path().join("x_ar.safetensors");
        let nar = src.path().join("x_nar.safetensors");
        let meta = serde_json::json!({ "alpha": "256.000000", "rank": "128" });
        write_safetensors(&ar, meta.clone(), &[("yue2.blk.0.attn_output.lokr_w1", b"ab"), ("yue2.blk.0.attn_output.lokr_w2_a", b"cdef")]);
        write_safetensors(&nar, meta, &[("yue2.blk.27.nar_ffn_gate.lokr_w1", b"gh")]);
        let pair = import_lora_pair(root.path().to_str().unwrap(), &ar, &nar, "x", "t").unwrap();

        let mut file = fs::File::open(&pair.ar_path).unwrap();
        let (header, start) = read_safetensors_header(&mut file).unwrap();
        let bytes = fs::read(&pair.ar_path).unwrap();
        let slice = |name: &str| {
            let at = |i: usize| header[name]["data_offsets"][i].as_u64().unwrap() as usize + start as usize;
            bytes[at(0)..at(1)].to_vec()
        };
        assert_eq!(slice("model.layers.0.self_attn.o_proj.lokr_w1"), b"ab");
        assert_eq!(slice("model.layers.0.self_attn.o_proj.lokr_w2_a"), b"cdef");
        assert_eq!(slice("model.layers.0.self_attn.o_proj.alpha"), 256f32.to_le_bytes());
        assert_eq!(header["__metadata__"]["rank"], "128");
        let (nar_header, _) = read_safetensors_header(&mut fs::File::open(&pair.nar_path).unwrap()).unwrap();
        assert!(nar_header.contains_key("model.layers.27.nar_mlp.gate_proj.lokr_w1"));
        // 已经是引擎布局的文件不再改动；源文件保持原样，续训仍可使用
        assert!(!convert_trainer_weights(Path::new(&pair.ar_path), Path::new(&pair.ar_path)).unwrap());
        assert!(String::from_utf8_lossy(&fs::read(&ar).unwrap()).contains("yue2.blk.0.attn_output"));
    }

    #[test]
    fn library_scan_upgrades_older_trainer_weights() {
        let root = tempfile::tempdir().unwrap();
        let dir = loras_dir(root.path().to_str().unwrap());
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("old_ar.safetensors");
        write_safetensors(&file, serde_json::json!({ "alpha": "64" }), &[("yue2.blk.1.attn_q.lora_A", b"ab")]);
        list_loras(root.path().to_str().unwrap()).unwrap();
        let (header, _) = read_safetensors_header(&mut fs::File::open(&file).unwrap()).unwrap();
        assert!(header.contains_key("model.layers.1.self_attn.q_proj.lora_A"));
        assert!(header.contains_key("model.layers.1.self_attn.q_proj.alpha"));
    }

    #[test]
    fn imports_lists_pairs_and_safely_deletes_loras() {
        let root = tempfile::tempdir().unwrap();
        let src_dir = tempfile::tempdir().unwrap();
        let ar = src_dir.path().join("native-ar.safetensors");
        let nar = src_dir.path().join("native-nar.safetensors");
        let single = src_dir.path().join("custom.safetensors");
        fs::write(&ar, b"ar-weights").unwrap();
        fs::write(&nar, b"nar-weights").unwrap();
        fs::write(&single, b"single").unwrap();

        let models_root = root.path().to_str().unwrap();
        let pair = import_lora_pair(models_root, &ar, &nar, "霓虹摇滚", "neon_rock").unwrap();
        assert_eq!(pair.name, "霓虹摇滚");
        assert_eq!(pair.trigger, "neon_rock");

        let imp = import_lora(models_root, single.to_str().unwrap(), Some("独奏"), Some("ar")).unwrap();
        assert_eq!(imp.role, "ar");

        let inv = list_loras(models_root).unwrap();
        assert_eq!(inv.pairs.len(), 1);
        assert_eq!(inv.items.len(), 3);

        delete_lora(models_root, &imp.path).unwrap();
        assert_eq!(list_loras(models_root).unwrap().items.len(), 2);
        // 拒绝删除 LoRAs 目录以外的文件
        assert!(delete_lora(models_root, single.to_str().unwrap()).is_err());
    }
}
