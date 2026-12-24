//! 分段并行下载：先给各个下载源测速，用最快的源开多个连接，中途断流就换源重试。
//! 数据按顺序落盘，`.partial` 始终是完整的前半段，所以续传规则和单连接下载相同。

use crate::error::{CmdResult, CommandError};
use futures_util::{stream, stream::FuturesUnordered, StreamExt};
use reqwest::header::{CONTENT_RANGE, RANGE};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

const CONNECTIONS: usize = 8;
const CHUNK: u64 = if cfg!(test) { 64 * 1024 } else { 4 * 1024 * 1024 };
/// 某一段变慢时，其他连接最多可以先下载到它后面这么多段（内存里最多暂存约 100 MB）
const READ_AHEAD: usize = 24;
const ATTEMPTS: usize = 8;
/// 这么久收不到任何数据就当作断流
const STALL: Duration = Duration::from_secs(20);
/// 每隔这么久检查一次：比其他连接的平均速度慢太多就换一条连接
const SPEED_WINDOW: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 6000 });

/// 所有连接共享的进度，用来算平均速度
struct Meter {
    resumed: u64,
    received: AtomicU64,
    started: Instant,
    permits: tokio::sync::Semaphore,
}

impl Meter {
    /// 每条连接平均每秒的字节数
    fn average(&self) -> f64 {
        let bytes = self.received.load(Ordering::Relaxed) - self.resumed;
        bytes as f64 / self.started.elapsed().as_secs_f64().max(0.001) / CONNECTIONS as f64
    }
}

struct Source {
    url: String,
    /// 跳转后的最终地址，省去每一段都重新跳转
    direct: String,
    total: u64,
    speed: f64,
}

fn network(message: impl std::fmt::Display) -> CommandError {
    CommandError::operational("network", format!("下载失败：{message}"), "download")
}

/// `bytes 0-99/1000` → (0, 1000)
fn parse_content_range(resp: &reqwest::Response) -> Option<(u64, u64)> {
    let value = resp.headers().get(CONTENT_RANGE)?.to_str().ok()?.strip_prefix("bytes ")?;
    let (range, total) = value.split_once('/')?;
    Some((range.split_once('-')?.0.parse().ok()?, total.parse().ok()?))
}

/// 取开头一小段来测速；不支持分段请求的源返回 None
async fn probe(client: &reqwest::Client, url: &str) -> Option<Source> {
    let started = Instant::now();
    let request = client.get(url).header(RANGE, format!("bytes=0-{}", CHUNK - 1)).send();
    let resp = tokio::time::timeout(Duration::from_secs(12), request).await.ok()?.ok()?;
    if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return None;
    }
    let (start, total) = parse_content_range(&resp)?;
    if start != 0 || total == 0 {
        return None;
    }
    let direct = resp.url().to_string();
    let mut received = 0u64;
    let mut body = resp.bytes_stream();
    let _ = tokio::time::timeout(Duration::from_millis(2500), async {
        while let Some(Ok(bytes)) = body.next().await {
            received += bytes.len() as u64;
        }
    })
    .await;
    (received > 0).then(|| Source {
        url: url.to_string(),
        direct,
        total,
        speed: received as f64 / started.elapsed().as_secs_f64().max(0.001),
    })
}

/// 同时测所有源，按速度从快到慢排好。有一个可用后最多再等 3 秒，不被连不上的源拖住。
async fn rank_sources(client: &reqwest::Client, candidates: &[String]) -> Vec<Source> {
    let mut pending: FuturesUnordered<_> = candidates.iter().map(|url| probe(client, url)).collect();
    let mut found: Vec<Source> = Vec::new();
    let mut deadline = Instant::now() + Duration::from_secs(15);
    while let Ok(Some(result)) = tokio::time::timeout_at(deadline.into(), pending.next()).await {
        let Some(source) = result else { continue };
        if found.is_empty() {
            // 小文件测速时已经下完，没必要再等别的源
            let grace = if source.total <= CHUNK * 2 { Duration::ZERO } else { Duration::from_secs(3) };
            deadline = deadline.min(Instant::now() + grace);
        }
        found.push(source);
    }
    found.sort_by(|a, b| b.speed.total_cmp(&a.speed));
    // 文件大小必须一致；官方地址排在候选末尾，能连上就以它为准
    let official = candidates.last().and_then(|url| found.iter().find(|source| &source.url == url));
    if let Some(total) = official.or(found.first()).map(|source| source.total) {
        found.retain(|source| source.total == total);
    }
    found
}

