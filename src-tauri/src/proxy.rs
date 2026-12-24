use crate::error::{CmdResult, CommandError};
use crate::files;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyRequest {
    pub method: String,
    pub path: String,
    pub body: Option<serde_json::Value>,
    pub timeout_ms: Option<u64>,
    /// 返回里的音频直接写进这个目录，JSON 里只留路径。
    /// 整首歌的分离结果有一两百 MB，经 WebView 传给页面会把消息通道撑断。
    #[serde(default)]
    pub audio_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyJson {
    pub status: u16,
    pub json: Option<serde_json::Value>,
    pub text: Option<String>,
    pub headers: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyFile {
    pub status: u16,
    pub path: String,
    pub bytes: u64,
    pub content_type: String,
    pub wall_ms: Option<String>,
    pub rtf: Option<String>,
}

fn base_url(host: &str, port: u16) -> String {
    format!("http://{host}:{port}")
}

fn map_reqwest(err: reqwest::Error, operation: &str) -> CommandError {
    if err.is_timeout() {
        CommandError::operational("timeout", "引擎请求超时", operation)
    } else if err.is_connect() {
        CommandError::operational("connect", format!("无法连接引擎：{err}"), operation)
    } else {
        CommandError::operational("http", format!("引擎请求失败：{err}"), operation)
    }
}

/// 把结果里的 Base64 WAV 落盘，原位置换成 `{"file": 路径}`；不是 WAV 的内容原样保留。
fn offload_audio(json: &mut serde_json::Value, dir: &str) -> CmdResult<()> {
    use base64::Engine;
    let mut index = 0usize;
    let mut store = |slot: &mut serde_json::Value| -> CmdResult<()> {
        let Some(text) = slot.as_str().filter(|s| s.starts_with("UklGR")) else {
            return Ok(());
        };
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(text)
            .map_err(|e| CommandError::operational("protocol", format!("引擎返回的音频无法解码：{e}"), "engine_json"))?;
        let path = std::path::Path::new(dir).join(format!("engine-{index}.wav")).display().to_string();
        index += 1;
        files::save_bytes(&path, &bytes)?;
        *slot = serde_json::json!({ "file": path });
        Ok(())
    };
    if let Some(slot) = json.get_mut("audio") {
        store(slot)?;
    }
    for key in ["named_audio_outputs", "namedAudioOutputs"] {
        match json.get_mut(key) {
            Some(serde_json::Value::Array(items)) => {
                for slot in items.iter_mut().filter_map(|item| item.get_mut("audio")) {
                    store(slot)?;
                }
            }
            Some(serde_json::Value::Object(items)) => {
                for slot in items.values_mut() {
                    store(slot)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

pub async fn json_call(host: &str, port: u16, req: ProxyRequest) -> CmdResult<ProxyJson> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(req.timeout_ms.unwrap_or(300_000)))
        .build()
        .map_err(|e| CommandError::fault("http_client", e.to_string(), "engine_json"))?;
    let url = format!("{}{}", base_url(host, port), req.path);
    let mut builder = match req.method.to_uppercase().as_str() {
        "GET" => client.get(&url),
        "DELETE" => client.delete(&url),
        "PUT" => client.put(&url),
        _ => client.post(&url),
    };
    if let Some(body) = req.body {
        builder = builder.json(&body);
    }
    let resp = builder
        .send()
        .await
        .map_err(|e| map_reqwest(e, "engine_json"))?;
    let status = resp.status().as_u16();
    let mut headers = serde_json::Map::new();
    for (k, v) in resp.headers() {
        if let Ok(val) = v.to_str() {
            headers.insert(k.to_string(), serde_json::Value::String(val.to_string()));
        }
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| map_reqwest(e, "engine_json"))?;
    let mut json = serde_json::from_slice::<serde_json::Value>(&bytes).ok();
    let text = if json.is_none() || status >= 400 { String::from_utf8_lossy(&bytes).into_owned() } else { String::new() };
    drop(bytes);
    if status < 400 {
        if let (Some(mut value), Some(dir)) = (json.take_if(|_| req.audio_dir.is_some()), req.audio_dir.clone()) {
            json = Some(
                tokio::task::spawn_blocking(move || offload_audio(&mut value, &dir).map(|_| value))
                    .await
                    .map_err(|e| CommandError::fault("join", e.to_string(), "engine_json"))??,
            );
        }
    }
    if status >= 400 {
        let message = json
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .unwrap_or(&text)
            .to_string();
        return Err(CommandError::operational("engine", message, "engine_json").with_details(text));
    }
    let has_json = json.is_some();
    Ok(ProxyJson {
        status,
        json,
        text: if has_json { None } else { Some(text) },
        headers: serde_json::Value::Object(headers),
    })
}

pub async fn bytes_to_file(
    host: &str,
    port: u16,
    req: ProxyRequest,
    dest: String,
) -> CmdResult<ProxyFile> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(req.timeout_ms.unwrap_or(600_000)))
        .build()
        .map_err(|e| CommandError::fault("http_client", e.to_string(), "engine_bytes"))?;
    let url = format!("{}{}", base_url(host, port), req.path);
    let mut builder = client.post(&url);
    if let Some(body) = req.body {
        builder = builder.json(&body);
    }
    let resp = builder
        .send()
        .await
        .map_err(|e| map_reqwest(e, "engine_bytes"))?;
    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let wall_ms = resp
        .headers()
        .get("X-AudioCPP-Wall-Ms")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let rtf = resp
        .headers()
        .get("X-AudioCPP-RTF")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| map_reqwest(e, "engine_bytes"))?;
    if status >= 400 {
        let text = String::from_utf8_lossy(&bytes).into_owned();
        return Err(
            CommandError::operational("engine", text.clone(), "engine_bytes").with_details(text),
        );
    }
    let looks_json =
        content_type.contains("json") || bytes.starts_with(b"{") || bytes.starts_with(b"[");
    let wants_audio =
        dest.to_lowercase().ends_with(".wav") || dest.to_lowercase().ends_with(".mp3");
    if wants_audio && looks_json {
        let text = String::from_utf8_lossy(&bytes).into_owned();
        return Err(
            CommandError::operational("engine", text.clone(), "engine_bytes").with_details(text),
        );
    }
    if dest.to_lowercase().ends_with(".wav") && bytes.len() >= 4 && &bytes[..4] != b"RIFF" {
        return Err(CommandError::operational(
            "engine",
            "引擎返回的不是 WAV 音频",
            "engine_bytes",
        ));
    }
    files::save_bytes(&dest, &bytes)?;
    Ok(ProxyFile {
        status,
        path: dest,
        bytes: bytes.len() as u64,
        content_type,
        wall_ms,
        rtf,
    })
}

pub async fn upload_wav_transcription(
    host: &str,
    port: u16,
    model: String,
    wav_path: String,
    language: Option<String>,
    details: bool,
    instruct: Option<String>,
) -> CmdResult<serde_json::Value> {
    let bytes = std::fs::read(&wav_path).map_err(|e| {
        CommandError::operational("io", format!("无法读取音频：{e}"), "transcription")
    })?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| CommandError::fault("http_client", e.to_string(), "transcription"))?;
    let path = if details {
        "/v1/audio/transcriptions/details"
    } else {
        "/v1/audio/transcriptions"
    };
    let url = format!("{}{}", base_url(host, port), path);
    let part = reqwest::multipart::Part::bytes(bytes)
        .file_name("audio.wav")
        .mime_str("audio/wav")
        .unwrap();
    let mut form = reqwest::multipart::Form::new()
        .text("model", model)
        .part("file", part);
    if let Some(lang) = language {
        form = form.text("language", lang);
    }
    if let Some(value) = instruct.filter(|value| !value.trim().is_empty()) {
        form = form.text("instruct", value);
    }
    let resp = client
        .post(url)
        .multipart(form)
        .send()
        .await
        .map_err(|e| map_reqwest(e, "transcription"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(
            CommandError::operational("engine", text.clone(), "transcription").with_details(text),
        );
    }
    serde_json::from_str(&text).map_err(|e| {
        CommandError::operational("parse", format!("转录响应不是 JSON：{e}"), "transcription")
            .with_details(text)
    })
}

pub async fn download_url_to_file_with_mirror(
    url: &str,
    dest: &str,
    app: Option<&tauri::AppHandle>,
    event: &str,
    cancelled: &std::sync::atomic::AtomicBool,
    prefer_china_mirror: bool,
) -> CmdResult<u64> {
    use tauri::Emitter;
    download_with_progress_with_mirror(url, dest, cancelled, prefer_china_mirror, |downloaded, total| {
        if let Some(app) = app {
            let _ = app.emit(
                event,
                serde_json::json!({"downloaded": downloaded, "total": total, "path": dest}),
            );
        }
    })
    .await
}

pub async fn download_url_to_file(
    url: &str,
    dest: &str,
    app: Option<&tauri::AppHandle>,
    event: &str,
    cancelled: &std::sync::atomic::AtomicBool,
) -> CmdResult<u64> {
    download_url_to_file_with_mirror(url, dest, app, event, cancelled, false).await
}

pub async fn download_with_progress_with_mirror(
    url: &str,
    dest: &str,
    cancelled: &std::sync::atomic::AtomicBool,
    prefer_china_mirror: bool,
    progress: impl Fn(u64, u64) + Send,
) -> CmdResult<u64> {
    let candidates = crate::mirrors::candidate_download_urls(url, prefer_china_mirror);
    match crate::downloader::download(&candidates, dest, cancelled, &progress).await {
        Ok(Some(bytes)) => return Ok(bytes),
        // 不支持分段，或多连接反复断开：改用单连接，从已下载的部分接着下
        Ok(None) => {}
        Err(err) if err.code == "network" => {}
        Err(err) => return Err(err),
    }
    download_candidates_with_progress(&candidates, dest, cancelled, progress).await
}

pub async fn download_candidates_with_progress(
    candidates: &[String],
    dest: &str,
    cancelled: &std::sync::atomic::AtomicBool,
    progress: impl Fn(u64, u64) + Send,
) -> CmdResult<u64> {
    if candidates.is_empty() {
        return Err(CommandError::operational("network", "缺少下载地址", "download"));
    }
    let mut last_err: Option<CommandError> = None;
    for (idx, candidate) in candidates.iter().enumerate() {
        let is_last = idx + 1 == candidates.len();
        let connect_timeout_secs = if is_last { 30 } else { 10 };
        match download_single_url_with_progress(candidate, dest, cancelled, connect_timeout_secs, &progress).await {
            Ok(bytes) => return Ok(bytes),
            Err(err) => {
                if err.category == "cancelled" || is_last {
                    return Err(err);
                }
                last_err = Some(err);
            }
        }
    }
    Err(last_err.unwrap_or_else(|| CommandError::operational("network", "下载失败", "download")))
}

pub async fn download_with_progress(
    url: &str,
    dest: &str,
    cancelled: &std::sync::atomic::AtomicBool,
    progress: impl Fn(u64, u64) + Send,
) -> CmdResult<u64> {
    download_candidates_with_progress(&[url.to_string()], dest, cancelled, progress).await
}

async fn download_single_url_with_progress(
    url: &str,
    dest: &str,
    cancelled: &std::sync::atomic::AtomicBool,
    connect_timeout_secs: u64,
    progress: &(impl Fn(u64, u64) + Send),
) -> CmdResult<u64> {
    use futures_util::StreamExt;
    use reqwest::header::{CONTENT_RANGE, RANGE};
    use std::io::Write;
    let client = reqwest::Client::builder()
        .user_agent("AudioDesk/0.1")
        .connect_timeout(Duration::from_secs(connect_timeout_secs))
        .build()
        .map_err(|e| CommandError::fault("http_client", e.to_string(), "download"))?;
    let cancel_wait = async {
        loop {
            if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    };
    tokio::pin!(cancel_wait);
    let cancel_error = || CommandError::cancelled("download");
    let path = std::path::PathBuf::from(dest);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let tmp = path.with_extension("partial");
    let mut resume_from = std::fs::metadata(&tmp).map(|meta| meta.len()).unwrap_or(0);
    let mut request = client.get(url);
    if resume_from > 0 {
        request = request.header(RANGE, format!("bytes={resume_from}-"));
    }
    let mut resp = tokio::select! {
        _ = &mut cancel_wait => return Err(cancel_error()),
        response = request.send() => response.map_err(|e| CommandError::operational("network", format!("下载失败：{e}"), "download"))?,
    };
    if resume_from > 0 && resp.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        let total = resp
            .headers()
            .get(CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("bytes */"))
            .and_then(|value| value.parse::<u64>().ok());
        if total == Some(resume_from) {
            progress(resume_from, resume_from);
            if path.exists() {
                std::fs::remove_file(&path).map_err(|e| {
                    CommandError::operational("io", format!("无法替换旧下载文件：{e}"), "download")
                })?;
            }
            std::fs::rename(&tmp, &path).map_err(|e| {
                CommandError::operational("io", format!("无法提交下载文件：{e}"), "download")
            })?;
            return Ok(resume_from);
        }
        resume_from = 0;
        resp = tokio::select! {
            _ = &mut cancel_wait => return Err(cancel_error()),
            response = client.get(url).send() => response.map_err(|e| CommandError::operational("network", format!("重新下载失败：{e}"), "download"))?,
        };
    }
    if !resp.status().is_success() {
        return Err(CommandError::operational(
            "http",
            format!("下载返回 {}", resp.status()),
            "download",
        ));
    }
    let range_start = resp
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("bytes "))
        .and_then(|value| value.split('-').next())
        .and_then(|value| value.parse::<u64>().ok());
    if resume_from > 0
        && resp.status() == reqwest::StatusCode::PARTIAL_CONTENT
        && range_start != Some(resume_from)
    {
        resume_from = 0;
        resp = tokio::select! {
            _ = &mut cancel_wait => return Err(cancel_error()),
            response = client.get(url).send() => response.map_err(|e| CommandError::operational("network", format!("重新下载失败：{e}"), "download"))?,
        };
        if !resp.status().is_success() {
            return Err(CommandError::operational(
                "http",
                format!("下载返回 {}", resp.status()),
                "download",
            ));
        }
    }
    let append = resume_from > 0 && resp.status() == reqwest::StatusCode::PARTIAL_CONTENT;
    if resume_from > 0 && !append {
        resume_from = 0;
    }
    let total = if append {
        resp.headers()
            .get(CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.rsplit('/').next())
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or_else(|| resume_from + resp.content_length().unwrap_or(0))
    } else {
        resp.content_length().unwrap_or(0)
    };
    let mut stream = resp.bytes_stream();
    let mut options = std::fs::OpenOptions::new();
    options.create(true).write(true);
    if append {
        options.append(true);
    } else {
        options.truncate(true);
    }
    let mut file = options.open(&tmp).map_err(|e| {
        CommandError::operational("io", format!("无法打开下载文件：{e}"), "download")
    })?;
    let mut downloaded = resume_from;
    progress(downloaded, total);
    loop {
        let chunk = tokio::select! {
            _ = &mut cancel_wait => return Err(cancel_error()),
            chunk = stream.next() => match chunk { Some(chunk) => chunk, None => break },
        };
        let chunk = chunk.map_err(|e| {
            CommandError::operational("network", format!("下载中断：{e}"), "download")
        })?;
        file.write_all(&chunk)
            .map_err(|e| CommandError::operational("io", format!("写入失败：{e}"), "download"))?;
        downloaded += chunk.len() as u64;
        progress(downloaded, total);
    }
    drop(file);
    if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(cancel_error());
    }
    if total > 0 && downloaded != total {
        return Err(CommandError::operational(
            "network",
            "下载长度不完整，请重试",
            "download",
        ));
    }
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| {
            CommandError::operational("io", format!("无法替换旧下载文件：{e}"), "download")
        })?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| {
        CommandError::operational("io", format!("无法提交下载文件：{e}"), "download")
    })?;
    Ok(downloaded)
}

