import { aiChatReady, chatComplete, type ChatMessage } from "./llm";
import { AppError } from "./native";
import type { Settings } from "./types";
import { normalizeVoiceLanguage, VOICE_LANGUAGE_PRESETS, voiceLanguageLabel } from "./voiceCard";

export interface SpeechTranslateTarget {
  code: string;
  label: string;
  promptName: string;
}

export const SPEECH_TRANSLATE_TARGETS: SpeechTranslateTarget[] = [
  { code: "ja", label: "日语", promptName: "自然口语化的日语（日本語）" },
  { code: "en", label: "英语", promptName: "自然口语化的英语（English）" },
  { code: "ko", label: "韩语", promptName: "自然口语化的韩语（한국어）" },
  { code: "zh", label: "中文", promptName: "自然流畅的简体中文" },
  { code: "yue", label: "粤语", promptName: "地道自然口语化的粤语（香港/广东日常口语用字）" },
  { code: "fr", label: "法语", promptName: "自然口语化的法语（Français）" },
  { code: "de", label: "德语", promptName: "自然口语化的德语（Deutsch）" },
  { code: "es", label: "西班牙语", promptName: "自然口语化的西班牙语（Español）" },
  { code: "ru", label: "俄语", promptName: "自然口语化的俄语（Русский）" },
];

export function resolveTranslateTarget(codeOrName: string): SpeechTranslateTarget {
  const norm = normalizeVoiceLanguage(codeOrName);
  const hit = SPEECH_TRANSLATE_TARGETS.find((item) => item.code === norm);
  if (hit) return hit;
  const preset = VOICE_LANGUAGE_PRESETS.find((item) => item.code === norm);
  const label = preset?.label || voiceLanguageLabel(norm) || codeOrName.trim();
  return { code: norm || codeOrName.trim(), label, promptName: label };
}

/** 清理大模型偶尔夹带的 markdown 代码块、外层引号或「译文：」前缀。 */
export function cleanTranslatedScript(raw: string): string {
  let out = raw.trim();
  // 去掉 ```xxx ... ``` 包裹
  const fence = /^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/m.exec(out);
  if (fence && out.startsWith("```") && out.endsWith("```")) {
    out = fence[1].trim();
  }
  // 去掉常见单行前缀
  out = out.replace(/^(?:译文|翻译|翻译结果|Translation)\s*[:：]\s*/i, "").trim();
  // 去掉整段成对引号（仅当首尾成对且内部不含同引号时）
  const pairs: [string, string][] = [
    ['"', '"'],
    ["“", "”"],
    ["「", "」"],
    ["『", "』"],
  ];
  for (const [open, close] of pairs) {
    if (out.startsWith(open) && out.endsWith(close) && out.length > 2) {
      const inner = out.slice(open.length, -close.length);
      if (!inner.includes(open) && !inner.includes(close)) {
        out = inner.trim();
        break;
      }
    }
  }
  return out;
}

export function buildSpeechTranslateMessages(opts: {
  text: string;
  targetLanguage: string;
  tone?: string;
  voiceDescription?: string;
}): ChatMessage[] {
  const target = resolveTranslateTarget(opts.targetLanguage);
  const contextHints = [
    opts.tone?.trim() ? `当前角色语气：${opts.tone.trim()}` : "",
    opts.voiceDescription?.trim() ? `声线风格：${opts.voiceDescription.trim().slice(0, 120)}` : "",
  ]
    .filter(Boolean)
    .join("；");

  return [
    {
      role: "system",
      content: [
        "你是一位专业影视与游戏配音台词本地化翻译。",
        `请将用户提供的配音台词翻译为${target.promptName}，使其念起来自然贴合口语与角色情绪，不要生硬机翻。`,
        "规则：",
        "1. 保留原台词的换行结构、停顿感与情绪符号（如 ~、……、！、？）。",
        "2. 若台词中包含双花括号语气或停顿指令（如 {{慵懒}}、{{惊讶}}、{{停顿 0.4s}}、{{默认}}），必须原样保留所有 {{...}} 标记的位置与内容，只翻译标记之外的台词正文。",
        "3. 若台词中包含模型原生副语言标签（如 [laugh]、(sigh)、<|laughter|>），同样原样保留。",
        "4. 若输入本身已经完全是目标语言，可轻度润色口语自然度或原样返回。",
        "5. 只输出最终可直接用于配音朗读的译文正文，不要加任何解释、罗马音、注音或引号包裹。",
      ].join("\n"),
    },
    {
      role: "user",
      content: contextHints ? `${contextHints}\n\n台词：\n${opts.text}` : opts.text,
    },
  ];
}

/**
 * 调用设置页配置的 AI 模型将待合成台词快捷翻译为目标配音语言。
 */
export async function translateSpeechScript(opts: {
  text: string;
  targetLanguage: string;
  settings: Settings;
  tone?: string;
  voiceDescription?: string;
  signal?: { cancelled: () => boolean };
}): Promise<{ text: string; target: SpeechTranslateTarget; model: string }> {
  const source = opts.text.trim();
  const target = resolveTranslateTarget(opts.targetLanguage);
  if (!source) {
    throw new AppError({
      category: "operational",
      code: "input",
      message: "请先输入待翻译的台词内容。",
      operation: "translateSpeechScript",
    });
  }
  if (!aiChatReady(opts.settings.ai)) {
    throw new AppError({
      category: "operational",
      code: "ai_not_configured",
      message: "快捷翻译需要先配置大模型：请到 设置 → AI 填写接口地址、密钥和模型名。",
      operation: "translateSpeechScript",
    });
  }
  const messages = buildSpeechTranslateMessages({
    text: source,
    targetLanguage: target.code,
    tone: opts.tone,
    voiceDescription: opts.voiceDescription,
  });
  const raw = await chatComplete(opts.settings.ai, messages, opts.signal, 90_000);
  const cleaned = cleanTranslatedScript(raw);
  if (!cleaned) {
    throw new AppError({
      category: "operational",
      code: "empty",
      message: "大模型未返回有效译文，请重试。",
      operation: "translateSpeechScript",
    });
  }
  return { text: cleaned, target, model: opts.settings.ai.model };
}