/// 从 `data` 已有的位置接着取这一段；中途失败时已收到的部分留在 `data` 里
#[allow(clippy::too_many_arguments)]
async fn fetch_once(
    client: &reqwest::Client,
    url: &str,
    start: u64,
    end: u64,
    total: u64,
    meter: &Meter,
    data: &mut Vec<u8>,
    drop_if_slow: bool,
) -> CmdResult<()> {
    let from = start + data.len() as u64;
    let expected = (end - start + 1) as usize;
    let request = client.get(url).header(RANGE, format!("bytes={from}-{end}")).send();
    let resp = tokio::time::timeout(STALL, request)
        .await
        .map_err(|_| network("连接超时"))?
        .map_err(network)?;
    if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT || parse_content_range(&resp) != Some((from, total)) {
        return Err(network(format!("服务器返回 {}", resp.status())));
    }
    let mut body = resp.bytes_stream();
    let mut window = Instant::now();
    let mut window_bytes = 0u64;
    while data.len() < expected {
        let patience = if drop_if_slow { SPEED_WINDOW } else { STALL };
        let next = tokio::time::timeout(patience, body.next()).await.map_err(|_| network("连接中断"))?;
        let bytes = next.ok_or_else(|| network("连接提前断开"))?.map_err(network)?;
        let bytes = &bytes[..bytes.len().min(expected - data.len())];
        data.extend_from_slice(bytes);
        meter.received.fetch_add(bytes.len() as u64, Ordering::Relaxed);
        window_bytes += bytes.len() as u64;
        let elapsed = window.elapsed();
        if elapsed >= SPEED_WINDOW {
            if drop_if_slow && (window_bytes as f64 / elapsed.as_secs_f64()) < meter.average() * 0.25 {
                return Err(network("速度过慢"));
            }
            window = Instant::now();
            window_bytes = 0;
        }
    }
    Ok(())
}

async fn fetch_chunk(client: &reqwest::Client, sources: &[Source], start: u64, meter: &Meter) -> CmdResult<Vec<u8>> {
    let _permit = meter.permits.acquire().await.map_err(network)?;
    let total = sources[0].total;
    let end = (start + CHUNK).min(total) - 1;
    let mut data = Vec::with_capacity((end - start + 1) as usize);
    let mut last = network("没有可用的下载源");
    for attempt in 0..ATTEMPTS {
        // 先用最快源的直达地址，再用原地址重新跳转，之后轮换其他源
        let source = &sources[attempt.saturating_sub(1) % sources.len()];
        let url = if attempt == 0 { &source.direct } else { &source.url };
        match fetch_once(client, url, start, end, total, meter, &mut data, attempt < 3).await {
            Ok(()) => return Ok(data),
            Err(err) => last = err,
        }
        tokio::time::sleep(Duration::from_millis(400 * attempt as u64)).await;
    }
    Err(last)
}

fn io_error(message: &str, err: std::io::Error) -> CommandError {
    CommandError::operational("io", format!("{message}：{err}"), "download")
}

fn hex(hasher: Sha256) -> String {
    hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    hash_file(path).map(hex)
}

fn hash_file(path: &Path) -> std::io::Result<Sha256> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher)
}

