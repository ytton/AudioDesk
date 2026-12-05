use crate::error::{CmdResult, CommandError};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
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
    fs::copy(&src, &dest).map_err(|e| {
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
    fs::copy(ar_source, &ar_dest).map_err(|e| {
        CommandError::operational("io", format!("复制 AR LoRA 失败：{e}"), "import_lora_pair")
    })?;
    fs::copy(nar_source, &nar_dest).map_err(|e| {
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
