//! 对外 MCP（Model Context Protocol）服务：外部 agent（ZCode / Claude / Codex 等）
//! 通过本地 HTTP Streamable 传输调用 AudioDesk 的能力。
//! 协议层只做 JSON-RPC 分发；真正的工具执行通过事件桥接到前端任务系统，
//! 保证 MCP 提交的任务与界面手动提交的任务走同一个队列、同一份历史。

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use axum::extract::{ConnectInfo, Request};
use axum::middleware::{self, Next};
use std::net::{IpAddr, SocketAddr};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const SUPPORTED_PROTOCOL_VERSIONS: [&str; 3] = ["2024-11-05", "2025-03-26", "2025-06-18"];
/// 前端桥接超时：工具列表/调用通常毫秒级，留足余量应对首次模型目录扫描
const BRIDGE_TIMEOUT: Duration = Duration::from_secs(60);
const YUE2_GUIDE_URI: &str = "audiodesk://guides/yue2";
const SERVER_INSTRUCTIONS: &str = r#"AudioDesk 是本机音频创作服务。提交任务前先调用 app_status（或 get_engine_status）和 list_models：
- 若 audio.cpp 引擎尚未安装或服务未启动，可依次调用 get_engine_status(checkUpdate=true) → update_engine（配合 get_task 轮询完成）→ manage_engine(action="start_service") 全自动部署与控制；
- 若所需模型尚未下载，可直接调用 download_model（传 packageId 或 family）在后台自动下载并用 get_task 轮询进度，无需用户手动点界面；
- 若需要读取或更改设置页默认模型，可调用 get_default_models / set_default_model。
- 若用户没有外部大模型 API Key 但希望免费离线执行歌词/台词翻译与 AI 对话，可调用 get_local_llm_status / setup_local_llm(action="install") 自动部署内置轻量本地模型（Qwen2.5 / HY-MT1.5，闲置自动释放显存）。
音色库以「角色声音卡」管理，同一角色可同时拥有多国语种（如 zh/ja/en/ko）与多段语气（如 平静/温柔/生气）。
可用 list_voices 查看角色卡及各语种/语气段；用 add_voice 添加单段音频或 .adv 音色包；用 save_voice_card 新建或给已有角色追加多语种/多语气录音；用 update_voice（含原地编辑 updateTake、切代表段 promoteTake、删段 removeTake）/ delete_voice / export_voice_card（导出 .adv 音色包）维护与分享音色库。
需要凭空设计新声音时，调用 submit_voice_design（传 voiceDescription 与 text，可选 saveAsVoice 生成完自动入库）；需要配音时调用 submit_tts：默认用内置音色，传 voiceId（来自 list_voices）即用音色库里的声音克隆朗读，传 referenceAudio 则直接照着一段本地录音克隆。
单条台词中需要中途切换多种语气/停顿时，可使用双花括号指令 {{语气}}、{{默认}}、{{停顿 0.4s}}（例如 "{{慵懒}} 嗨，大家好，{{惊讶}} 啊！管理员！{{害羞}} 你好呀"），不会与模型原生标签如 [laugh]/(sigh)/<|laughter|> 冲突。
克隆前应确认用户有权使用该声音，不要冒充他人。把一段现成人声换成另一个音色用 submit_voice_conversion；文本对齐、说话人与语音活动分析用 submit_audio_align。
想让写歌模型学会某种曲风或嗓音时用 manage_lora_training（status → scan → label → start → adopt），训练独占显卡，开始前先征得用户同意。
创作音乐时，若使用 YuE2，应先调用 get_music_generation_guide，再调用 submit_music，并显式传 model=yue2。
YuE2 的风格描述应包含语言、主流派、情绪、主唱、主要乐器、BPM/速度和制作风格；歌词使用 [Intro]/[Verse]/[Pre-Chorus]/[Chorus]/[Bridge]/[Outro] 等段落标签。
YuE2 进阶工作流：纯音乐传 instrumental=true 时默认自动执行两阶段「先规划 ABC → Vocal 音符移至 Ins → 再渲染」抑制假人声；需精修和声/曲式时可先传 stopAfter="abc" 出谱，用 edit_music_score 校验/去和弦/移轨/比对不变量后再传 abc 重渲染；音频翻唱/器乐翻奏可用 transcribe_music_score（SheetSage2）或 submit_music(sourceAudio=..., keepHarmony=false)；如需挂载自定义风格/音色 LoRA，先调 list_loras 查询本地 .safetensors，再传给 submit_music 的 arLora/narLora 与强度。
YuE2 不支持精确 durationSec，时长主要由歌词结构和有效歌词行数决定；一分钟左右通常从 12-16 行有效歌词开始尝试。
download_model、submit_* 与 transcribe_music_score 返回 taskId 后必须用 get_task 轮询，直到 completed、failed 或 cancelled。不要把 queued 当作生成完成。"#;
const YUE2_GUIDE: &str = r#"# AudioDesk YuE2 音乐创作与编曲指南

