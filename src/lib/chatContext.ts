/** 发给大模型之前控制总长度：先压缩工具结果，再丢最早的整轮对话，始终保留用户最新的问题。 */

export interface PayloadMessage {
  role: string;
  content: unknown;
  tool_calls?: unknown;
  tool_call_id?: string;
}

const TRUNCATED = "…（内容过长，已截断）";
const MIN_TOOL_CHARS = 600;

/** 粗略估算 token：中文等宽字符约 1 个，其余约 3 个字符 1 个。宁可多算，避免超长报错。 */
export function estimateTokens(text: string): number {
  let wide = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) > 0x2e80) wide += 1;
  return Math.ceil(wide + (text.length - wide) / 3);
}

function sizeOf(message: PayloadMessage): number {
  // 图片按固定开销算，base64 的长度和 token 数无关
  if (Array.isArray(message.content)) {
    return message.content.reduce(
      (sum: number, part: { text?: string }) => sum + (typeof part.text === "string" ? estimateTokens(part.text) : 1200),
      8,
    );
  }
  const calls = message.tool_calls ? estimateTokens(JSON.stringify(message.tool_calls)) : 0;
  return estimateTokens(typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")) + calls + 8;
}

const total = (messages: PayloadMessage[]) => messages.reduce((sum, message) => sum + sizeOf(message), 0);

/** 扣掉工具说明和预留的回答长度后，留给消息的 token 数；输出上限也一并收紧，避免两者相加超过上下文。 */
export function contextBudget(maxContext: number, maxOutput: number, toolTokens: number): { messages: number; output: number } {
  const context = maxContext > 0 ? maxContext : 32768;
  const output = Math.max(256, Math.min(maxOutput > 0 ? maxOutput : 4096, Math.floor(context / 4)));
  return { messages: Math.max(512, context - toolTokens - output - 64), output };
}

export function fitMessages(payload: PayloadMessage[], budget: number): PayloadMessage[] {
  const head = payload[0]?.role === "system" ? [payload[0]] : [];
  let rest = payload.slice(head.length);
  const limit = budget - total(head);

  // 工具结果（如完整模型列表）往往最长：每次把最长的一条砍半
  while (total(rest) > limit) {
    let longest = -1;
    rest.forEach((message, index) => {
      if (message.role !== "tool" || typeof message.content !== "string" || message.content.length <= MIN_TOOL_CHARS) return;
      if (longest < 0 || message.content.length > (rest[longest].content as string).length) longest = index;
    });
    if (longest < 0) break;
    const text = (rest[longest].content as string).replace(TRUNCATED, "");
    const kept = text.slice(0, Math.max(MIN_TOOL_CHARS - TRUNCATED.length, Math.floor(text.length / 2)));
    rest = rest.map((message, index) => (index === longest ? { ...message, content: kept + TRUNCATED } : message));
  }

  // 仍然太长就从最早的一轮开始丢。按轮丢，不会留下找不到对应调用的工具结果
  while (total(rest) > limit) {
    const nextTurn = rest.findIndex((message, index) => index > 0 && message.role === "user");
    if (nextTurn < 0) break;
    rest = rest.slice(nextTurn);
  }
  return [...head, ...rest];
}
