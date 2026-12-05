use crate::error::{CmdResult, CommandError};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// 单次扫描最多返回的文件数。用户的模型目录可能有几十个模型、几千个文件，
/// 给个上限避免一次扫描变成几十万条 IPC 数据。
const MAX_ENTRIES: usize = 20_000;
const CHUNK: usize = 4 * 1024 * 1024;
const EMIT_INTERVAL: Duration = Duration::from_millis(180);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanEntry {
    /// 绝对路径，导入时直接用
    pub path: String,
    /// 相对扫描根目录的路径，用来判断文件在哪个子目录里
    pub rel: String,
    pub name: String,
    pub size: u64,
}

/// 递归列出目录下的文件（跳过隐藏项）。「导入本地模型」靠文件名匹配模型目录，
/// 所以这里只关心文件，目录本身不返回。
pub fn scan_dir_tree(root: &str, max_depth: u32) -> CmdResult<Vec<ScanEntry>> {
    let root_path = PathBuf::from(root);
    if !root_path.is_dir() {
        return Err(CommandError::operational(
            "io",
            format!("目录不存在或不可读：{root}"),
            "scan_dir_tree",
        ));
    }
    let mut out = Vec::new();
    walk(&root_path, &root_path, 0, max_depth, &mut out);
    Ok(out)
}