## 推荐流程

1. 调用 `app_status` 确认服务正常。
2. 调用 `list_models`，参数 `operation=music`，确认 YuE2 主模型和 VAE 已安装（音频翻唱/转谱另需 `sheetsage2_orig`）。
3. 调用 `get_music_generation_guide`，传入目标风格、语言、是否纯音乐和大致时长。
4. 按场景选择路径：
   - **原创歌曲**：调用 `submit_music(model="yue2", cot="full", ...)`；如需精修和声/结构，可先设 `stopAfter="abc"` 拿到 `score.abc`，经 `edit_music_score` 校验与对比后再传 `abc` 渲染音频。
   - **高稳纯音乐**：调用 `submit_music(model="yue2", instrumental=true, ...)`，默认自动两阶段执行「YuE2 规划原始 ABC → 将 Vocal 旋律迁至 Ins 轨并保留和弦 → 空歌词渲染」，大幅减少假人声哼唱。
   - **跨风格翻唱 / 器乐翻奏**：调用 `transcribe_music_score`（或直接 `submit_music(sourceAudio=..., keepHarmony=false)`）用 SheetSage2 转谱并去和弦，再以 `cot="melody"` 自由重编伴奏；要同时保留原和声则设 `keepHarmony=true`（`cot="full"`）。
5. 使用返回的 `taskId` 调用 `get_task`，直到状态为 `completed` 或 `failed`。

## 风格描述

按“语言、主流派、情绪、主唱类型、主要乐器、速度、调性、制作风格”组织，使用简洁且不冲突的逗号标签。

示例：`Mandarin, cute kawaii pop, cheerful, sweet youthful female vocal, playful chiptune synths, glockenspiel, ukulele, bouncy bass, bright handclaps, 128 BPM, major key, polished production`

不要只写“可爱风”，也不要同时要求多个冲突流派、多个速度或多个主唱设定；修改 ABC 谱速 `Q:1/4=<BPM>` 时，同步更新 `style` 中的 BPM。

## 歌词结构与可唱性

使用 `[Intro]`、`[Verse]`、`[Pre-Chorus]`、`[Chorus]`、`[Bridge]`、`[Outro]`。每行只写一句；副歌应短、重复、易记，不要把编曲实现说明写进歌词。段落标签不计入有效歌词行数。翻唱/跨语种换词应结合旋律音符网格对齐重音、短音符辅音密度、长音元音与换气休止。

## 原生 ABC 方言硬规则（改谱必读）

- 严格两声部单旋律：`V: Vocal`（主唱旋律 + 承载全部引号和弦标注，休止时写 `"Am7"z16`）和 `V: Ins`（器乐主题/间奏/Solo，不能写成多音和弦伴奏）。
- 原生和弦仅限 15 种后缀：`major(无后缀), m, dim, aug, 7, maj7, m7, dim7, m7b5, sus4, sus2, 6, m6, 7sus4, m(maj7)` + 可选斜杠低音（如 `F#m7/C#`）。禁用 `Cmaj9`/`C13`/`A7alt` 等非原生符号（延伸和弦色度请写入 `style`）。
- 原生时值倍率仅限 `1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48`；长音中途换和弦须拆成连音（如 `"C"E16-"Am7"E16`）；同小节变音记号按音名跨八度生效；禁用三连音、倚音、叠音与 `w:` 歌词行。
- 改谱后务必调用 `edit_music_score(action="inspect" / "compare")` 校验语法与旋律不变量。

