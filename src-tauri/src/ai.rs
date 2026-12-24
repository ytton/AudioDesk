use crate::error::{CmdResult, CommandError};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub model_count: usize,
    pub model_available: Option<bool>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatMessage {
    pub role: String,
    pub content: Value,
    /// 工具调用消息（assistant 发起）附带的 tool_calls 数组，原样透传给上游
    #[serde(default, rename = "tool_calls", skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Value>,
    /// 工具结果消息（role=tool）对应的调用 id，原样透传给上游
    #[serde(default, rename = "tool_call_id", skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatRequest {
    pub request_id: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub messages: Vec<AiChatMessage>,
    pub max_output: u64,
    pub reasoning_level: String,
    pub reasoning_param: String,
    /// OpenAI 兼容的 tools 定义（JSON Schema），None 表示不启用工具
    pub tools: Option<Value>,
    /// 软件自己在后台发起的请求：不打断用户正在进行的对话，也不受其取消影响
    #[serde(default)]
    pub background: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatEvent {
    pub request_id: String,
    pub delta: Option<String>,
    pub reasoning: Option<String>,
    pub ok: bool,
    pub error: Option<String>,
    /// 本轮流式响应中模型请求的工具调用（仅在 done 事件携带）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Value>,
}

fn join_url(base: &str, path: &str) -> String {
    format!("{}/{}", base.trim_end_matches('/'), path)
}

fn client(timeout: Duration) -> CmdResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| CommandError::operational("network", format!("无法创建网络客户端：{e}"), "ai_client"))
}

