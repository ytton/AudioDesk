import { splitSpeechText } from "./segments";
import type { VoiceEntry, VoiceTake } from "./types";
import { normalizeVoiceLanguage } from "./voiceCard";

/**
 * 句内多语气混排指令：采用双花括号 `{{...}}` 语法，彻底避开所有 TTS 模型常见原生标签
 * （如 Fish Audio/Chatterbox/CosyVoice/Bark 使用的 `[laugh]`、`(sigh)`、`<|laughter|>`、`<laugh>` 等），
 * 保证模型原生副语言标签可原样透传给推理引擎。
 *
 * 支持指令：
 * - `{{慵懒}}` / `{{惊讶语气}}` / `{{害羞、轻声}}`：切换后续台词的情绪/语气描述（并优先匹配角色卡同名真实语气录音）
 * - `{{默认}}` / `{{恢复}}` / `{{reset}}` / `{{/}}`：恢复为表单默认语气
 * - `{{停顿 0.4s}}` / `{{停顿 300ms}}` / `{{pause 0.5s}}`：在相邻分段之间插入精确静音停顿
 */

export interface PlannedSpeechSegment {
  text: string;
  /** 本段生效的情绪/语气描述（供 IndexTTS2 `emotion_text` / 模型 `instruct` 等使用）。 */
  cue?: string;
  /** 去掉“语气/情绪”尾缀后的规范短名（供匹配角色声音卡中的真实 take 语气录音）。 */
  takeHint?: string;
  /** 拼接在本段之前的静音间隔（毫秒）。 */
  pauseBeforeMs?: number;
}

const CUE_DIRECTIVE_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const RESET_CUE_RE = /^(?:默认|恢复|正常|重置|原声|default|reset|\/)$/i;
const PAUSE_CUE_RE = /^(?:停顿|暂停|静音|pause|silence|wait)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)?$/i;

/** 切换情绪时未显式写停顿时的自然呼吸间隔（毫秒）。 */
export const DEFAULT_CUE_TRANSITION_GAP_MS = 160;

export const INLINE_CUE_PRESETS = [
  "慵懒",
  "惊讶",
  "害羞",
  "温柔",
  "开心",
  "生气",
  "低语",
  "悲伤",
  "紧张",
  "默认",
];

export function hasSpeechCues(text: string): boolean {
  return /\{\{\s*[^{}]+?\s*\}\}/.test(text);
}

/** 去掉 `{{...}}` 标记，返回用于列表标题展示的纯台词正文。 */
export function stripSpeechCues(text: string): string {
  return text.replace(CUE_DIRECTIVE_RE, " ").replace(/[ \t]{2,}/g, " ").trim();
}

function normalizeTakeHint(cue: string): string {
  const cleaned = cue
    .trim()
    .replace(/(?:的)?(?:语气|情绪|口吻|腔调|声音)$/u, "")
    .trim();
  return cleaned || cue.trim();
}

function parsePauseMs(body: string): number | null {
  const m = PAUSE_CUE_RE.exec(body.trim());
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = (m[2] || "").toLowerCase();
  const ms =
    unit === "ms" || unit === "毫秒"
      ? value
      : unit === "s" || unit === "秒"
        ? value * 1000
        : value <= 10
          ? value * 1000
          : value;
  return Math.max(50, Math.min(5000, Math.round(ms)));
}

/**
 * 将台词规划为带可选情绪与停顿间隔的合成段。
 * - 若不含 `{{...}}` 指令，退化为与 `splitSpeechText` 完全等价的纯分段（100% 兼容旧逻辑与断点续传）。
 * - 若含 `{{...}}` 指令，按指令边界切段，并在单段超过 `maxChars` 时继续安全切分。
 */
export function planSpeechSegments(rawText: string, maxChars = 220): PlannedSpeechSegment[] {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (!hasSpeechCues(normalized)) {
    return splitSpeechText(normalized, maxChars).map((text) => ({ text }));
  }

  const out: PlannedSpeechSegment[] = [];
  let activeCue: string | undefined;
  let activeHint: string | undefined;
  let pendingPauseMs = 0;
  let cueSwitched = false;
  let lastIndex = 0;

  const pushSpan = (rawSpan: string) => {
    const cleaned = rawSpan.trim();
    if (!cleaned) return;
    const chunks = splitSpeechText(cleaned, maxChars);
    chunks.forEach((chunk, idx) => {
      const gap =
        idx === 0 && out.length > 0
          ? pendingPauseMs > 0
            ? pendingPauseMs
            : cueSwitched
              ? DEFAULT_CUE_TRANSITION_GAP_MS
              : 0
          : 0;
      out.push({
        text: chunk,
        ...(activeCue ? { cue: activeCue, takeHint: activeHint } : {}),
        ...(gap > 0 ? { pauseBeforeMs: gap } : {}),
      });
      if (idx === 0) {
        pendingPauseMs = 0;
        cueSwitched = false;
      }
    });
  };

  CUE_DIRECTIVE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CUE_DIRECTIVE_RE.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushSpan(normalized.slice(lastIndex, match.index));
    }
    const body = match[1].trim();
    const pauseMs = parsePauseMs(body);
    if (pauseMs != null) {
      pendingPauseMs = Math.min(5000, pendingPauseMs + pauseMs);
    } else if (RESET_CUE_RE.test(body)) {
      if (activeCue !== undefined) cueSwitched = true;
      activeCue = undefined;
      activeHint = undefined;
    } else if (body) {
      const nextHint = normalizeTakeHint(body);
      if (activeCue !== body) cueSwitched = true;
      activeCue = body;
      activeHint = nextHint;
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    pushSpan(normalized.slice(lastIndex));
  }

  return out;
}

/**
 * 尝试将句内语气短名（如「低语」「惊讶」「温柔」）匹配到当前角色声音卡中录好的真实语气 take。
 * 优先在当前配音语种下精确匹配，未命中则返回 null（保持默认参考音色，由模型情绪参数驱动）。
 */
export function matchCueToVoiceTake(
  entry: Pick<VoiceEntry, "takes">,
  activeLanguage?: string | null,
  takeHint?: string | null,
): VoiceTake | null {
  const hint = (takeHint ?? "").trim();
  const takes = entry.takes ?? [];
  if (!hint || !takes.length) return null;

  const normLang = normalizeVoiceLanguage(activeLanguage);
  const pool = normLang
    ? takes.filter((t) => normalizeVoiceLanguage(t.language) === normLang)
    : takes;
  const searchPool = pool.length ? pool : takes;

  const exact = searchPool.find((t) => t.tone.trim() === hint);
  if (exact) return exact;
  return (
    searchPool.find((t) => {
      const tone = t.tone.trim();
      return tone.length >= 2 && (hint.startsWith(tone) || tone.startsWith(hint));
    }) ?? null
  );
}