## 时长控制与音质稳定性

YuE2 不支持精确 `durationSec`，最终长度主要由歌词结构和有效歌词行数决定。AudioDesk 本机实测：14 行约 61.8 秒，26 行约 136.3 秒。建议从以下范围开始：短曲 8-10 行；一分钟左右 12-16 行；标准长度 17-21 行；长曲 22-28 行。模型仍可能产生偏差。

固定非负整数 `seed` 可提高复现性；高音质可把 `steps` 提升至 `24-32`；`guidanceScale` 默认 `full/melody=1.0`、`off=1.01`。`submit_music` 返回的 warnings 必须向用户说明。"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeResult {
    pub ok: bool,
    pub value: Option<Value>,
    pub error: Option<String>,
}

impl BridgeResult {
    fn err(message: impl Into<String>) -> Self {
        Self { ok: false, value: None, error: Some(message.into()) }
    }
}

/// 工具执行桥：真实实现发事件给前端；测试中用假实现注入。
pub trait Bridge: Clone + Send + Sync + 'static {
    fn perform(&self, op: &str, tool: &str, args: Value) -> impl std::future::Future<Output = BridgeResult> + Send;
}

type PendingMap = Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Value>>>>;

#[derive(Clone)]
pub struct AppBridge {
    app: AppHandle,
    pending: PendingMap,
    next_id: Arc<AtomicU64>,
}

impl Bridge for AppBridge {
    async fn perform(&self, op: &str, tool: &str, args: Value) -> BridgeResult {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let event = json!({ "id": id, "op": op, "tool": tool, "arguments": args });
        if self.app.emit("mcp-call", event).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return BridgeResult::err("无法向 AudioDesk 界面发送请求");
        }
        match tokio::time::timeout(BRIDGE_TIMEOUT, rx).await {
            Ok(Ok(value)) => serde_json::from_value::<BridgeResult>(value)
                .unwrap_or_else(|_| BridgeResult::err("界面返回了无法解析的结果")),
            _ => {
                self.pending.lock().unwrap().remove(&id);
                BridgeResult::err("AudioDesk 界面未在限定时间内响应，请确认软件窗口仍在运行")
            }
        }
    }
}

pub struct DispatchOutcome {
    /// None 表示通知（无需响应体）
    pub response: Option<Value>,
    /// initialize 应答时分配的会话 id
    pub session: Option<String>,
}

fn yue2_prompt(arguments: Option<&serde_json::Map<String, Value>>) -> String {
    let text = |name: &str, fallback: &str| {
        arguments
            .and_then(|args| args.get(name))
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| fallback.to_string())
    };
    format!(
        "请使用 AudioDesk 的 YuE2 创作一首原创音乐。主题：{}；目标风格：{}；演唱语言：{}；大致时长：{} 秒。先调用 get_music_generation_guide 获取结构建议，再按建议编写风格描述与结构化歌词，之后调用 submit_music，并用 get_task 等待完成。不要假设 durationSec 能精确限制 YuE2 时长。",
        text("theme", "轻松愉快的日常"),
        text("styleGoal", "cute kawaii pop"),
        text("language", "Mandarin"),
        text("targetDurationSec", "70"),
    )
}