async fn get_models(base_url: &str, api_key: &str) -> CmdResult<Vec<String>> {
    let client = client(Duration::from_secs(30))?;
    let mut req = client.get(join_url(base_url, "models"));
    if !api_key.trim().is_empty() {
        req = req.bearer_auth(api_key.trim());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| CommandError::operational("network", format!("请求失败：{e}"), "ai_models"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(CommandError::operational(
            "upstream",
            upstream_error(status.as_u16(), &text),
            "ai_models",
        ));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|e| CommandError::operational("parse", format!("响应不是有效 JSON：{e}"), "ai_models"))?;
    let mut ids: Vec<String> = value
        .get("data")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(Value::as_str).map(String::from))
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() {
        return Err(CommandError::operational(
            "parse",
            "上游未返回任何模型（data 数组为空）",
            "ai_models",
        ));
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}

pub async fn fetch_models(base_url: String, api_key: String) -> CmdResult<Vec<String>> {
    get_models(&base_url, &api_key).await
}

pub async fn test_connection(
    base_url: String,
    api_key: String,
    model: Option<String>,
) -> CmdResult<AiTestResult> {
    let start = Instant::now();
    let ids = get_models(&base_url, &api_key).await?;
    let model_available = model.as_ref().map(|m| ids.contains(m));
    let mut message = format!("连接成功：{} 个模型，延迟 {}ms", ids.len(), start.elapsed().as_millis());
    if model_available == Some(false) {
        message.push_str("；注意：列表中未找到所选模型");
    }
    Ok(AiTestResult {
        ok: true,
        latency_ms: start.elapsed().as_millis() as u64,
        model_count: ids.len(),
        model_available,
        message,
    })
}

fn emit(app: &AppHandle, name: &str, event: AiChatEvent) {
    let _ = app.emit(name, event);
}

/// 流式 tool_calls 分片累积：每个分片带 index，arguments 增量拼接
#[derive(Default, Clone)]
struct ToolCallAcc {
    id: String,
    name: String,
    arguments: String,
}

fn accumulate_tool_calls(acc: &mut Vec<ToolCallAcc>, delta: &Value) {
    let Some(list) = delta.get("tool_calls").and_then(Value::as_array) else {
        return;
    };
    for frag in list {
        let index = frag.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
        while acc.len() <= index {
            acc.push(ToolCallAcc::default());
        }
        if let Some(id) = frag.get("id").and_then(Value::as_str) {
            if !id.is_empty() {
                acc[index].id = id.to_string();
            }
        }
        if let Some(name) = frag.pointer("/function/name").and_then(Value::as_str) {
            if !name.is_empty() {
                acc[index].name = name.to_string();
            }
        }
        if let Some(args) = frag.pointer("/function/arguments").and_then(Value::as_str) {
            acc[index].arguments.push_str(args);
        }
    }
}

fn tool_calls_value(acc: &[ToolCallAcc]) -> Option<Value> {
    let calls: Vec<Value> = acc
        .iter()
        .filter(|c| !c.name.is_empty())
        .map(|c| {
            json!({
                "id": if c.id.is_empty() { format!("call_{}", uuid::Uuid::new_v4()) } else { c.id.clone() },
                "type": "function",
                "function": { "name": c.name, "arguments": c.arguments },
            })
        })
        .collect();
    (!calls.is_empty()).then(|| Value::Array(calls))
}

/// 按所选参数格式把推理等级映射为附加请求字段；不同厂商的推理控制参数不一致
fn reasoning_fields(level: &str, param: &str) -> Option<Value> {
    match param {
        "thinking" => match level {
            "none" | "" => None,
            "off" => Some(json!({ "enable_thinking": false })),
            _ => Some(json!({ "enable_thinking": true })),
        },
        "budget" => match level {
            "low" => Some(json!({ "thinking": { "type": "enabled", "budget_tokens": 1024 } })),
            "medium" => Some(json!({ "thinking": { "type": "enabled", "budget_tokens": 4096 } })),
            "high" => Some(json!({ "thinking": { "type": "enabled", "budget_tokens": 16384 } })),
            _ => None,
        },
        _ => match level {
            "low" | "medium" | "high" => Some(json!({ "reasoning_effort": level })),
            _ => None,
        },
    }
}

pub async fn chat_stream(
    app: AppHandle,
    cancel: Arc<AtomicBool>,
    req: AiChatRequest,
) -> CmdResult<()> {
    let request_id = req.request_id.clone();
    let done = |ok: bool, error: Option<String>, tool_calls: Option<Value>| {
        emit(
            &app,
            "ai-chat-done",
            AiChatEvent {
                request_id: request_id.clone(),
                delta: None,
                reasoning: None,
                ok,
                error,
                tool_calls,
            },
        );
    };

    let mut body = json!({
        "model": req.model,
        "messages": req.messages,
        "stream": true,
        "max_tokens": req.max_output.clamp(1, 1_048_576),
    });
    if let Some(target) = body.as_object_mut() {
        if let Some(tools) = req.tools.as_ref().and_then(Value::as_array) {
            if !tools.is_empty() {
                target.insert("tools".into(), Value::Array(tools.clone()));
                // 让模型自主决定是否调用工具
                target.insert("tool_choice".into(), json!("auto"));
            }
        }
    }
    if let (Some(target), Some(source)) = (
        body.as_object_mut(),
        reasoning_fields(&req.reasoning_level, &req.reasoning_param).as_ref().and_then(Value::as_object),
    ) {
        for (key, value) in source {
            target.insert(key.clone(), value.clone());
        }
    }
    let client = client(Duration::from_secs(300))?;
    let mut http_req = client.post(join_url(&req.base_url, "chat/completions")).json(&body);
    if !req.api_key.trim().is_empty() {
        http_req = http_req.bearer_auth(req.api_key.trim());
    }
    let resp = http_req
        .send()
        .await
        .map_err(|e| {
            done(false, Some(format!("请求失败：{e}")), None);
            CommandError::operational("network", format!("请求失败：{e}"), "ai_chat")
        })?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let message = upstream_error(status.as_u16(), &text);
        done(false, Some(message.clone()), None);
        return Err(CommandError::operational(
            "upstream",
            message,
            "ai_chat",
        ));
    }

    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut tool_acc: Vec<ToolCallAcc> = Vec::new();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::Relaxed) {
            done(false, Some("已取消".into()), None);
            return Err(CommandError::cancelled("ai_chat"));
        }
        let bytes = chunk.map_err(|e| {
            done(false, Some(format!("读取响应失败：{e}")), None);
            CommandError::operational("network", format!("读取响应失败：{e}"), "ai_chat")
        })?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(pos) = buf.find('\n') {
            let line: String = buf.drain(..=pos).collect();
            let line = line.trim();
            if line.is_empty() || line.starts_with(':') {
                continue;
            }
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data == "[DONE]" {
                done(true, None, tool_calls_value(&tool_acc));
                return Ok(());
            }
            let Ok(value) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            let delta = value.pointer("/choices/0/delta").cloned().unwrap_or(Value::Null);
            let content = delta.get("content").and_then(Value::as_str).map(String::from);
            let reasoning = delta
                .get("reasoning_content")
                .or_else(|| delta.get("reasoning"))
                .and_then(Value::as_str)
                .map(String::from);
            accumulate_tool_calls(&mut tool_acc, &delta);
            if content.is_some() || reasoning.is_some() {
                emit(
                    &app,
                    "ai-chat-delta",
                    AiChatEvent {
                        request_id: request_id.clone(),
                        delta: content,
                        reasoning,
                        ok: true,
                        error: None,
                        tool_calls: None,
                    },
                );
            }
        }
    }
    // 流结束但没有 [DONE]，同样视为完成
    done(true, None, tool_calls_value(&tool_acc));
    Ok(())
}

