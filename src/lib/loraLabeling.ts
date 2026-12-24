import type { DatasetTrack } from "./types";

export const YUE2_SECTION_TAGS = [
  "[Intro]",
  "[Verse]",
  "[Pre-Chorus]",
  "[Chorus]",
  "[Post-Chorus]",
  "[Bridge]",
  "[Interlude]",
  "[Instrumental]",
  "[Outro]",
] as const;

export const YUE2_STYLE_QUICK_TAGS = [
  "Mandarin",
  "Japanese",
  "English",
  "warm female vocal",
  "clear male vocal",
  "acoustic guitar",
  "piano",
  "electric guitar",
  "synth pad",
  "emotional ballad",
  "indie pop",
  "city pop",
  "rock",
  "studio mix",
] as const;

const LRC_META_RE = /^\[(ti|ar|al|by|offset|re|ve|length):[^\]]*\]\s*$/i;
const LRC_TIME_RE = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g;
const SECTION_LINE_RE =
  /^\s*(?:[\[【(]?\s*(intro|verse(?:\s*\d+)?|pre[\s-]*chorus|post[\s-]*chorus|chorus|hook|refrain|bridge|breakdown|interlude|instrumental|outro|前奏|引子|主歌(?:\s*\d+)?|预副歌|导歌|副歌|高潮|后副歌|桥段|间奏|纯音乐|尾奏|结尾)\s*[\]】):：]?\s*)(.*)$/i;

export function isTrackLabelComplete(track: Pick<DatasetTrack, "style" | "lyrics" | "instrumental">): boolean {
  return track.style.trim().length > 0 && (track.instrumental || track.lyrics.trim().length > 0);
}

export function trackMissingReasons(track: Pick<DatasetTrack, "style" | "lyrics" | "instrumental">): string[] {
  const missing: string[] = [];
  if (!track.style.trim()) missing.push("缺风格");
  if (!track.instrumental && !track.lyrics.trim()) missing.push("缺歌词");
  return missing;
}

export function countLyricLines(lyrics: string): number {
  return lyrics
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\[[^\]]+\]$/.test(line)).length;
}

/** 预览 HOT-Step `yue2-prepare-aitk --trigger` 实际送入训练的完整条件风格句。 */
export function previewTriggeredPrompt(style: string, trigger: string): string {
  const cleanStyle = style.replace(/\s+/g, " ").trim();
  const cleanTrigger = trigger.trim();
  if (!cleanTrigger) return cleanStyle;
  if (!cleanStyle) return cleanTrigger;
  if (cleanStyle.toLowerCase().includes(cleanTrigger.toLowerCase())) return cleanStyle;
  return `${cleanTrigger}, in the style of ${cleanTrigger}. ${cleanStyle}`;
}

/** 去掉 previewTriggeredPrompt 自动加在开头的触发句；用户自己写进去的触发词不动。 */
export function removeTriggerPrefix(style: string, trigger: string): string {
  const cleanTrigger = trigger.trim();
  if (!cleanTrigger) return style;
  if (style.trim() === cleanTrigger) return "";
  const prefix = `${cleanTrigger}, in the style of ${cleanTrigger}.`;
  return style.trimStart().startsWith(prefix) ? style.trimStart().slice(prefix.length).trimStart() : style;
}

/** 将 .lrc / .srt 歌词清洗为适合训练标注的纯歌词文本。 */
export function parseLrcLyrics(raw: string): string {
  const lines: string[] = [];
  for (const rawLine of raw.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (LRC_META_RE.test(trimmed)) continue;
    // 跳过 SRT 序号与时间轴行
    if (/^\d+$/.test(trimmed)) continue;
    if (/^\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(trimmed)) continue;
    const cleaned = trimmed.replace(LRC_TIME_RE, "").trim();
    if (!cleaned) continue;
    // 过滤常见作词/作曲元数据行（如“词：xxx”“编曲：xxx”）
    if (/^(作?词|作?曲|编曲|制作人|混音|母带|演唱|歌手|原唱|吉他|贝斯|鼓|键盘|和声)\s*[:：]/.test(cleaned)) {
      continue;
    }
    lines.push(cleaned);
  }
  return lines.join("\n").trim();
}