/// 纯协议分发：initialize / ping / tools / prompts / resources，其余返回 -32601。
pub async fn dispatch<B: Bridge>(bridge: &B, body: &Value) -> DispatchOutcome {
    let Some(id) = body.get("id").cloned() else {
        // 通知（如 notifications/initialized）不产生响应
        return DispatchOutcome { response: None, session: None };
    };
    let method = body.get("method").and_then(Value::as_str).unwrap_or_default().to_string();
    let mut session = None;
    let response = match method.as_str() {
        "initialize" => {
            let requested = body
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(SUPPORTED_PROTOCOL_VERSIONS[2]);
            let version = SUPPORTED_PROTOCOL_VERSIONS
                .iter()
                .find(|v| **v == requested)
                .copied()
                .unwrap_or(SUPPORTED_PROTOCOL_VERSIONS[2]);
            session = Some(uuid::Uuid::new_v4().to_string());
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": version,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "prompts": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false }
                    },
                    "serverInfo": { "name": "audiodesk", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": SERVER_INSTRUCTIONS,
                },
            })
        }
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => {
            let r = bridge.perform("list", "", Value::Null).await;
            let tools = if r.ok { r.value.unwrap_or_else(|| Value::Array(vec![])) } else { Value::Array(vec![]) };
            json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": tools } })
        }
        "tools/call" => {
            let tool = body.pointer("/params/name").and_then(Value::as_str).unwrap_or_default().to_string();
            let args = body.pointer("/params/arguments").cloned().unwrap_or_else(|| json!({}));
            if tool.is_empty() {
                rpc_error(id, -32602, "缺少工具名称")
            } else {
                let r = bridge.perform("call", &tool, args).await;
                let text = if r.ok {
                    serde_json::to_string_pretty(&r.value.unwrap_or(Value::Null)).unwrap_or_else(|_| "null".into())
                } else {
                    format!("错误：{}", r.error.unwrap_or_else(|| "未知错误".into()))
                };
                json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": { "content": [{ "type": "text", "text": text }], "isError": !r.ok },
                })
            }
        }
        "prompts/list" => json!({
            "jsonrpc": "2.0", "id": id,
            "result": {
                "prompts": [{
                    "name": "create_yue2_song",
                    "title": "使用 YuE2 创作原创音乐",
                    "description": "根据主题、风格、语言和大致时长，指导 Agent 先规划再调用 AudioDesk 生成音乐。",
                    "arguments": [
                        { "name": "theme", "description": "歌曲主题", "required": true },
                        { "name": "styleGoal", "description": "目标风格，例如 cute kawaii pop", "required": false },
                        { "name": "language", "description": "演唱语言，例如 Mandarin", "required": false },
                        { "name": "targetDurationSec", "description": "大致目标时长，默认 70 秒", "required": false }
                    ]
                }]
            }
        }),
        "prompts/get" => {
            let name = body.pointer("/params/name").and_then(Value::as_str).unwrap_or_default();
            if name != "create_yue2_song" {
                rpc_error(id, -32602, &format!("未知 Prompt：{name}"))
            } else {
                let arguments = body.pointer("/params/arguments").and_then(Value::as_object);
                json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": {
                        "description": "使用 AudioDesk YuE2 完成一首可控的原创音乐",
                        "messages": [{
                            "role": "user",
                            "content": { "type": "text", "text": yue2_prompt(arguments) }
                        }]
                    }
                })
            }
        }
        "resources/list" => json!({
            "jsonrpc": "2.0", "id": id,
            "result": {
                "resources": [{
                    "uri": YUE2_GUIDE_URI,
                    "name": "AudioDesk YuE2 音乐创作指南",
                    "description": "YuE2 风格、歌词结构、时长控制、稳定性和 MCP 调用流程。",
                    "mimeType": "text/markdown"
                }]
            }
        }),
        "resources/read" => {
            let uri = body.pointer("/params/uri").and_then(Value::as_str).unwrap_or_default();
            if uri != YUE2_GUIDE_URI {
                rpc_error(id, -32602, &format!("未知资源：{uri}"))
            } else {
                json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": {
                        "contents": [{
                            "uri": YUE2_GUIDE_URI,
                            "mimeType": "text/markdown",
                            "text": YUE2_GUIDE
                        }]
                    }
                })
            }
        }
        other => rpc_error(id, -32601, &format!("未知方法：{other}")),
    };
    DispatchOutcome { response: Some(response), session }
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn cors_headers() -> HeaderMap {
    let mut map = HeaderMap::new();
    let insert = |map: &mut HeaderMap, name: &str, value: &'static str| {
        if let (Ok(n), Ok(v)) = (
            axum::http::HeaderName::from_bytes(name.as_bytes()),
            axum::http::HeaderValue::from_str(value),
        ) {
            map.insert(n, v);
        }
    };
    insert(&mut map, "access-control-allow-origin", "*");
    insert(&mut map, "access-control-allow-methods", "POST, GET, OPTIONS");
    insert(
        &mut map,
        "access-control-allow-headers",
        "content-type, authorization, mcp-session-id, mcp-protocol-version, last-event-id",
    );
    insert(&mut map, "access-control-expose-headers", "mcp-session-id");
    map
}

