import { AppError, native, onEvent } from "./native";
import type { AiSettings } from "./types";

interface AiChatEvent {
  requestId: string;
  delta?: string | null;
  reasoning?: string | null;
  ok?: boolean;
  error?: string | null;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export function aiChatReady(ai: AiSettings | undefined): boolean {
  return Boolean(ai?.baseUrl?.trim() && ai?.apiKey?.trim() && ai?.model?.trim());
}

/**
 * 一次性的大模型调用（只要最终文本，不要工具）。
 * 复用设置页里的 OpenAI 兼容配置，流式事件里把 delta 拼起来。
 */
export async function chatComplete(
  ai: AiSettings,
  messages: ChatMessage[],
  signal?: { cancelled: () => boolean },
  timeoutMs = 180_000,
): Promise<string> {
  if (!aiChatReady(ai)) {
    throw new AppError({
      category: "operational",
      code: "ai_not_configured",
      message: "还没有配置大模型：请到 设置 → AI 填写接口地址、密钥和模型名",
      operation: "chatComplete",
    });
  }
  const requestId = `musicmap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let text = "";
  let finished = false;
  let resolveDone: ((event: AiChatEvent) => void) | null = null;
  const donePromise = new Promise<AiChatEvent>((resolve) => {
    resolveDone = resolve;
  });
  const unDelta = await onEvent<AiChatEvent>("ai-chat-delta", (event) => {
    if (event.requestId === requestId) text += event.delta ?? "";
  });
  const unDone = await onEvent<AiChatEvent>("ai-chat-done", (event) => {
    if (event.requestId === requestId) resolveDone?.(event);
  });

  try {
    await native.aiChat({
      requestId,
      baseUrl: ai.baseUrl,
      apiKey: ai.apiKey,
      model: ai.model,
      messages: messages.map((message) => ({ role: message.role, content: message.content })),
      maxOutput: Math.max(1024, Math.min(ai.maxOutputTokens || 4096, 8192)),
      reasoningLevel: ai.reasoningLevel || "none",
      reasoningParam: ai.reasoningParam || "effort",
    });
    const deadline = Date.now() + timeoutMs;
    const guard = new Promise<never>((_, reject) => {
      const tick = () => {
        if (finished) return;
        if (signal?.cancelled()) {
          void native.aiChatCancel().catch(() => undefined);
          reject(new AppError({
            category: "cancelled",
            code: "cancelled",
            message: "已取消大模型分析",
            operation: "chatComplete",
          }));
          return;
        }
        if (Date.now() > deadline) {
          void native.aiChatCancel().catch(() => undefined);
          reject(new AppError({
            category: "operational",
            code: "ai_timeout",
            message: "大模型分析超时（3 分钟），可以换一个更快的模型再试",
            operation: "chatComplete",
          }));
          return;
        }
        setTimeout(tick, 150);
      };
      tick();
    });
    const event = await Promise.race([donePromise, guard]);
    if (event.ok === false) {
      throw new AppError({
        category: "operational",
        code: "ai_failed",
        message: event.error || "大模型请求失败",
        operation: "chatComplete",
      });
    }
    return text;
  } finally {
    finished = true;
    unDelta();
    unDone();
  }
}