#[cfg(test)]
mod download_tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn cancelling_before_headers_preserves_existing_archive() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request).await;
            std::future::pending::<()>().await;
        });
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("engine.zip");
        std::fs::write(&dest, b"previous archive").unwrap();
        let flag = Arc::new(AtomicBool::new(false));
        let cancel = flag.clone();
        let trigger = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            cancel.store(true, Ordering::SeqCst);
        });
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            download_with_progress(
                &format!("http://{address}/engine.zip"),
                &dest.display().to_string(),
                &flag,
                |_, _| {},
            ),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap_err().category, "cancelled");
        assert_eq!(std::fs::read(&dest).unwrap(), b"previous archive");
        trigger.await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn cancelling_stalled_download_keeps_destination_uncommitted() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            // 第一个连接是测速，不支持分段后才是真正的下载
            let mut open = Vec::new();
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0; 4096];
                let _ = socket.read(&mut request).await;
                socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\nRIFF")
                    .await
                    .unwrap();
                open.push(socket);
            }
        });
        let root = std::env::temp_dir().join(format!("audiodesk-cancel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let dest = root.join("model.gguf");
        let flag = Arc::new(AtomicBool::new(false));
        let cancel = flag.clone();
        let trigger = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            cancel.store(true, Ordering::SeqCst);
        });
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            download_url_to_file(
                &format!("http://{address}/model"),
                &dest.display().to_string(),
                None,
                "test",
                &flag,
            ),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap_err().category, "cancelled");
        assert!(!dest.exists());
        assert!(dest.with_extension("partial").exists());
        trigger.await.unwrap();
        server.abort();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn resumes_existing_partial_file_with_http_range() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            let read = socket.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..read]);
            assert!(request.to_ascii_lowercase().contains("range: bytes=4-"));
            socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 6\r\nContent-Range: bytes 4-9/10\r\n\r\nefghij").await.unwrap();
        });
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("model.gguf");
        std::fs::write(dest.with_extension("partial"), b"abcd").unwrap();
        let flag = AtomicBool::new(false);
        let downloaded = download_with_progress(
            &format!("http://{address}/model"),
            &dest.display().to_string(),
            &flag,
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(downloaded, 10);
        assert_eq!(std::fs::read(&dest).unwrap(), b"abcdefghij");
        assert!(!dest.with_extension("partial").exists());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn restarts_when_server_does_not_support_range() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nfresh")
                .await
                .unwrap();
        });
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("model.gguf");
        std::fs::write(dest.with_extension("partial"), b"stale").unwrap();
        let flag = AtomicBool::new(false);
        download_with_progress(
            &format!("http://{address}/model"),
            &dest.display().to_string(),
            &flag,
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"fresh");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn fallback_succeeds_when_primary_mirror_returns_502() {
        let mirror = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mirror_addr = mirror.local_addr().unwrap();
        let mirror_task = tokio::spawn(async move {
            let (mut socket, _) = mirror.accept().await.unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request).await;
            socket.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n").await.unwrap();
        });
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_addr = origin.local_addr().unwrap();
        let origin_task = tokio::spawn(async move {
            let (mut socket, _) = origin.accept().await.unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request).await;
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nmirror").await.unwrap();
        });
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("model.gguf");
        let flag = AtomicBool::new(false);
        let candidates = vec![
            format!("http://{mirror_addr}/model.gguf"),
            format!("http://{origin_addr}/model.gguf"),
        ];
        let downloaded = download_candidates_with_progress(&candidates, &dest.display().to_string(), &flag, |_, _| {}).await.unwrap();
        assert_eq!(downloaded, 6);
        assert_eq!(std::fs::read(&dest).unwrap(), b"mirror");
        mirror_task.await.unwrap();
        origin_task.await.unwrap();
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    #[test]
    fn offload_audio_writes_every_track_and_keeps_other_fields() {
        let dir = tempfile::tempdir().unwrap();
        let wav = base64::engine::general_purpose::STANDARD.encode(b"RIFF....WAVEfmt ");
        let mut json = serde_json::json!({
            "text": "ok",
            "audio": wav,
            "named_audio_outputs": [
                { "id": "vocals", "audio": wav, "sample_rate": 44100 },
                { "id": "score", "audio": "not a wav" },
            ],
        });
        offload_audio(&mut json, &dir.path().display().to_string()).unwrap();
        let main = json["audio"]["file"].as_str().unwrap();
        let vocals = json["named_audio_outputs"][0]["audio"]["file"].as_str().unwrap();
        assert_ne!(main, vocals);
        assert_eq!(std::fs::read(vocals).unwrap(), b"RIFF....WAVEfmt ");
        assert_eq!(json["text"], "ok");
        assert_eq!(json["named_audio_outputs"][0]["sample_rate"], 44100);
        assert_eq!(json["named_audio_outputs"][1]["audio"], "not a wav");
    }
}