async fn handle_post<B: Bridge>(State(bridge): State<B>, bytes: Bytes) -> Response {
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return (
            StatusCode::BAD_REQUEST,
            cors_headers(),
            axum::Json(rpc_error(Value::Null, -32700, "请求体不是有效 JSON")),
        )
            .into_response();
    };
    let outcome = dispatch(&bridge, &body).await;
    let mut headers = cors_headers();
    if let Some(session) = outcome.session {
        if let Ok(v) = axum::http::HeaderValue::from_str(&session) {
            headers.insert(axum::http::HeaderName::from_static("mcp-session-id"), v);
        }
    }
    match outcome.response {
        None => (StatusCode::ACCEPTED, headers, "").into_response(),
        Some(value) => (StatusCode::OK, headers, axum::Json(value)).into_response(),
    }
}

async fn handle_options() -> Response {
    (StatusCode::NO_CONTENT, cors_headers(), "").into_response()
}

async fn handle_get() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        cors_headers(),
        "本服务不支持 GET 流，请使用 POST",
    )
        .into_response()
}

pub fn router<B: Bridge>(bridge: B) -> Router {
    Router::new()
        .route("/mcp", post(handle_post::<B>).get(handle_get).options(handle_options))
        .with_state(bridge)
}

/// 隧道使用独立随机路径；不进入局域网服务的 loopback 免密中间件。
pub fn private_router<B: Bridge>(bridge: B, path: &str) -> Router {
    Router::new()
        .route(path, post(handle_post::<B>).get(handle_get).options(handle_options))
        .layer(middleware::from_fn(|request: Request, next: Next| async move {
            if request.headers().contains_key("origin") {
                return (StatusCode::FORBIDDEN, "Browser origin is not allowed").into_response();
            }
            next.run(request).await
        }))
        .with_state(bridge)
}

/// 测试入口沿用真实服务器的访问校验。
#[cfg(test)]
pub async fn serve<B: Bridge>(bridge: B, listener: tokio::net::TcpListener) {
    serve_with_access(bridge, listener, String::new()).await;
}

async fn check_access(State(token): State<String>, request: Request, next: Next) -> Response {
    // Browser origins are not needed by MCP clients; reject cross-origin browser access.
    if request.headers().contains_key("origin") {
        return (StatusCode::FORBIDDEN, "Browser origin is not allowed").into_response();
    }
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>().map(|peer| peer.0);
    if !authorized_peer(peer, request.headers(), &token) {
        return (StatusCode::UNAUTHORIZED, "A valid MCP access token is required").into_response();
    }
    next.run(request).await
}

fn authorized_peer(peer: Option<SocketAddr>, headers: &HeaderMap, token: &str) -> bool {
    if peer.is_some_and(|peer| peer.ip().is_loopback()) { return true; }
    let supplied = headers.get("authorization").and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer ")).unwrap_or_default();
    !token.is_empty() && supplied == token
}

async fn serve_with_access<B: Bridge>(bridge: B, listener: tokio::net::TcpListener, token: String) {
    let app = router(bridge).layer(middleware::from_fn_with_state(token, check_access));
    let _ = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await;
}

#[derive(Default)]
struct McpServerHandle {
    task: Option<tauri::async_runtime::JoinHandle<()>>,
    running_port: Option<u16>,
    last_error: Option<String>,
    running_settings: Option<crate::settings::McpSettings>,
}

pub struct McpState {
    sync_gate: tokio::sync::Mutex<()>,
    bridge: Mutex<Option<AppBridge>>,
    pending: PendingMap,
    next_id: Arc<AtomicU64>,
    inner: Mutex<McpServerHandle>,
}

impl Default for McpState {
    fn default() -> Self {
        Self::new()
    }
}

impl McpState {
    pub fn new() -> Self {
        Self {
            sync_gate: tokio::sync::Mutex::new(()),
            bridge: Mutex::new(None),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: Arc::new(AtomicU64::new(1)),
            inner: Mutex::new(McpServerHandle::default()),
        }
    }

    /// setup 阶段注入应用句柄，之后才能启动服务器
    pub fn bind(&self, app: AppHandle) {
        let mut bridge = self.bridge.lock().unwrap();
        *bridge = Some(AppBridge { app, pending: self.pending.clone(), next_id: self.next_id.clone() });
    }