function canonicalTag(raw: string): string | null {
  const c = raw.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (["intro", "前奏", "引子"].includes(c)) return "Intro";
  if (/^(?:verse|主歌)(?:\s*\d+)?$/.test(c)) return "Verse";
  if (["pre chorus", "预副歌", "导歌"].includes(c)) return "Pre-Chorus";
  if (["post chorus", "后副歌"].includes(c)) return "Post-Chorus";
  if (["chorus", "hook", "refrain", "副歌", "高潮"].includes(c)) return "Chorus";
  if (["bridge", "桥段"].includes(c)) return "Bridge";
  if (c === "breakdown") return "Breakdown";
  if (["interlude", "间奏"].includes(c)) return "Interlude";
  if (["instrumental", "纯音乐"].includes(c)) return "Instrumental";
  if (["outro", "尾奏", "结尾"].includes(c)) return "Outro";
  return null;
}

/** 统一歌词段落标签为 YuE2 原生英文标签（去编号，规整中英文混合写法）。 */
export function normalizeLyricSectionTags(lyrics: string): string {
  const out: string[] = [];
  for (const rawLine of lyrics.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    // 仅当整行像标签（带方括号/中文括号/冒号，或单独一行英文段落名）时才归并
    const looksLikeTag = /^[\[【(]/.test(trimmed) || /[:：]\s*$/.test(trimmed) || /^(intro|verse(\s*\d+)?|pre[\s-]*chorus|post[\s-]*chorus|chorus|hook|refrain|bridge|breakdown|interlude|instrumental|outro|前奏|主歌(\s*\d+)?|预副歌|副歌|桥段|间奏|尾奏)$/i.test(trimmed);
    if (looksLikeTag) {
      const m = SECTION_LINE_RE.exec(trimmed);
      if (m) {
        const tag = canonicalTag(m[1]);
        if (tag) {
          if (out.length && out[out.length - 1] !== "") out.push("");
          out.push(`[${tag}]`);
          const rest = (m[2] || "").trim();
          if (rest) out.push(rest);
          continue;
        }
      }
    }
    out.push(trimmed);
  }
  return out.join("\n").trim();
}

function splitCaptionTokens(style: string): string[] {
  return style
    .split(/[,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export type BatchCaptionOp =
  | { kind: "prepend"; tags: string }
  | { kind: "append"; tags: string }
  | { kind: "remove"; tags: string }
  | { kind: "replace"; find: string; replaceWith: string; caseSensitive?: boolean };

export function applyBatchCaptionOp(style: string, op: BatchCaptionOp): string {
  if (op.kind === "replace") {
    if (!op.find) return style;
    if (op.caseSensitive) {
      return style.split(op.find).join(op.replaceWith).replace(/\s*,\s*,+/g, ", ").replace(/^\s*,\s*|\s*,\s*$/g, "").replace(/\s{2,}/g, " ").trim();
    }
    const escaped = op.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return style.replace(new RegExp(escaped, "gi"), op.replaceWith).replace(/\s*,\s*,+/g, ", ").replace(/^\s*,\s*|\s*,\s*$/g, "").replace(/\s{2,}/g, " ").trim();
  }

  const existing = splitCaptionTokens(style);
  const incoming = splitCaptionTokens(op.tags);
  if (!incoming.length) return style;

  if (op.kind === "remove") {
    const drop = new Set(incoming.map((t) => t.toLowerCase()));
    return existing.filter((t) => !drop.has(t.toLowerCase())).join(", ");
  }

  const seen = new Set(existing.map((t) => t.toLowerCase()));
  const fresh = incoming.filter((t) => {
    const k = t.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (!fresh.length) return existing.join(", ");
  return op.kind === "prepend" ? [...fresh, ...existing].join(", ") : [...existing, ...fresh].join(", ");
}

/** 半速 / 倍速 BPM 快速修正（如 160 -> 80 或 64 -> 128）。 */
export function scaleBpm(bpm: string, factor: 0.5 | 2): string {
  const num = Number(bpm.trim());
  if (!Number.isFinite(num) || num <= 0) return bpm;
  const next = Math.round(num * factor);
  return String(Math.max(30, Math.min(300, next)));
}

export function lrcPathForAudio(audioPath: string): string {
  return audioPath.replace(/\.[^.\\/]+$/, ".lrc");
}
