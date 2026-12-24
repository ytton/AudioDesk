import { AppError, native, onEvent } from "./native";
import type { AiSettings, Settings } from "./types";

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

export function isLocalBaseUrl(baseUrl: string | undefined): boolean {
  const raw = (baseUrl ?? "").trim().toLowerCase();
  if (!raw) return false;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(raw);
}

export function aiExternalReady(ai: AiSettings | undefined): boolean {
  if (!ai?.baseUrl?.trim() || !ai?.model?.trim()) return false;
  return Boolean(ai.apiKey?.trim() || isLocalBaseUrl(ai.baseUrl));
}

export function aiChatReady(ai: AiSettings | undefined, localReady = false): boolean {
  const mode = ai?.providerMode ?? "auto";
  if (mode === "local") return localReady;
  if (mode === "external") return aiExternalReady(ai);
  return aiExternalReady(ai) || localReady;
}

/**
 * 解析当前应使用的文本/翻译 AI 接口：
 * - 若外部/本机 Ollama 已配置且非强制仅本地，直接返回原配置；
 * - 否则自动按需拉起内置本地 llama-server，实现零 API 费用运行。
 */
export async function resolveEffectiveAi(settings: Settings): Promise<AiSettings> {
  const ai = settings.ai;
  const mode = ai?.providerMode ?? "auto";
  if (mode !== "local" && aiExternalReady(ai)) {
    return ai;
  }
  if (mode === "external") {
    throw new AppError({
      category: "operational",
      code: "ai_not_configured",
      message: "还没有配置外部大模型：请到 设置 → AI 助手 填写接口地址与模型名，或切换为「自动 / 本地模型」。",
      operation: "chatComplete",
    });
  }
  const statusFn = typeof native.localLlmStatus === "function" ? native.localLlmStatus : null;
  const ensureFn = typeof native.ensureLocalLlmRunning === "function" ? native.ensureLocalLlmRunning : null;
  if (!statusFn || !ensureFn) {
    throw new AppError({
      category: "operational",
      code: "ai_not_configured",
      message: "还没有配置大模型：请到 设置 → AI 助手 一键安装内置本地模型，或填写外部/本机 Ollama 接口。",
      operation: "chatComplete",
    });
  }
  const st = await statusFn().catch(() => null);
  if (!st?.ready) {
    throw new AppError({
      category: "operational",
      code: "ai_not_configured",
      message: "还没有可用的文本大模型：请到 设置 → AI 助手 点击「一键安装本地模型」（零费用），或填写外部 API。",
      operation: "chatComplete",
    });
  }
  const endpoint = await ensureFn();
  return {
    ...ai,
    baseUrl: endpoint.baseUrl,
    apiKey: endpoint.apiKey,
    model: endpoint.model,
    maxContextTokens: endpoint.contextTokens || ai.maxContextTokens,
    reasoningLevel: "none",
  };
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
  background = false,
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
      background,
    });
    const deadline = Date.now() + timeoutMs;
    const guard = new Promise<never>((_, reject) => {
      const tick = () => {
        if (finished) return;
        if (signal?.cancelled()) {
          if (!background) void native.aiChatCancel().catch(() => undefined);
          reject(new AppError({
            category: "cancelled",
            code: "cancelled",
            message: "已取消大模型分析",
            operation: "chatComplete",
          }));
          return;
        }
        if (Date.now() > deadline) {
          if (!background) void native.aiChatCancel().catch(() => undefined);
          reject(new AppError({
            category: "operational",
            code: "ai_timeout",
            message: `大模型分析超时（${Math.round(timeoutMs / 60_000)} 分钟），可以换一个更快的模型再试`,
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