/// Hugging Face 会在响应头里给出大文件的 sha256，用它核对镜像站下载的内容
async fn official_sha256(candidates: Vec<String>) -> Option<String> {
    let url = candidates.into_iter().find(|url| url.starts_with("https://huggingface.co/"))?;
    let client = reqwest::Client::builder()
        .user_agent("AudioDesk")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .ok()?;
    let resp = client.head(url).send().await.ok()?;
    let tag = resp.headers().get("x-linked-etag")?.to_str().ok()?.trim_matches('"').to_ascii_lowercase();
    (tag.len() == 64 && tag.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(tag)
}

/// 返回 None 表示这些源都不支持分段，调用方改用单连接下载
pub async fn download(
    candidates: &[String],
    dest: &str,
    cancelled: &AtomicBool,
    progress: &(impl Fn(u64, u64) + Send),
) -> CmdResult<Option<u64>> {
    let digest = tokio::spawn(official_sha256(candidates.to_vec()));
    let digest = async move { digest.await.ok().flatten() };
    download_verified(candidates, dest, cancelled, progress, digest).await
}

async fn download_verified(
    candidates: &[String],
    dest: &str,
    cancelled: &AtomicBool,
    progress: &(impl Fn(u64, u64) + Send),
    digest: impl Future<Output = Option<String>>,
) -> CmdResult<Option<u64>> {
    let work = async {
        let client = reqwest::Client::builder()
            .user_agent("AudioDesk")
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| CommandError::fault("http_client", e.to_string(), "download"))?;
        let path = Path::new(dest);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        let tmp = path.with_extension("partial");
        let mut sources = rank_sources(&client, candidates).await;
        if sources.is_empty() {
            return Ok(None);
        }
        let mut digest = Some(digest);
        let mut expected: Option<String> = None;
        for retry in [false, true] {
            let total = sources[0].total;
            let actual = fetch_all(&client, &sources, &tmp, progress).await?;
            if let Some(pending) = digest.take() {
                expected = pending.await;
            }
            let Some(want) = expected.clone() else { return commit(&tmp, path, total).map(Some) };
            if actual == want {
                return commit(&tmp, path, total).map(Some);
            }
            std::fs::remove_file(&tmp).map_err(|e| io_error("无法清理校验失败的文件", e))?;
            // 可能是旧的半截文件或镜像内容过期：只用官方地址从头再来一次
            let official = candidates.last();
            if !retry && sources.iter().any(|source| Some(&source.url) == official) {
                sources.retain(|source| Some(&source.url) == official);
            }
        }
        Err(CommandError::operational("checksum", "下载的文件和官方校验值不一致，已删除，请重试", "download"))
    };
    let stop = async {
        while !cancelled.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::select! {
        biased;
        _ = stop => Err(CommandError::cancelled("download")),
        result = work => result,
    }
}

fn commit(tmp: &Path, path: &Path, total: u64) -> CmdResult<u64> {
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| io_error("无法替换旧下载文件", e))?;
    }
    std::fs::rename(tmp, path).map_err(|e| io_error("无法提交下载文件", e))?;
    Ok(total)
}

