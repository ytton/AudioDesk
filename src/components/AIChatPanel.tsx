import { Bot, Brain, Check, ChevronDown, Copy, ImagePlus, Loader2, RotateCcw, Send, Square, Wrench, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Markdown } from "@/components/Markdown";
import { Button } from "@/components/ui/button";
import { chatSession, type ChatMessage, type ToolRun } from "@/lib/chatSession";
import { aiToolDescriptors, executeAiTool, openAiTools, toolLabel } from "@/lib/aiTools";
import { SETTINGS_CHANGED_EVENT } from "@/lib/engineInstall";
import { aiChatReady, aiExternalReady, resolveEffectiveAi } from "@/lib/llm";
import { native, onEvent } from "@/lib/native";
import type { AiSettings, LocalLlmStatus, Settings } from "@/lib/types";

interface AiChatEvent {
  requestId: string;
  delta?: string | null;
  reasoning?: string | null;
  ok?: boolean;
  error?: string | null;
  toolCalls?: { id: string; function: { name: string; arguments: string } }[] | null;
}

/** 单轮用户消息内最多进行的工具轮次，防止模型无限循环调用 */
const MAX_TOOL_ROUNDS = 8;

const SUGGESTIONS = [
  "写一段 10 秒雷雨声的音效设计提示词",
  "把「欢迎使用 AudioDesk」合成为语音",
  "音频有底噪，该怎么修复？",
];

const SYSTEM_PROMPT =
  "你是 AudioDesk（本地音频工作台）的内置助手。用户可能让你操作软件：提交配音、克隆、音乐、转录、增强、分离、声音转换等任务时，请调用对应工具而不是只给文字建议。" +
  "提交类工具是异步的：返回任务 id 后，如用户在等待结果，可用 get_task 轮询（间隔询问，不要连续轰炸）。文件路径必须由用户提供。";

/** 粗略估算 token：中英混合按 2 字符 ≈ 1 token */
function estimateTokens(text: string) {
  return Math.ceil(text.length / 2);
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const el = document.createElement("textarea");
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    document.execCommand("copy");
    el.remove();
  }
}

