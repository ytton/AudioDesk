import { beforeEach, describe, expect, it } from "vitest";
import { chatSession, sanitizeForPersist, type ChatMessage } from "./chatSession";

function msg(partial: Partial<ChatMessage> & { id: string; role: "user" | "assistant" }): ChatMessage {
  return { content: "", ...partial };
}

beforeEach(() => {
  chatSession.set([]);
});

describe("sanitizeForPersist", () => {
  it("去掉图片数据并保留文本消息", () => {
    const list = [
      msg({ id: "u1", role: "user", content: "看这张图", image: "data:image/png;base64,AAAA" }),
      msg({ id: "a1", role: "assistant", content: "收到" }),
    ];
    const out = sanitizeForPersist(list);
    expect(out).toHaveLength(2);
    expect(out[0].image).toBeUndefined();
    expect(out[0].content).toBe("看这张图");
  });

  it("丢弃空白助手占位", () => {
    const list = [
      msg({ id: "u1", role: "user", content: "你好" }),
      msg({ id: "a1", role: "assistant", content: "" }),
    ];
    const out = sanitizeForPersist(list);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("u1");
  });

  it("保留有思考内容但无正文的助手消息", () => {
    const out = sanitizeForPersist([msg({ id: "a1", role: "assistant", content: "", reasoning: "推理中…" })]);
    expect(out).toHaveLength(1);
  });

  it("截断到最近 100 条", () => {
    const list = Array.from({ length: 130 }, (_, i) => msg({ id: `m${i}`, role: "user", content: `消息${i}` }));
    const out = sanitizeForPersist(list);
    expect(out).toHaveLength(100);
    expect(out[0].id).toBe("m30");
    expect(out[99].id).toBe("m129");
  });
});

describe("chatSession store", () => {
  it("set 后订阅者收到通知，get 返回最新值", () => {
    const seen: ChatMessage[][] = [];
    const off = chatSession.subscribe((m) => seen.push(m));
    chatSession.set([msg({ id: "u1", role: "user", content: "hi" })]);
    off();
    chatSession.set([msg({ id: "u2", role: "user", content: "again" })]);
    expect(chatSession.get()[0].id).toBe("u2");
    // 订阅期间收到：订阅初始空列表 + set 的一次
    expect(seen).toHaveLength(2);
    expect(seen[1][0].id).toBe("u1");
  });
});