/// 下载剩余部分，返回整个文件的 sha256（边写边算，下完不用再等校验）
async fn fetch_all(
    client: &reqwest::Client,
    sources: &[Source],
    tmp: &Path,
    progress: &(impl Fn(u64, u64) + Send),
) -> CmdResult<String> {
    let total = sources[0].total;
    let mut resume = std::fs::metadata(tmp).map(|meta| meta.len()).unwrap_or(0);
    if resume > total {
        std::fs::remove_file(tmp).map_err(|e| io_error("无法清理旧的下载文件", e))?;
        resume = 0;
    }
    let mut hasher = if resume > 0 {
        let existing = tmp.to_path_buf();
        tokio::task::spawn_blocking(move || hash_file(&existing))
            .await
            .map_err(|e| CommandError::fault("hash", e.to_string(), "download"))?
            .map_err(|e| io_error("无法读取已下载的部分", e))?
    } else {
        Sha256::new()
    };
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(tmp)
        .map_err(|e| io_error("无法打开下载文件", e))?;
    let meter = Meter {
        resumed: resume,
        received: AtomicU64::new(resume),
        started: Instant::now(),
        permits: tokio::sync::Semaphore::new(CONNECTIONS),
    };
    let starts = (0..(total - resume).div_ceil(CHUNK)).map(|index| resume + index * CHUNK);
    // buffered 并行取、按顺序交出，写盘永远是接着末尾写
    let mut chunks = stream::iter(starts)
        .map(|start| fetch_chunk(client, sources, start, &meter))
        .buffered(READ_AHEAD);
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    loop {
        tokio::select! {
            chunk = chunks.next() => match chunk {
                Some(data) => {
                    let data = data?;
                    file.write_all(&data).map_err(|e| io_error("写入失败", e))?;
                    hasher.update(&data);
                }
                None => break,
            },
            _ = tick.tick() => progress(meter.received.load(Ordering::Relaxed), total),
        }
    }
    progress(total, total);
    Ok(hex(hasher))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct Server {
        url: String,
        starts: Arc<Mutex<Vec<u64>>>,
    }

    /// 支持 Range 的小服务器。`broken_after`：第几个请求之后一律返回 503；`delay_ms`：每个请求的延迟
    async fn serve(body: Arc<Vec<u8>>, broken_after: usize, delay_ms: u64) -> Server {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/model.gguf", listener.local_addr().unwrap());
        let starts = Arc::new(Mutex::new(Vec::new()));
        let log = starts.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { break };
                let (body, log) = (body.clone(), log.clone());
                tokio::spawn(async move {
                    let mut buffer = [0; 4096];
                    let read = socket.read(&mut buffer).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buffer[..read]).to_ascii_lowercase();
                    let Some(range) = request.split("range: bytes=").nth(1).and_then(|rest| rest.lines().next()) else { return };
                    let (start, end) = range.trim().split_once('-').unwrap();
                    let start: usize = start.parse().unwrap();
                    let end = end.parse::<usize>().unwrap().min(body.len() - 1);
                    let count = { let mut log = log.lock().unwrap(); log.push(start as u64); log.len() };
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    if count > broken_after {
                        let _ = socket.write_all(b"HTTP/1.1 503 Busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                        return;
                    }
                    let head = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{}\r\nConnection: close\r\n\r\n",
                        end - start + 1,
                        body.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&body[start..=end]).await;
                });
            }
        });
        Server { url, starts }
    }

    fn sample(len: usize) -> Arc<Vec<u8>> {
        Arc::new((0..len).map(|index| (index * 31 % 251) as u8).collect())
    }

    fn sha(data: &[u8]) -> String {
        hex(Sha256::new_with_prefix(data))
    }

    #[tokio::test]
    async fn uses_the_fastest_source_and_assembles_in_order() {
        let body = sample(CHUNK as usize * 10 + 123);
        let slow = serve(body.clone(), usize::MAX, 400).await;
        let fast = serve(body.clone(), usize::MAX, 0).await;
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("model.gguf");
        let want = sha(&body);
        let size = download_verified(
            &[slow.url.clone(), fast.url.clone()], &dest.display().to_string(), &AtomicBool::new(false), &|_, _| {}, async { Some(want) },
        ).await.unwrap();
        assert_eq!(size, Some(body.len() as u64));
        assert_eq!(std::fs::read(&dest).unwrap(), *body);
        assert!(!dest.with_extension("partial").exists());
        assert_eq!(slow.starts.lock().unwrap().len(), 1, "慢的源只应被测速一次");
    }

    #[tokio::test]
    async fn resumes_and_switches_source_when_one_breaks() {
        let body = sample(CHUNK as usize * 6);
        let breaks = serve(body.clone(), 3, 0).await;
        let backup = serve(body.clone(), usize::MAX, 150).await;
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("model.gguf");
        let have = CHUNK as usize + 50;
        std::fs::write(dest.with_extension("partial"), &body[..have]).unwrap();
        let want = sha(&body);
        download_verified(
            &[breaks.url.clone(), backup.url.clone()], &dest.display().to_string(), &AtomicBool::new(false), &|_, _| {}, async { Some(want) },
        ).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), *body);
        assert!(backup.starts.lock().unwrap().iter().skip(1).all(|start| *start >= have as u64), "续传不应重下已有部分");
        assert!(backup.starts.lock().unwrap().len() > 1);
    }

    #[tokio::test]
    async fn one_stuck_connection_does_not_hold_up_the_rest() {
        let body = sample(CHUNK as usize * 20);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/model.gguf", listener.local_addr().unwrap());
        let served = body.clone();
        let stuck = Arc::new(AtomicBool::new(false));
        let ranges = Arc::new(Mutex::new(Vec::new()));
        let log = ranges.clone();
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (body, stuck, log) = (served.clone(), stuck.clone(), log.clone());
                tokio::spawn(async move {
                    let mut buffer = [0; 4096];
                    let read = socket.read(&mut buffer).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buffer[..read]).to_ascii_lowercase();
                    let range = request.split("range: bytes=").nth(1).unwrap().lines().next().unwrap().trim().to_string();
                    let (start, end) = range.split_once('-').unwrap();
                    let (start, end): (usize, usize) = (start.parse().unwrap(), end.parse().unwrap());
                    log.lock().unwrap().push(start);
                    let head = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{}\r\nConnection: close\r\n\r\n",
                        end - start + 1, body.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    // 第二段的第一个连接只给 1000 字节就卡住
                    if start == CHUNK as usize && !stuck.swap(true, Ordering::SeqCst) {
                        let _ = socket.write_all(&body[start..start + 1000]).await;
                        std::future::pending::<()>().await;
                    }
                    let _ = socket.write_all(&body[start..=end]).await;
                });
            }
        });
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("model.gguf");
        let started = Instant::now();
        download_verified(&[url], &dest.display().to_string(), &AtomicBool::new(false), &|_, _| {}, async { None }).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), *body);
        assert!(started.elapsed() < Duration::from_secs(5), "卡住的连接应很快被换掉");
        let ranges = ranges.lock().unwrap();
        let retry = ranges.iter().position(|start| *start == CHUNK as usize + 1000).expect("应从已收到的位置接着取");
        assert_eq!(retry, ranges.len() - 1, "其余分段不应等待卡住的那一段");
    }

    #[tokio::test]
    async fn wrong_content_is_never_committed() {
        let good = sample(CHUNK as usize * 3);
        let mut bad = good.to_vec();
        bad[10] ^= 1;
        let mirror = serve(Arc::new(bad), usize::MAX, 0).await;
        let official = serve(good.clone(), usize::MAX, 200).await;
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("model.gguf");
        let want = sha(&good);
        // 镜像内容不对：自动改用官方地址
        download_verified(
            &[mirror.url.clone(), official.url.clone()], &dest.display().to_string(), &AtomicBool::new(false), &|_, _| {}, async { Some(want.clone()) },
        ).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), *good);
        // 只有坏的源：报错，不留下文件
        let other = root.path().join("other.gguf");
        let err = download_verified(
            &[mirror.url.clone()], &other.display().to_string(), &AtomicBool::new(false), &|_, _| {}, async { Some(want) },
        ).await.unwrap_err();
        assert_eq!(err.code, "checksum");
        assert!(!other.exists() && !other.with_extension("partial").exists());
    }

    #[tokio::test]
    async fn cancelling_keeps_a_resumable_prefix() {
        let body = sample(CHUNK as usize * 60);
        let server = serve(body.clone(), usize::MAX, 60).await;
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("model.gguf");
        let flag = Arc::new(AtomicBool::new(false));
        let cancel = flag.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(350)).await;
            cancel.store(true, Ordering::SeqCst);
        });
        let err = download_verified(
            &[server.url.clone()], &dest.display().to_string(), &flag, &|_, _| {}, async { None },
        ).await.unwrap_err();
        assert_eq!(err.category, "cancelled");
        let partial = std::fs::read(dest.with_extension("partial")).unwrap();
        assert!(!dest.exists() && partial.len() < body.len());
        assert_eq!(partial[..], body[..partial.len()]);
    }

    #[tokio::test]
    async fn servers_without_range_support_fall_back() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/a.zip", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = socket.read(&mut [0; 4096]).await;
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nfresh").await;
        });
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("a.zip").display().to_string();
        let result = download_verified(&[url], &dest, &AtomicBool::new(false), &|_, _| {}, async { None }).await;
        assert_eq!(result.unwrap(), None);
    }

    /// 真实网络测速：cargo test --lib live_source -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn live_source_ranking() {
        let url = "https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/main/MOSS-Transcribe-Diarize-GGUF/moss-transcribe-diarize-q8_0.gguf";
        let client = reqwest::Client::builder().user_agent("AudioDesk").connect_timeout(Duration::from_secs(10)).build().unwrap();
        for source in rank_sources(&client, &crate::mirrors::candidate_download_urls(url, true)).await {
            println!("{:>7.1} MB/s  {}", source.speed / 1e6, source.url);
        }
    }
}