export function AIChatPanel(props: {
  settings: Settings;
  onAiChange: (ai: AiSettings) => void;
  onClose: () => void;
  onGoSettings: () => void;
}) {
  const ai = props.settings.ai;
  const [messages, setMessages] = useState<ChatMessage[]>(() => chatSession.get());
  const [input, setInput] = useState("");
  const [image, setImage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [activeId, setActiveId] = useState("");
  const [levelOpen, setLevelOpen] = useState(false);
  const [localStatus, setLocalStatus] = useState<LocalLlmStatus | null>(null);
  const requestIdRef = useRef("");
  const activeDisplayRef = useRef("");
  const doneWaitersRef = useRef(new Map<string, (e: AiChatEvent) => void>());
  // runTurn 跨 await 读取最新消息（工具结果回填后要重新构造 payload）。
  // 渲染是宏任务，await 之后立刻读 state 可能拿到旧值，因此以 ref 为权威、state 只做镜像。
  const messagesRef = useRef<ChatMessage[]>(messages);

  function commitMessages(updater: (prev: ChatMessage[]) => ChatMessage[]) {
    const next = updater(messagesRef.current);
    messagesRef.current = next;
    chatSession.set(next);
  }

  function patchMessage(id: string, patch: Partial<ChatMessage> | ((m: ChatMessage) => Partial<ChatMessage>)) {
    commitMessages((prev) => prev.map((m) => (m.id === id ? { ...m, ...(typeof patch === "function" ? patch(m) : patch) } : m)));
  }

  // 面板开合不丢内容：消息存在模块级 chatSession，重挂载时订阅恢复
  useEffect(() => chatSession.subscribe(setMessages), []);

  // 面板关闭时停止仍在进行的生成，并把未完成的消息标记为可重试
  useEffect(
    () => () => {
      if (!requestIdRef.current) return;
      void native.aiChatCancel();
      const target = activeDisplayRef.current;
      if (!target) return;
      const next = messagesRef.current.map((m) => {
        if (m.id !== target) return m;
        return {
          ...m,
          error: true,
          content: m.content || "面板已关闭，生成中断。",
          toolRuns: m.toolRuns?.map((r) => (r.status === "running" ? { ...r, status: "error" as const, result: r.result || "会话中断" } : r)),
        };
      });
      chatSession.set(next);
    },
    [],
  );
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const levelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const unDelta = onEvent<AiChatEvent>("ai-chat-delta", (e) => {
      if (e.requestId !== requestIdRef.current) return;
      const target = activeDisplayRef.current;
      patchMessage(target, (m) => ({
        content: m.content + (e.delta ?? ""),
        reasoning: (m.reasoning ?? "") + (e.reasoning ?? ""),
      }));
    });
    const unDone = onEvent<AiChatEvent>("ai-chat-done", (e) => {
      const waiter = doneWaitersRef.current.get(e.requestId);
      if (waiter) {
        doneWaitersRef.current.delete(e.requestId);
        waiter(e);
        return;
      }
      // 没有等待方（例如面板重挂载后的残留事件）按旧逻辑兜底
      if (e.requestId !== requestIdRef.current) return;
      setBusy(false);
      setActiveId("");
    });
    return () => {
      void unDelta.then((f) => f());
      void unDone.then((f) => f());
    };
  }, []);

  // 仅当用户停留在底部附近时才跟随输出滚动，上翻阅读时不打断
  useEffect(() => {
    if (stickRef.current) listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages]);

  // 输入框随内容自动增高
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    const capped = Math.min(el.scrollHeight, 132);
    el.style.height = `${Math.max(38, capped)}px`;
    el.style.overflowY = el.scrollHeight > 132 ? "auto" : "hidden";
  }, [input]);

  useEffect(() => {
    if (!levelOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!levelRef.current?.contains(e.target as Node)) setLevelOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLevelOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [levelOpen]);

  useEffect(() => {
    let active = true;
    const load = () => {
      void native.localLlmStatus().then((st) => {
        if (active) setLocalStatus(st);
      }).catch(() => undefined);
    };
    load();
    window.addEventListener(SETTINGS_CHANGED_EVENT, load);
    return () => {
      active = false;
      window.removeEventListener(SETTINGS_CHANGED_EVENT, load);
    };
  }, [props.settings]);

  const configured = aiChatReady(ai, Boolean(localStatus?.ready));
  const usingLocalModel = (ai.providerMode === "local" || (!aiExternalReady(ai) && ai.providerMode !== "external")) && Boolean(localStatus?.ready);
  const activeModelLabel = usingLocalModel ? `${localStatus?.activeModelId || "本地模型"} (免费本地)` : ai.model;
  const level = ai.reasoningLevel === "none" ? "off" : ai.reasoningLevel;
  const levelLabel = ([["off", "关闭"], ["low", "低"], ["medium", "中"], ["high", "高"]] as const).find(([v]) => v === level)?.[1] ?? "关闭";

  function pickImage(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setImage(String(reader.result));
    reader.readAsDataURL(file);
  }

  /** 由展示消息构造上游 payload；工具调用与结果按 OpenAI 格式回填 */
  function toPayload(history: ChatMessage[]) {
    const out: { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string }[] = [];
    if (ai.toolsEnabled) out.push({ role: "system", content: SYSTEM_PROMPT });
    for (const m of history) {
      if (m.role === "user") {
        out.push({
          role: "user",
          content: m.image
            ? [
                { type: "text", text: m.content },
                { type: "image_url", image_url: { url: m.image } },
              ]
            : m.content,
        });
      } else if (m.content || m.toolCalls?.length) {
        out.push({
          role: "assistant",
          content: m.content,
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((c) => ({
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: c.args },
                })),
              }
            : {}),
        });
        for (const run of m.toolRuns ?? []) {
          if (run.status !== "running") {
            out.push({ role: "tool", tool_call_id: run.callId, content: run.result });
          }
        }
      }
    }
    return out;
  }

  /** 上下文裁剪：保留 system 与最近消息 */
  function trimPayload(payload: { role: string; content: unknown }[]) {
    const maxContext = ai.maxContextTokens > 0 ? ai.maxContextTokens : 32768;
    const size = (m: { content: unknown }) =>
      estimateTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));
    const head = payload[0]?.role === "system" ? [payload[0]] : [];
    let kept = payload.slice(head.length);
    const budget = Math.max(1024, maxContext - (head[0] ? size(head[0]) : 0));
    while (kept.length > 1 && kept.reduce((sum, m) => sum + size(m), 0) > budget) {
      kept = kept.slice(1);
    }
    return [...head, ...kept];
  }

  function waitDone(subId: string) {
    return new Promise<AiChatEvent>((resolve) => {
      doneWaitersRef.current.set(subId, resolve);
    });
  }

  /**
   * 完整对话回合：请求 → 若模型要求工具则本地执行并把结果回传，循环直到最终答复。
   * 展示上整个回合复用同一条助手消息；baseHistory 不含该占位消息。
   */
  async function runTurn(baseHistory: ChatMessage[], replyId: string) {
    let effectiveAi: AiSettings;
    try {
      effectiveAi = await resolveEffectiveAi(props.settings);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      patchMessage(replyId, (m) => ({ error: true, content: m.content || msg }));
      requestIdRef.current = "";
      activeDisplayRef.current = "";
      setBusy(false);
      setActiveId("");
      return;
    }
    let round = 0;
    while (round < MAX_TOOL_ROUNDS) {
      const subId = `${replyId}#${round++}`;
      requestIdRef.current = subId;
      activeDisplayRef.current = replyId;
      const replyNow = messagesRef.current.find((m) => m.id === replyId);
      const payload = toPayload(replyNow ? [...baseHistory, replyNow] : baseHistory);
      const donePromise = waitDone(subId);
      let failed: string | null = null;
      try {
        await native.aiChat({
          requestId: subId,
          baseUrl: effectiveAi.baseUrl,
          apiKey: effectiveAi.apiKey,
          model: effectiveAi.model,
          messages: trimPayload(payload),
          maxOutput: Math.max(1, effectiveAi.maxOutputTokens),
          reasoningLevel: effectiveAi.reasoningLevel,
          reasoningParam: effectiveAi.reasoningParam,
          ...(effectiveAi.toolsEnabled ? { tools: openAiTools() } : {}),
        });
      } catch (err) {
        failed = err instanceof Error ? err.message : String(err);
      }
      if (failed !== null) {
        patchMessage(replyId, (m) => ({ error: true, content: m.content || failed! }));
        break;
      }
      const done = await donePromise;
      const calls = (done.toolCalls ?? []).map((c) => ({ id: c.id, name: c.function.name, args: c.function.arguments }));
      if (!done.ok && !calls.length) {
        patchMessage(replyId, (m) => ({ error: true, content: m.content || done.error || "请求失败" }));
        break;
      }
      if (!calls.length) break;

      // 记录模型发起的工具调用，逐个执行并把结果回填到同一条消息
      patchMessage(replyId, (m) => ({ toolCalls: [...(m.toolCalls ?? []), ...calls] }));
      for (const call of calls) {
        commitMessages((prev) =>
          prev.map((m) =>
            m.id === replyId
              ? { ...m, toolRuns: [...(m.toolRuns ?? []), { callId: call.id, name: call.name, status: "running", args: call.args, result: "" }] }
              : m,
          ),
        );
        let args: Record<string, unknown> = {};
        try {
          args = call.args ? (JSON.parse(call.args) as Record<string, unknown>) : {};
        } catch {
          /* 参数不是合法 JSON 时交给执行器报错 */
        }
        const outcome = await executeAiTool(call.name, args);
        const result = outcome.ok ? JSON.stringify(outcome.value ?? null) : JSON.stringify({ error: outcome.error });
        commitMessages((prev) =>
          prev.map((m) => {
            if (m.id !== replyId) return m;
            return {
              ...m,
              toolRuns: (m.toolRuns ?? []).map((r) =>
                r.callId === call.id ? { ...r, status: outcome.ok ? "done" : "error", result } : r,
              ),
            };
          }),
        );
      }
      // 带着工具结果继续下一轮请求（循环回到 while 顶部，重新构造 payload）
    }
    if (round >= MAX_TOOL_ROUNDS) {
      patchMessage(replyId, (m) => ({ error: true, content: m.content || "工具调用轮次已达上限，已停止自动执行。" }));
    }
    requestIdRef.current = "";
    activeDisplayRef.current = "";
    setBusy(false);
    setActiveId("");
  }

  async function send() {
    const text = input.trim();
    if (!text || busy || !configured) return;
    const userMsg: ChatMessage = { id: `u${Date.now()}`, role: "user", content: text, image: image ?? undefined };
    const replyId = `a${Date.now()}`;
    stickRef.current = true;
    const baseHistory = [...messagesRef.current, userMsg];
    commitMessages(() => [...baseHistory, { id: replyId, role: "assistant", content: "" }]);
    setInput("");
    setImage(null);
    setBusy(true);
    setActiveId(replyId);
    taRef.current?.focus();
    await runTurn(baseHistory, replyId);
  }

  // 重试失败的回复：移除失败占位，复用其前面的用户消息重新请求
  async function retryFailed(failedId: string) {
    if (busy) return;
    const idx = messagesRef.current.findIndex((m) => m.id === failedId);
    if (idx < 1) return;
    const userMsg = [...messagesRef.current.slice(0, idx)].reverse().find((m) => m.role === "user");
    if (!userMsg) return;
    const replyId = `a${Date.now()}`;
    stickRef.current = true;
    const history = messagesRef.current.slice(0, idx);
    commitMessages(() => [...history, { id: replyId, role: "assistant", content: "" }]);
    setBusy(true);
    setActiveId(replyId);
    await runTurn(history, replyId);
  }

  const toolsCount = aiToolDescriptors().length;

  return (
    <aside className="flex w-[360px] shrink-0 flex-col border-l border-border bg-card" aria-label="AI 助手">
      <div className="flex h-[46px] shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="flex size-6 items-center justify-center rounded-[7px] bg-primary text-white">
          <Bot className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-[13px] font-medium leading-tight">
            AI 助手
            {ai.toolsEnabled && (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-accent px-1.5 py-px text-[10px] font-normal text-accent-foreground" title={`可调用 ${toolsCount} 个软件功能工具`}>
                <Wrench className="size-2.5" aria-hidden="true" />
                工具
              </span>
            )}
          </p>
          <p className="truncate text-[11px] leading-tight text-muted-foreground">{configured ? activeModelLabel : "未配置模型"}</p>
        </div>
        <Button variant="ghost" size="icon" aria-label="关闭" onClick={props.onClose}>
          <X className="size-4" />
        </Button>
      </div>

      {!configured ? (
        <div className="grid flex-1 place-content-center gap-2 p-6 text-center">
          <Bot className="mx-auto size-8 text-muted-foreground" />
          <p className="text-[13px]">尚未配置 AI 模型</p>
          <p className="text-[12px] text-muted-foreground">可在设置中一键下载免费内置本地模型，或填写外部 / Ollama 接口</p>
          <Button className="mx-auto mt-1" onClick={props.onGoSettings}>
            去设置
          </Button>
        </div>
      ) : (
        <>
          <div
            ref={listRef}
            className="tool-scroll min-h-0 flex-1 p-3"
            role="log"
            aria-live="polite"
            aria-label="对话记录"
            onScroll={(e) => {
              const el = e.currentTarget;
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}
          >
            {messages.length === 0 && (
              <div className="mt-10 grid justify-items-center gap-3 text-center">
                <span className="flex size-10 items-center justify-center rounded-[12px] bg-accent text-primary">
                  <Bot className="size-5" />
                </span>
                <p className="text-[12px] text-muted-foreground">向 AI 提问，例如：</p>
                <div className="grid w-full justify-items-center gap-1.5">
                  {SUGGESTIONS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className="w-full rounded-[8px] border border-border bg-surface px-3 py-1.5 text-[12px] text-secondary transition-colors hover:border-primary hover:text-primary"
                      onClick={() => {
                        setInput(s);
                        taRef.current?.focus();
                      }}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="grid gap-3">
              {messages.map((m) => {
                const streaming = busy && m.id === activeId;
                const toolsActive = (m.toolRuns ?? []).some((r) => r.status === "running");
                const thinkingVisible = m.role === "assistant" && Boolean(m.reasoning) && ai.thinkingDisplay !== "hidden";
                return (
                  <div
                    key={m.id}
                    className={`flex items-start gap-1.5 ${m.role === "user" ? "justify-end" : "justify-start"}`}
                  >
                    {m.role === "assistant" && (
                      <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-[7px] bg-accent text-primary">
                        <Bot className="size-3.5" />
                      </span>
                    )}
                    <div className={`group/msg grid min-w-0 max-w-[85%] gap-1.5 ${m.role === "user" ? "justify-items-end" : "justify-items-start"}`}>
                      {thinkingVisible && (
                        <ThinkingBlock
                          reasoning={m.reasoning!}
                          streaming={streaming && !m.content}
                          mode={ai.thinkingDisplay === "inline" ? "inline" : "collapsed"}
                        />
                      )}
                      {(m.toolRuns ?? []).map((run) => (
                        <ToolRunBlock key={run.callId} run={run} />
                      ))}
                      {m.content || !streaming ? (
                        <div
                          className={`select-text ${m.role === "assistant" && !m.error ? "" : "whitespace-pre-wrap"} break-words rounded-[12px] px-3 py-2 text-[13px] leading-relaxed ${
                            m.role === "user"
                              ? "rounded-tr-[4px] bg-primary text-white"
                              : m.error
                                ? "rounded-tl-[4px] border border-destructive/40 bg-[#fdf3f2] text-destructive"
                                : "rounded-tl-[4px] border border-border bg-surface text-foreground"
                          }`}
                        >
                          {m.image && (
                            <img src={m.image} alt="" className="mb-1.5 max-h-36 rounded-[6px]" loading="lazy" />
                          )}
                          {m.role === "assistant" && !m.error && m.content ? <Markdown text={m.content} /> : m.content}
                        </div>
                      ) : thinkingVisible || toolsActive ? null : (
                        <div className="flex items-center gap-1 rounded-[12px] rounded-tl-[4px] border border-border bg-surface px-3 py-2.5" aria-label="正在生成">
                          <span className="size-[5px] animate-bounce rounded-full bg-muted-foreground/70 [animation-delay:-0.32s]" />
                          <span className="size-[5px] animate-bounce rounded-full bg-muted-foreground/70 [animation-delay:-0.16s]" />
                          <span className="size-[5px] animate-bounce rounded-full bg-muted-foreground/70" />
                        </div>
                      )}
                      {m.role === "assistant" && m.error && (
                        <Button variant="outline" size="sm" className="justify-self-start" onClick={() => void retryFailed(m.id)}>
                          <RotateCcw className="size-3.5" /> 重试
                        </Button>
                      )}
                      {m.role === "assistant" && m.content && !m.error && (
                        <CopyButton text={m.content} />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="relative shrink-0 border-t border-border p-2.5">
            <div className="rounded-[12px] border border-input bg-surface transition-shadow focus-within:border-primary focus-within:shadow-[0_0_0_3px_rgba(36,107,233,0.1)]">
              {image && (
                <div className="relative mr-auto ml-2 mt-2 w-fit">
                  <img src={image} alt="待发送图片" className="h-14 w-14 rounded-[8px] object-cover" />
                  <button
                    type="button"
                    aria-label="移除图片"
                    className="absolute -right-1.5 -top-1.5 flex size-[18px] items-center justify-center rounded-full bg-[#202630]/80 text-white transition-opacity hover:opacity-100"
                    onClick={() => setImage(null)}
                  >
                    <X className="size-3" />
                  </button>
                </div>
              )}
              <textarea
                ref={taRef}
                className="ad-bare-input tool-scroll block w-full resize-none bg-transparent px-3 pb-1 pt-2.5 text-[13px] leading-relaxed outline-none placeholder:text-muted-foreground"
                style={{ height: 38 }}
                placeholder="输入消息，Enter 发送，Shift+Enter 换行"
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <div className="flex items-center justify-between gap-2 px-1.5 pb-1.5">
                <div className="flex items-center gap-1" ref={levelRef}>
                  {ai.vision && (
                    <>
                      <input
                        ref={fileRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={(e) => {
                          pickImage(e.target.files?.[0]);
                          e.target.value = "";
                        }}
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 rounded-[8px] text-muted-foreground"
                        aria-label="附加图片"
                        title="附加图片"
                        onClick={() => fileRef.current?.click()}
                      >
                        <ImagePlus className="size-4" />
                      </Button>
                    </>
                  )}
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={levelOpen}
                    className={`flex items-center gap-1 rounded-full border px-2 py-[3px] text-[11px] leading-none transition-colors ${
                      level === "off"
                        ? "border-border text-muted-foreground hover:bg-soft hover:text-foreground"
                        : "border-primary/30 bg-accent text-accent-foreground"
                    }`}
                    title="推理等级"
                    onClick={() => setLevelOpen((v) => !v)}
                  >
                    <Brain className="size-3" aria-hidden="true" />
                    推理 · {levelLabel}
                    <ChevronDown className={`size-3 transition-transform ${levelOpen ? "rotate-180" : ""}`} aria-hidden="true" />
                  </button>
                  {levelOpen && (
                    <div
                      role="menu"
                      className="absolute bottom-full left-2.5 z-10 mb-1.5 w-32 rounded-[10px] border border-border bg-card p-1 shadow-[0_8px_24px_rgba(32,38,48,0.12)]"
                    >
                      {([["off", "关闭"], ["low", "低"], ["medium", "中"], ["high", "高"]] as const).map(([value, label]) => (
                        <button
                          key={value}
                          role="menuitemradio"
                          aria-checked={level === value}
                          className={`flex w-full items-center justify-between rounded-[7px] px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                            level === value ? "bg-accent text-accent-foreground" : "text-secondary hover:bg-soft"
                          }`}
                          onClick={() => {
                            props.onAiChange({ ...ai, reasoningLevel: value });
                            setLevelOpen(false);
                          }}
                        >
                          {label}
                          {level === value && <Check className="size-3.5" aria-hidden="true" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {busy ? (
                  <Button
                    variant="outline"
                    size="icon"
                    className="size-7 rounded-[8px]"
                    aria-label="停止生成"
                    title="停止生成"
                    onClick={() => void native.aiChatCancel()}
                  >
                    <Square className="size-3" />
                  </Button>
                ) : (
                  <Button
                    size="icon"
                    className="size-7 rounded-[8px]"
                    aria-label="发送"
                    title="发送"
                    disabled={!input.trim()}
                    onClick={() => void send()}
                  >
                    <Send className="size-3.5" />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </aside>
  );
}

function ToolRunBlock(props: { run: ToolRun }) {
  const { run } = props;
  const state =
    run.status === "running" ? (
      <Loader2 className="size-3 animate-spin text-primary" aria-hidden="true" />
    ) : run.status === "done" ? (
      <Check className="size-3 text-success" aria-hidden="true" />
    ) : (
      <X className="size-3 text-destructive" aria-hidden="true" />
    );
  return (
    <div className="max-w-full overflow-hidden rounded-[10px] border border-border bg-muted/60 text-[11px]">
      <details>
        <summary className="flex cursor-pointer select-none items-center gap-1.5 px-2.5 py-1.5 text-muted-foreground transition-colors hover:text-foreground">
          <Wrench className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{toolLabel(run.name)}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {state}
            {run.status === "running" ? "执行中" : run.status === "done" ? "完成" : "失败"}
          </span>
        </summary>
        <div className="grid gap-1.5 border-t border-border px-2.5 py-1.5">
          <div>
            <p className="text-muted-foreground">参数</p>
            <p className="select-text break-all font-mono text-[11px] text-secondary">{run.args || "{}"}</p>
          </div>
          <div>
            <p className="text-muted-foreground">结果</p>
            <p className="select-text max-h-32 overflow-y-auto break-all font-mono text-[11px] text-secondary tool-scroll">{run.result || "…"}</p>
          </div>
        </div>
      </details>
    </div>
  );
}

function CopyButton(props: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label="复制全文"
      title="复制全文"
      className="flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[11px] text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/msg:opacity-100"
      onClick={() => {
        void copyText(props.text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check className="size-3 text-success" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
      {copied ? "已复制" : "复制"}
    </button>
  );
}

function ThinkingBlock(props: { reasoning: string; streaming: boolean; mode: "collapsed" | "inline" }) {
  const thinking = props.streaming;
  const [open, setOpen] = useState(props.mode === "inline");
  const touchedRef = useRef(false);
  useEffect(() => {
    if (touchedRef.current) return;
    // 思考中自动展开供查看，正文开始输出后自动收起
    setOpen(thinking || props.mode === "inline");
  }, [thinking, props.mode]);
  return (
    <div className="max-w-full overflow-hidden rounded-[10px] border border-border bg-muted/60">
      <button
        type="button"
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        onClick={() => {
          touchedRef.current = true;
          setOpen((v) => !v);
        }}
      >
        <Brain className={`size-3 ${thinking ? "animate-pulse text-primary" : ""}`} aria-hidden="true" />
        {thinking ? "正在思考…" : "思考过程"}
        <ChevronDown className={`ml-auto size-3 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
      </button>
      {open && (
        <p className="tool-scroll max-h-40 select-text overflow-y-auto whitespace-pre-wrap break-words border-t border-border px-2.5 py-1.5 text-[12px] leading-relaxed text-muted-foreground">
          {props.reasoning}
        </p>
      )}
    </div>
  );
}