/// 从接口的错误响应里取出可读的说明，不把整段 JSON 甩给用户
fn upstream_error(status: u16, body: &str) -> String {
    let parsed = serde_json::from_str::<Value>(body).ok();
    let error = parsed.as_ref().and_then(|value| value.get("error"));
    let message = error
        .and_then(|error| error.get("message").and_then(Value::as_str).or_else(|| error.as_str()))
        .or_else(|| parsed.as_ref().and_then(|value| value.get("message")).and_then(Value::as_str))
        .unwrap_or(body)
        .trim();
    let lower = body.to_ascii_lowercase();
    if lower.contains("exceed_context_size") || lower.contains("context_length_exceeded") || lower.contains("maximum context length") {
        return "对话内容超过了模型的上下文长度。请点右上角「新对话」后重试。".into();
    }
    if message.is_empty() {
        return format!("模型接口返回 {status}");
    }
    format!("模型接口返回 {status}：{}", message.chars().take(300).collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upstream_errors_are_readable() {
        let context = r#"{"error":{"code":400,"message":"request (8123 tokens) exceeds the available context size (4096 tokens), try increasing it","type":"exceed_context_size_error"}}"#;
        assert!(upstream_error(400, context).starts_with("对话内容超过了模型的上下文长度"));
        assert_eq!(upstream_error(401, r#"{"error":{"message":"Invalid key"}}"#), "模型接口返回 401：Invalid key");
        assert_eq!(upstream_error(404, r#"{"error":"model not found"}"#), "模型接口返回 404：model not found");
        assert_eq!(upstream_error(502, "<html>bad gateway</html>"), "模型接口返回 502：<html>bad gateway</html>");
        assert_eq!(upstream_error(500, ""), "模型接口返回 500");
    }

    #[test]
    fn reasoning_effort_mapping() {
        assert_eq!(reasoning_fields("low", "effort"), Some(json!({ "reasoning_effort": "low" })));
        assert_eq!(reasoning_fields("high", "effort"), Some(json!({ "reasoning_effort": "high" })));
        assert_eq!(reasoning_fields("none", "effort"), None);
        assert_eq!(reasoning_fields("off", "effort"), None);
    }

    #[test]
    fn enable_thinking_mapping() {
        assert_eq!(reasoning_fields("low", "thinking"), Some(json!({ "enable_thinking": true })));
        assert_eq!(reasoning_fields("off", "thinking"), Some(json!({ "enable_thinking": false })));
        assert_eq!(reasoning_fields("none", "thinking"), None);
    }

    #[test]
    fn thinking_budget_mapping() {
        assert_eq!(
            reasoning_fields("medium", "budget"),
            Some(json!({ "thinking": { "type": "enabled", "budget_tokens": 4096 } }))
        );
        assert_eq!(reasoning_fields("off", "budget"), None);
        assert_eq!(reasoning_fields("none", "budget"), None);
    }

    #[test]
    fn tool_call_fragments_merge_by_index() {
        let mut acc: Vec<ToolCallAcc> = Vec::new();
        accumulate_tool_calls(
            &mut acc,
            &json!({ "tool_calls": [
                { "index": 0, "id": "call_a", "function": { "name": "submit_tts", "arguments": "{\"te" } },
                { "index": 1, "id": "call_b", "function": { "name": "get_task", "arguments": "{" } },
            ]}),
        );
        accumulate_tool_calls(
            &mut acc,
            &json!({ "tool_calls": [
                { "index": 0, "function": { "arguments": "xt\":\"你好\"}" } },
                { "index": 1, "function": { "arguments": "}" } },
            ]}),
        );
        let value = tool_calls_value(&acc).unwrap();
        let arr = value.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["id"], "call_a");
        assert_eq!(arr[0]["function"]["name"], "submit_tts");
        assert_eq!(arr[0]["function"]["arguments"], "{\"text\":\"你好\"}");
        assert_eq!(arr[1]["function"]["arguments"], "{}");
    }

    #[test]
    fn empty_tool_accumulator_yields_none() {
        let mut acc: Vec<ToolCallAcc> = Vec::new();
        accumulate_tool_calls(
            &mut acc,
            &json!({ "tool_calls": [{ "index": 0, "function": { "arguments": "{}" } }] }),
        );
        // 没有 name 的分片（例如尚未流到名称）不应产生工具调用
        assert!(tool_calls_value(&acc).is_none());
        assert!(tool_calls_value(&[]).is_none());
    }
}