    /// 前端完成工具调用后回填结果；返回是否有对应的等待请求
    pub fn complete(&self, id: u64, result: Value) -> bool {
        if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
            tx.send(result).is_ok()
        } else {
            false
        }
    }

    pub fn status(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        json!({
            "running": inner.running_port.is_some(),
            "port": inner.running_port,
            "error": inner.last_error,
            "host": inner.running_settings.as_ref().map(|s| &s.host),
            "lanIp": detect_lan_ip(),
        })
    }

    pub fn running_bridge(&self) -> Option<AppBridge> {
        if self.inner.lock().unwrap().running_port.is_none() { return None; }
        self.bridge.lock().unwrap().clone()
    }

    fn stop_locked(inner: &mut McpServerHandle) {
        if let Some(task) = inner.task.take() {
            task.abort();
        }
        inner.running_port = None;
        inner.running_settings = None;
    }

    /// 按设置启停服务器：端口变化时重启。绑定失败记录错误并保持关闭。
    pub async fn sync(&self, app: &AppHandle, settings: &crate::settings::McpSettings) {
        let _sync = self.sync_gate.lock().await;
        if !settings.enabled {
            let changed = { self.inner.lock().unwrap().running_port.is_some() };
            if changed {
                Self::stop_locked(&mut self.inner.lock().unwrap());
                let _ = app.emit("mcp-status", self.status());
            }
            return;
        }
        {
            let inner = self.inner.lock().unwrap();
            if inner.running_settings.as_ref() == Some(settings) {
                return;
            }
        }
        let Some(bridge) = self.bridge.lock().unwrap().clone() else {
            return;
        };
        let host = settings.host.parse::<IpAddr>();
        if host.is_err() || settings.port == 0 || (host.as_ref().is_ok_and(|ip| !ip.is_loopback()) && settings.access_token.len() < 32) {
            let mut inner = self.inner.lock().unwrap();
            Self::stop_locked(&mut inner);
            inner.last_error = Some("请输入有效 IP 和端口；局域网访问需要至少 32 位访问密钥".into());
            drop(inner);
            let _ = app.emit("mcp-status", self.status());
            return;
        }
        // Stop the old socket first so a host-only change can reuse the same port.
        Self::stop_locked(&mut self.inner.lock().unwrap());
        let address = (host.unwrap(), settings.port);
        let mut bind = tokio::net::TcpListener::bind(address).await;
        for _ in 0..10 {
            if !bind.as_ref().is_err_and(|e| e.kind() == std::io::ErrorKind::AddrInUse) { break; }
            tokio::time::sleep(Duration::from_millis(25)).await;
            bind = tokio::net::TcpListener::bind(address).await;
        }
        let mut inner = self.inner.lock().unwrap();
        match bind {
            Ok(listener) => {
                Self::stop_locked(&mut inner);
                inner.last_error = None;
                inner.running_port = Some(settings.port);
                inner.running_settings = Some(settings.clone());
                let token = settings.access_token.clone();
                inner.task = Some(tauri::async_runtime::spawn(async move {
                    serve_with_access(bridge, listener, token).await;
                }));
            }
            Err(e) => {
                Self::stop_locked(&mut inner);
                inner.last_error = Some(format!("无法在 {}:{} 启动 MCP 服务：{e}", settings.host, settings.port));
            }
        }
        drop(inner);
        let _ = app.emit("mcp-status", self.status());
    }
}

