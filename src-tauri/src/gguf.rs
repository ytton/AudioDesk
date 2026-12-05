use crate::error::{CmdResult, CommandError};
use serde::Serialize;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

/// GGUF 元数据里 audio.cpp 自己写的键：家族、权重量化类型、原始格式。
/// 微调模型转成 GGUF 后这些信息跟着文件走，所以「导入本地模型」能自动认出它属于哪个家族。
const KEY_FAMILY: &str = "audiocpp.model_spec.family";
const KEY_WEIGHT_TYPE: &str = "audiocpp.weight_type";
const KEY_SOURCE_FORMAT: &str = "audiocpp.source_format";
const KEY_NAME: &str = "general.name";
const KEY_SPEC_VERSION: &str = "audiocpp.model_spec.version";

/// 单个字符串值的上限；更大的（`audiocpp.model_spec.json` 可能几十 KB）直接跳过，不占内存。
const MAX_STRING_BYTES: u64 = 1 << 22;
/// 元数据条目上限，防止文件损坏时无限循环。
const MAX_KV: u64 = 4096;

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GgufInfo {
    /// `audiocpp.model_spec.family`，空串表示文件里没写
    pub family: String,
    /// 量化/存储类型，例如 `f16`、`q8_0`
    pub precision: String,
    /// 转换前的原始格式，例如 `.safetensors`
    pub source_format: String,
    /// `general.name`
    pub name: String,
    pub tensors: u64,
    pub version: u32,
    pub spec_version: i64,
}

fn bad(message: impl Into<String>) -> CommandError {
    CommandError::operational("gguf", message, "inspect_gguf")
}

fn read_u32<R: Read + Seek>(r: &mut R) -> std::io::Result<u32> {
    let mut buf = [0u8; 4];
    r.read_exact(&mut buf)?;
    Ok(u32::from_le_bytes(buf))
}

fn read_u64<R: Read + Seek>(r: &mut R) -> std::io::Result<u64> {
    let mut buf = [0u8; 8];
    r.read_exact(&mut buf)?;
    Ok(u64::from_le_bytes(buf))
}

fn skip<R: Read + Seek>(r: &mut R, bytes: u64) -> std::io::Result<()> {
    let bytes = i64::try_from(bytes).unwrap_or(i64::MAX);
    r.seek(SeekFrom::Current(bytes))?;
    Ok(())
}

fn read_str<R: Read + Seek>(r: &mut R) -> std::io::Result<String> {
    let len = read_u64(r)?;
    if len > MAX_STRING_BYTES {
        skip(r, len)?;
        return Ok(String::new());
    }
    let mut buf = vec![0u8; len as usize];
    r.read_exact(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// 定长标量占多少字节（bool / 整数 / 浮点）。
fn fixed_size(ty: u32) -> Option<u64> {
    match ty {
        0 | 1 | 7 => Some(1),
        2 | 3 => Some(2),
        4 | 5 | 6 => Some(4),
        10 | 11 | 12 => Some(8),
        _ => None,
    }
}

/// 跳过任意类型的值：定长直接 seek，字符串读长度，数组按元素类型批量跳。
fn skip_value<R: Read + Seek>(r: &mut R, ty: u32) -> std::io::Result<()> {
    if let Some(size) = fixed_size(ty) {
        return skip(r, size);
    }
    match ty {
        8 => {
            let len = read_u64(r)?;
            skip(r, len)
        }
        9 => {
            let elem = read_u32(r)?;
            let count = read_u64(r)?;
            if let Some(size) = fixed_size(elem) {
                skip(r, size.checked_mul(count).unwrap_or(u64::MAX))
            } else if elem == 8 {
                for _ in 0..count {
                    let len = read_u64(r)?;
                    skip(r, len)?;
                }
                Ok(())
            } else {
                // 数组套数组：GGUF 里极少见，遇到就当作元数据到此为止
                Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "nested array"))
            }
        }
        _ => Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "unknown value type")),
    }
}

