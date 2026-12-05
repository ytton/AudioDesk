/**
 * AI 聊天会话存储：模块级状态 + localStorage 持久化。
 * 面板开合（组件卸载重挂）不丢内容；重启软件后可恢复最近的纯文本对话。
 */

export interface ToolCall {
  id: string;
  name: string;
  args: string;
}

export interface ToolRun {
  callId: string;
  name: string;
  status: "running" | "done" | "error";
  args: string;
  result: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  image?: string;
  error?: boolean;
  toolCalls?: ToolCall[];
  toolRuns?: ToolRun[];
}

const KEY = "audiodesk.chatHistory.v1";
const MAX_PERSISTED = 100;

/** 持久化前清理：去掉体积大的图片数据、丢弃空白占位、截断到最近 N 条 */
export function sanitizeForPersist(list: ChatMessage[]): ChatMessage[] {
  return list
    .filter((m) => m.role === "user" || m.content || m.reasoning || m.toolCalls?.length)
    .slice(-MAX_PERSISTED)
    .map((m) => ({ ...m, image: undefined }));
}

/** 恢复时把中断的工具执行标记为失败，避免永远显示“执行中” */
function revive(list: ChatMessage[]): ChatMessage[] {
  return list.map((m) =>
    m.toolRuns?.some((r) => r.status === "running")
      ? {
          ...m,
          toolRuns: m.toolRuns.map((r) =>
            r.status === "running" ? { ...r, status: "error" as const, result: r.result || "会话中断" } : r,
          ),
        }
      : m,
  );
}

function load(): ChatMessage[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ChatMessage[];
    if (!Array.isArray(parsed)) return [];
    return revive(parsed.filter((m) => m && (m.role === "user" || m.role === "assistant")));
  } catch {
    return [];
  }
}

let messages: ChatMessage[] = load();
const listeners = new Set<(m: ChatMessage[]) => void>();
let saveTimer: number | undefined;

function scheduleSave() {
  if (typeof window === "undefined") return;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(sanitizeForPersist(messages)));
    } catch {
      /* 容量不足等异常不阻断聊天 */
    }
  }, 500);
}

export const chatSession = {
  get: () => messages,
  set(next: ChatMessage[]) {
    messages = next;
    scheduleSave();
    listeners.forEach((l) => l(next));
  },
  subscribe(fn: (m: ChatMessage[]) => void) {
    listeners.add(fn);
    fn(messages);
    return () => {
      listeners.delete(fn);
    };
  },
};