fn detect_lan_ip() -> Option<String> {
    for target in ["8.8.8.8:80", "1.1.1.1:80", "192.168.1.1:80", "10.0.0.1:80", "172.16.0.1:80"] {
        if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(addr) = sock.local_addr() {
                    let ip = addr.ip();
                    if ip.is_ipv4() && !ip.is_loopback() && !ip.is_unspecified() {
                        return Some(ip.to_string());
                    }
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn remote_clients_require_bearer_token_and_old_settings_still_load() {
        let old: crate::settings::McpSettings = serde_json::from_value(json!({"enabled":true,"port":8788})).unwrap();
        assert_eq!(old.host, "127.0.0.1");
        let remote = Some("192.168.50.20:1234".parse().unwrap());
        let mut headers = HeaderMap::new();
        assert!(!authorized_peer(remote, &headers, "secret"));
        headers.insert("authorization", "Bearer wrong".parse().unwrap());
        assert!(!authorized_peer(remote, &headers, "secret"));
        headers.insert("authorization", "Bearer secret".parse().unwrap());
        assert!(authorized_peer(remote, &headers, "secret"));
        assert!(!authorized_peer(remote, &headers, ""));
        assert!(authorized_peer(Some("127.0.0.1:1234".parse().unwrap()), &HeaderMap::new(), ""));
    }

    #[derive(Clone, Default)]
    struct FakeBridge {
        calls: Arc<AtomicUsize>,
    }

    impl Bridge for FakeBridge {
        async fn perform(&self, op: &str, tool: &str, _args: Value) -> BridgeResult {
            self.calls.fetch_add(1, Ordering::Relaxed);
            match (op, tool) {
                ("list", _) => BridgeResult {
                    ok: true,
                    value: Some(json!([{ "name": "app_status", "description": "查询状态", "inputSchema": { "type": "object" } }])),
                    error: None,
                },
                ("call", "app_status") => BridgeResult { ok: true, value: Some(json!({ "healthy": true })), error: None },
                ("call", "boom") => BridgeResult::err("引擎未就绪"),
                _ => BridgeResult::err("未知工具"),
            }
        }
    }

    #[tokio::test]
    async fn initialize_negotiates_protocol_and_returns_session() {
        let bridge = FakeBridge::default();
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2025-03-26", "capabilities": {} } });
        let outcome = dispatch(&bridge, &body).await;
        let response = outcome.response.unwrap();
        assert_eq!(response["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(response["result"]["serverInfo"]["name"], "audiodesk");
        assert!(response["result"]["instructions"].as_str().unwrap().contains("YuE2"));
        assert_eq!(response["result"]["capabilities"]["prompts"]["listChanged"], false);
        assert_eq!(response["result"]["capabilities"]["resources"]["subscribe"], false);
        assert!(outcome.session.is_some());
    }

    #[tokio::test]
    async fn unknown_protocol_version_falls_back() {
        let bridge = FakeBridge::default();
        let body = json!({ "jsonrpc": "2.0", "id": 2, "method": "initialize",
            "params": { "protocolVersion": "1999-01-01" } });
        let outcome = dispatch(&bridge, &body).await;
        assert_eq!(outcome.response.unwrap()["result"]["protocolVersion"], "2025-06-18");
    }

    #[tokio::test]
    async fn notifications_have_no_response() {
        let bridge = FakeBridge::default();
        let body = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        let outcome = dispatch(&bridge, &body).await;
        assert!(outcome.response.is_none());
    }

    #[tokio::test]
    async fn tools_list_comes_from_bridge() {
        let bridge = FakeBridge::default();
        let body = json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" });
        let response = dispatch(&bridge, &body).await.response.unwrap();
        assert_eq!(response["result"]["tools"][0]["name"], "app_status");
    }

    #[tokio::test]
    async fn tools_call_success_and_error_shapes() {
        let bridge = FakeBridge::default();
        let ok = dispatch(&bridge, &json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call",
            "params": { "name": "app_status", "arguments": {} } }))
        .await
        .response
        .unwrap();
        assert_eq!(ok["result"]["isError"], false);
        assert_eq!(ok["result"]["content"][0]["type"], "text");
        assert!(ok["result"]["content"][0]["text"].as_str().unwrap().contains("healthy"));

        let bad = dispatch(&bridge, &json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call",
            "params": { "name": "boom", "arguments": {} } }))
        .await
        .response
        .unwrap();
        assert_eq!(bad["result"]["isError"], true);
        assert!(bad["result"]["content"][0]["text"].as_str().unwrap().contains("引擎未就绪"));
    }

    #[tokio::test]
    async fn unknown_method_returns_32601() {
        let bridge = FakeBridge::default();
        let response = dispatch(&bridge, &json!({ "jsonrpc": "2.0", "id": 6, "method": "audio/unknown" }))
            .await
            .response
            .unwrap();
        assert_eq!(response["error"]["code"], -32601);
    }

    #[tokio::test]
    async fn exposes_yue2_prompt_and_guide_resource() {
        let bridge = FakeBridge::default();
        let prompts = dispatch(&bridge, &json!({ "jsonrpc": "2.0", "id": 7, "method": "prompts/list" }))
            .await
            .response
            .unwrap();
        assert_eq!(prompts["result"]["prompts"][0]["name"], "create_yue2_song");

        let prompt = dispatch(&bridge, &json!({
            "jsonrpc": "2.0", "id": 8, "method": "prompts/get",
            "params": { "name": "create_yue2_song", "arguments": { "theme": "夏日", "targetDurationSec": "70" } }
        }))
        .await
        .response
        .unwrap();
        assert!(prompt["result"]["messages"][0]["content"]["text"].as_str().unwrap().contains("夏日"));

        let resources = dispatch(&bridge, &json!({ "jsonrpc": "2.0", "id": 9, "method": "resources/list" }))
            .await
            .response
            .unwrap();
        assert_eq!(resources["result"]["resources"][0]["uri"], YUE2_GUIDE_URI);

        let guide = dispatch(&bridge, &json!({
            "jsonrpc": "2.0", "id": 10, "method": "resources/read", "params": { "uri": YUE2_GUIDE_URI }
        }))
        .await
        .response
        .unwrap();
        assert!(guide["result"]["contents"][0]["text"].as_str().unwrap().contains("14 行约 61.8 秒"));
    }

    #[tokio::test]
    async fn http_remote_access_checks_token_before_dispatch() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let bridge = FakeBridge::default();
        let calls = bridge.calls.clone();
        // Model a non-loopback peer at the HTTP layer without depending on a NIC in CI.
        let app = router(bridge)
            .layer(middleware::from_fn_with_state("test-access-token".to_owned(), check_access))
            .layer(axum::Extension(ConnectInfo("192.168.50.20:1234".parse::<SocketAddr>().unwrap())));
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://127.0.0.1:{port}/mcp");
        let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        for token in [None, Some("wrong-token")] {
            let mut request = client.post(&url).header("x-forwarded-for", "127.0.0.1").json(&body);
            if let Some(token) = token { request = request.bearer_auth(token); }
            assert_eq!(request.send().await.unwrap().status(), StatusCode::UNAUTHORIZED);
        }
        assert_eq!(calls.load(Ordering::Relaxed), 0);
        let response = client.post(&url).bearer_auth("test-access-token").json(&body).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.json::<Value>().await.unwrap()["result"]["tools"][0]["name"], "app_status");
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        task.abort();
    }

    #[tokio::test]
    async fn http_endpoint_serves_initialize() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let bridge = FakeBridge::default();
        tauri::async_runtime::spawn(serve(bridge, listener));

        let client = reqwest::Client::new();
        let resp = client
            .post(format!("http://127.0.0.1:{port}/mcp"))
            .header("accept", "application/json, text/event-stream")
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": { "protocolVersion": "2025-06-18" } }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        assert!(resp.headers().contains_key("mcp-session-id"));
        assert!(resp.headers().get("access-control-allow-origin").is_some());
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["result"]["protocolVersion"], "2025-06-18");
        let rejected = client.post(format!("http://127.0.0.1:{port}/mcp"))
            .header("origin", "http://untrusted.example")
            .json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}))
            .send().await.unwrap();
        assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn tunnel_entry_requires_private_path_even_from_loopback() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let bridge = FakeBridge::default();
        let calls = bridge.calls.clone();
        let app = private_router(bridge, "/mcp/private-test-token");
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        for path in ["/mcp", "/mcp/wrong", "/", "/mcp/private-test-token/extra"] {
            let response = client.post(format!("http://127.0.0.1:{port}{path}"))
                .header("x-forwarded-for", "127.0.0.1").json(&body).send().await.unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        }
        assert_eq!(calls.load(Ordering::Relaxed), 0);
        let url = format!("http://127.0.0.1:{port}/mcp/private-test-token");
        let rejected = client.post(&url).header("origin", "https://untrusted.example").json(&body).send().await.unwrap();
        assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
        assert_eq!(calls.load(Ordering::Relaxed), 0);
        let response = client.post(&url).json(&body).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        task.abort();
        let _ = task.await;
        assert!(client.post(&url).json(&body).send().await.is_err());
    }
}