/// 读 GGUF 头里的键值对，只挑启动模型需要的几个字段。
pub fn inspect(path: &str) -> CmdResult<GgufInfo> {
    let p = Path::new(path);
    if !p.is_file() {
        return Err(bad(format!("文件不存在：{path}")));
    }
    let file = File::open(p).map_err(|e| bad(format!("打不开文件：{e}")))?;
    let mut r = BufReader::with_capacity(1 << 16, file);

    let mut magic = [0u8; 4];
    r.read_exact(&mut magic).map_err(|_| bad("不是 GGUF 文件：头部太短"))?;
    if &magic != b"GGUF" {
        return Err(bad("不是 GGUF 文件：缺少 GGUF 魔数（.ckpt/.pth/.safetensors 需要先转换）"));
    }
    let version = read_u32(&mut r).map_err(|e| bad(format!("读取 GGUF 版本失败：{e}")))?;
    if !(2..=3).contains(&version) {
        return Err(bad(format!("不支持的 GGUF 版本：{version}")));
    }
    let tensors = read_u64(&mut r).map_err(|e| bad(format!("读取张量数量失败：{e}")))?;
    let kv_count = read_u64(&mut r).map_err(|e| bad(format!("读取元数据数量失败：{e}")))?;

    let mut info = GgufInfo {
        tensors,
        version,
        ..Default::default()
    };
    // 键值对里只要读到家族/量化类型就够了。后面遇到看不懂的元数据（新版本加的字段、
    // 奇怪类型）就停在这里返回已有结果，不要因为一条无关字段把整个文件判成坏文件。
    for _ in 0..kv_count.min(MAX_KV) {
        let Ok(key) = read_str(&mut r) else { break };
        let Ok(ty) = read_u32(&mut r) else { break };
        let step: std::io::Result<()> = (|| {
            match key.as_str() {
                KEY_FAMILY if ty == 8 => info.family = read_str(&mut r)?,
                KEY_WEIGHT_TYPE if ty == 8 => info.precision = read_str(&mut r)?,
                KEY_SOURCE_FORMAT if ty == 8 => info.source_format = read_str(&mut r)?,
                KEY_NAME if ty == 8 => info.name = read_str(&mut r)?,
                KEY_SPEC_VERSION if ty == 4 => info.spec_version = read_u32(&mut r)? as i64,
                _ => skip_value(&mut r, ty)?,
            }
            Ok(())
        })();
        if step.is_err() {
            break;
        }
    }
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn put_u32(out: &mut Vec<u8>, v: u32) {
        out.extend_from_slice(&v.to_le_bytes());
    }
    fn put_u64(out: &mut Vec<u8>, v: u64) {
        out.extend_from_slice(&v.to_le_bytes());
    }
    fn put_str(out: &mut Vec<u8>, s: &str) {
        put_u64(out, s.len() as u64);
        out.extend_from_slice(s.as_bytes());
    }
    fn put_kv_str(out: &mut Vec<u8>, key: &str, value: &str) {
        put_str(out, key);
        put_u32(out, 8);
        put_str(out, value);
    }

    fn sample(family: &str, precision: &str) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"GGUF");
        put_u32(&mut out, 3);
        put_u64(&mut out, 675);
        // 5 个键：两个字符串数组（模拟 tensor_sources）、一个字符串、两个我们要的键
        put_u64(&mut out, 5);
        put_str(&mut out, "audiocpp.tensor_sources.names");
        put_u32(&mut out, 9);
        put_u32(&mut out, 8);
        put_u64(&mut out, 2);
        put_str(&mut out, "weights");
        put_str(&mut out, "config");
        put_str(&mut out, "audiocpp.embedded_files.data");
        put_u32(&mut out, 9);
        put_u32(&mut out, 0);
        put_u64(&mut out, 16);
        out.extend(vec![7u8; 16]);
        put_kv_str(&mut out, "audiocpp.weight_type", precision);
        put_kv_str(&mut out, "audiocpp.model_spec.family", family);
        put_kv_str(&mut out, "general.name", "my-finetune");
        out
    }

    fn write_temp(name: &str, bytes: &[u8]) -> String {
        let mut path = std::env::temp_dir();
        path.push(format!("audiodesk-gguf-{name}-{}.gguf", std::process::id()));
        let mut file = File::create(&path).unwrap();
        file.write_all(bytes).unwrap();
        path.display().to_string()
    }

    #[test]
    fn reads_family_and_precision() {
        let path = write_temp("ok", &sample("bs_roformer", "f16"));
        let info = inspect(&path).unwrap();
        assert_eq!(info.family, "bs_roformer");
        assert_eq!(info.precision, "f16");
        assert_eq!(info.name, "my-finetune");
        assert_eq!(info.tensors, 675);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn keeps_what_it_read_when_tail_is_unreadable() {
        let mut bytes = sample("kokoro", "q8_0");
        // 截断在元数据中间：家族已经读到了，后面读不动就到此为止
        bytes.truncate(bytes.len() - 6);
        let path = write_temp("trunc", &bytes);
        let info = inspect(&path).unwrap();
        assert_eq!(info.family, "kokoro");
        assert_eq!(info.precision, "q8_0");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn rejects_non_gguf() {
        let path = write_temp("bad", b"RIFF0000WAVE");
        let err = inspect(&path).unwrap_err();
        assert!(err.message.contains("GGUF"));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn missing_file_is_reported() {
        let err = inspect("E:\\nope\\nope.gguf").unwrap_err();
        assert_eq!(err.category, "operational");
    }
}
