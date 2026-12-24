import { describe, expect, it } from "vitest";
import { openAiTools } from "./aiTools";
import { contextBudget, estimateTokens, fitMessages, type PayloadMessage } from "./chatContext";

const sum = (list: PayloadMessage[]) => list.reduce((n, m) => n + estimateTokens(String(m.content)), 0);

describe("chatContext", () => {
  it("drops whole old turns and always keeps the latest question", () => {
    const payload: PayloadMessage[] = [
      { role: "system", content: "系统" },
      { role: "user", content: "旧问题".repeat(200) },
      { role: "assistant", content: "", tool_calls: [{ id: "a" }] },
      { role: "tool", tool_call_id: "a", content: "结果" },
      { role: "user", content: "新问题" },
    ];
    expect(fitMessages(payload, 200).map((m) => m.role)).toEqual(["system", "user"]);
    expect(fitMessages(payload, 200).at(-1)?.content).toBe("新问题");
    expect(fitMessages(payload, 5000)).toEqual(payload);
  });

  it("shortens a huge tool result instead of losing the question that caused it", () => {
    const payload: PayloadMessage[] = [
      { role: "user", content: "有哪些模型" },
      { role: "assistant", content: "", tool_calls: [{ id: "a" }] },
      { role: "tool", tool_call_id: "a", content: "x".repeat(90_000) },
    ];
    const fitted = fitMessages(payload, 4000);
    expect(fitted.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(sum(fitted)).toBeLessThan(4000);
    expect(String(fitted[2].content)).toContain("已截断");
  });

  it("leaves room for the tool definitions and a reply in the local model's context", () => {
    for (const context of [16384, 32768]) {
      const tools = estimateTokens(JSON.stringify(openAiTools(context)));
      // 4096 装不下工具说明，这就是本地助手曾经一发消息就报错的原因
      expect(tools).toBeGreaterThan(4096);
      const { messages, output } = contextBudget(context, 4096, tools);
      expect(messages).toBeGreaterThan(2000);
      expect(messages + output + tools).toBeLessThan(context);
    }
  });
});