fn walk(dir: &Path, root: &Path, depth: u32, max_depth: u32, out: &mut Vec<ScanEntry>) {
    if depth > max_depth || out.len() >= MAX_ENTRIES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if out.len() >= MAX_ENTRIES {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            walk(&path, root, depth + 1, max_depth, out);
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('/', "\\");
            out.push(ScanEntry {
                path: path.to_string_lossy().into_owned(),
                rel,
                name,
                size: meta.len(),
            });
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFile {
    pub src: String,
    pub dest: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOutcome {
    pub copied: u64,
    pub bytes: u64,
}

/// 复制并持续把进度发到前端。
pub async fn import_files(
    app: AppHandle,
    id: String,
    files: &[ImportFile],
    remove_source: bool,
    cancel: Arc<AtomicBool>,
) -> CmdResult<ImportOutcome> {
    copy_files(files, remove_source, cancel, move |copied, total, index, count, path| {
        let _ = app.emit(
            "model-import",
            serde_json::json!({
                "id": id,
                "index": index,
                "count": count,
                "file": path,
                "copied": copied,
                "total": total,
            }),
        );
    })
    .await
}

/// 把一个模型包需要的文件从本地来源搬到模型目录。
///
/// 先写 `.partial` 再改名，中途取消或失败都不会在模型目录里留下半截文件——
/// 模型文件动辄几个 GB，用户没有耐心也没有能力去分辨哪个是完整的。
pub async fn copy_files(
    files: &[ImportFile],
    remove_source: bool,
    cancel: Arc<AtomicBool>,
    mut progress: impl FnMut(u64, u64, usize, usize, &str),
) -> CmdResult<ImportOutcome> {
    let total: u64 = files
        .iter()
        .map(|f| std::fs::metadata(&f.src).map(|m| m.len()).unwrap_or(0))
        .sum();
    let count = files.len();
    let mut copied_bytes = 0u64;
    let mut copied = 0u64;
    let mut last_emit = Instant::now();

    for (index, file) in files.iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            return Err(CommandError::cancelled("import_model"));
        }
        let src = PathBuf::from(&file.src);
        let dest = PathBuf::from(&file.dest);
        if let Some(parent) = dest.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| {
                CommandError::operational("io", format!("无法创建模型目录：{e}"), "import_model")
            })?;
        }
        let tmp = PathBuf::from(format!("{}.partial", file.dest));
        let mut reader = tokio::fs::File::open(&src).await.map_err(|e| {
            CommandError::operational(
                "io",
                format!("无法读取来源文件 {}：{e}", file.src),
                "import_model",
            )
        })?;
        let mut writer = tokio::fs::File::create(&tmp).await.map_err(|e| {
            CommandError::operational("io", format!("无法写入模型目录：{e}"), "import_model")
        })?;
        let mut buf = vec![0u8; CHUNK];
        loop {
            if cancel.load(Ordering::SeqCst) {
                drop(writer);
                drop(reader);
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(CommandError::cancelled("import_model"));
            }
            let read = tokio::io::AsyncReadExt::read(&mut reader, &mut buf)
                .await
                .map_err(|e| {
                    CommandError::operational("io", format!("读取来源文件失败：{e}"), "import_model")
                })?;
            if read == 0 {
                break;
            }
            tokio::io::AsyncWriteExt::write_all(&mut writer, &buf[..read])
                .await
                .map_err(|e| {
                    CommandError::operational("io", format!("写入模型文件失败：{e}"), "import_model")
                })?;
            copied_bytes += read as u64;
            if last_emit.elapsed() >= EMIT_INTERVAL {
                last_emit = Instant::now();
                progress(copied_bytes, total, index, count, file.dest.as_str());
            }
        }
        tokio::io::AsyncWriteExt::flush(&mut writer).await.ok();
        drop(writer);
        // Windows 上 rename 不会覆盖已存在的目标文件
        if tokio::fs::metadata(&dest).await.is_ok() {
            let _ = tokio::fs::remove_file(&dest).await;
        }
        tokio::fs::rename(&tmp, &dest).await.map_err(|e| {
            CommandError::operational("io", format!("无法保存模型文件：{e}"), "import_model")
        })?;
        if remove_source {
            let _ = tokio::fs::remove_file(&src).await;
        }
        copied += 1;
        progress(copied_bytes, total, index, count, file.dest.as_str());
    }

    Ok(ImportOutcome {
        copied,
        bytes: copied_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("audiodesk-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn scan_skips_hidden_and_walks_subdirs() {
        let root = temp_dir("scan");
        std::fs::create_dir_all(root.join("model").join("tokenizer")).unwrap();
        std::fs::write(root.join("model").join("a.gguf"), b"RIFF").unwrap();
        std::fs::write(root.join("model").join("tokenizer").join("tokenizer.json"), b"{}").unwrap();
        std::fs::write(root.join("model").join(".hidden"), b"x").unwrap();

        let entries = scan_dir_tree(&root.display().to_string(), 4).unwrap();
        let mut rels: Vec<_> = entries.iter().map(|e| e.rel.replace('\\', "/")).collect();
        rels.sort();
        assert_eq!(rels, vec!["model/a.gguf", "model/tokenizer/tokenizer.json"]);
        assert!(entries.iter().all(|e| e.size > 0));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn copies_into_nested_dirs_and_optionally_moves() {
        let root = temp_dir("import");
        let src_dir = root.join("download");
        std::fs::create_dir_all(&src_dir).unwrap();
        std::fs::write(src_dir.join("model.gguf"), b"RIFF-model").unwrap();
        let files = vec![ImportFile {
            src: src_dir.join("model.gguf").display().to_string(),
            dest: root.join("models").join("Pack").join("model.gguf").display().to_string(),
        }];

        let outcome = copy_files(&files, false, Arc::new(AtomicBool::new(false)), |_, _, _, _, _| {})
            .await
            .unwrap();
        assert_eq!(outcome.copied, 1);
        assert_eq!(outcome.bytes, 10);
        let dest = root.join("models").join("Pack").join("model.gguf");
        assert_eq!(std::fs::read(&dest).unwrap(), b"RIFF-model");
        assert!(!src_dir.join("model.gguf").with_extension("gguf.partial").exists());
        // 默认保留源文件
        assert!(src_dir.join("model.gguf").exists());

        let moved = copy_files(&files, true, Arc::new(AtomicBool::new(false)), |_, _, _, _, _| {})
            .await
            .unwrap();
        assert_eq!(moved.copied, 1);
        assert!(!src_dir.join("model.gguf").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn cancel_leaves_no_partial_file() {
        let root = temp_dir("cancel");
        std::fs::write(root.join("a.gguf"), vec![7u8; 64]).unwrap();
        let files = vec![ImportFile {
            src: root.join("a.gguf").display().to_string(),
            dest: root.join("models").join("a.gguf").display().to_string(),
        }];
        let cancel = Arc::new(AtomicBool::new(true));
        let err = copy_files(&files, false, cancel, |_, _, _, _, _| {}).await.unwrap_err();
        assert_eq!(err.code, "cancelled");
        assert!(!root.join("models").join("a.gguf").exists());
        assert!(!root.join("models").join("a.gguf.partial").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn overwrites_existing_target() {
        let root = temp_dir("overwrite");
        std::fs::write(root.join("new.gguf"), b"new-bytes").unwrap();
        std::fs::create_dir_all(root.join("models")).unwrap();
        std::fs::write(root.join("models").join("new.gguf"), b"old").unwrap();
        let files = vec![ImportFile {
            src: root.join("new.gguf").display().to_string(),
            dest: root.join("models").join("new.gguf").display().to_string(),
        }];
        copy_files(&files, false, Arc::new(AtomicBool::new(false)), |_, _, _, _, _| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(root.join("models").join("new.gguf")).unwrap(), b"new-bytes");
        let _ = std::fs::remove_dir_all(&root);
    }
}
