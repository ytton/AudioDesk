import { ensureMonoWav } from "./audioPrep";
import { packageById, recommendedPackage } from "./catalog";
import { ensureEngineReady, ensureLoaded, enginePost, packageIsInstalled, unloadAll, winToPosix, withEngineSession } from "./engineApi";
import { chatComplete, resolveEffectiveAi, type ChatMessage } from "./llm";
import { loadMonoSamples } from "./mediaAudio";
import { modelsForOperation } from "./modelDefaults";
import { structureRecognizedLyrics } from "./lyricStructure";
import { LYRIC_VOCAL_SEP_PACKAGE_ID, resolveVocalSeparationModel, separateVocals, transcriptionText } from "./musicAnalysis";
import { parseScoreSections } from "./musicLyricsMatch";
import { AppError, isCancelled, native } from "./native";
import { bytesToBase64, encodePcm16Wav } from "./record";
import { referenceTranscriptionModel } from "./referenceTranscription";
import { createPending } from "./results";
import { buildGenericRunBody } from "./runProtocol";
import type { AppTask, LyricSyncSource, ModelFamily, ModelPackage, Settings, SyncedLyricLine, SyncedLyricsData } from "./types";

/** 从音乐任务快照推导展示标题（优先用户曲名，其次翻唱原曲名或首句歌词）。 */
export function musicTaskTitle(task: AppTask): string {
  const lyrics = String(task.snapshot.lyrics || "").trim();
  const cover = task.snapshot.mode === "cover" || String(task.snapshot.route || "").startsWith("cover");
  const instrumental = Boolean(task.snapshot.instrumental);
  const source = String(task.snapshot.sourceName || "");
  const customTitle = String(task.snapshot.title || "").trim();
  const lyricTitle = lyrics
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !/^\[.+\]$/.test(line));
  return customTitle || (cover && source ? source.replace(/\.[^.]+$/, "") : lyricTitle) || (instrumental ? "未命名纯音乐" : "未命名作品");
}

export interface TimedTextSpan {
  text: string;
  start: number;
  end: number;
}

interface ParsedLyricEntry {
  text: string;
  section?: string;
  gapBefore: number;
  interludeBefore: boolean;
}

const SECTION_HEADER_RE = /^[\[【]\s*([^\]】]+?)\s*[\]】]\s*(.*)$/;
const LRC_TAG_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRC_META_RE = /^\[(ti|ar|al|by|offset|re|ve):(.*)\]$/i;
const INSTRUMENTAL_SECTION_RE = /^(intro|interlude|instrumental|solo|outro|前奏|引子|间奏|过门|尾奏|结尾)$/i;

const SECTION_CANONICAL: Record<string, string> = {
  intro: "Intro",
  前奏: "Intro",
  引子: "Intro",
  verse: "Verse",
  主歌: "Verse",
  "pre chorus": "Pre-Chorus",
  prechorus: "Pre-Chorus",
  预副歌: "Pre-Chorus",
  chorus: "Chorus",
  refrain: "Chorus",
  hook: "Chorus",
  副歌: "Chorus",
  bridge: "Bridge",
  桥段: "Bridge",
  interlude: "Interlude",
  间奏: "Interlude",
  instrumental: "Instrumental",
  纯音乐: "Instrumental",
  outro: "Outro",
  尾奏: "Outro",
  结尾: "Outro",
};

function canonicalSection(raw: string): string | null {
  const key = raw.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (SECTION_CANONICAL[key]) return SECTION_CANONICAL[key];
  const verse = /^(?:verse|主歌)\s*(\d+)$/.exec(key);
  if (verse) return `Verse ${verse[1]}`;
  const chorus = /^(?:chorus|副歌)\s*(\d+)$/.exec(key);
  if (chorus) return `Chorus ${chorus[1]}`;
  return null;
}

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function diceSimilarity(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) {
    return 0.72 + 0.28 * (Math.min(left.length, right.length) / Math.max(left.length, right.length));
  }
  if (left.length < 2 || right.length < 2) return 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < left.length - 1; i += 1) {
    const pair = left.slice(i, i + 2);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < right.length - 1; i += 1) {
    const pair = right.slice(i, i + 2);
    const count = pairs.get(pair) ?? 0;
    if (count > 0) {
      overlap += 1;
      pairs.set(pair, count - 1);
    }
  }
  return (2 * overlap) / (left.length + right.length - 2);
}

/** 估算一句歌词的演唱时长权重（按汉字、英文单词、数字与句内停顿加权）。 */
export function lyricLineWeight(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjk = (trimmed.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) ?? []).length;
  const latinWords = (trimmed.match(/[a-zA-Z]+(?:'[a-zA-Z]+)?/g) ?? []).length;
  const latinChars = (trimmed.match(/[a-zA-Z]/g) ?? []).length;
  const digits = (trimmed.match(/\d/g) ?? []).length;
  const pauses = (trimmed.match(/[，,、；;：:…—-]/g) ?? []).length;
  const englishUnits = Math.max(latinWords * 1.45, latinChars * 0.34);
  return Math.max(2.6, cjk * 1.0 + englishUnits + digits * 0.85 + pauses * 0.75);
}

/** 解析标准及双语 LRC 文本（支持同时间戳双行双语与单行多时间戳）。 */
export function parseLrcLyrics(raw: string, durationSec?: number): SyncedLyricLine[] | null {
  const rows: { time: number; text: string; order: number }[] = [];
  let offsetSec = 0;
  let order = 0;
  for (const rawLine of raw.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const meta = LRC_META_RE.exec(line);
    if (meta) {
      if (meta[1].toLowerCase() === "offset") {
        const ms = Number(meta[2].trim());
        if (Number.isFinite(ms)) offsetSec = ms / 1000;
      }
      continue;
    }
    const stamps: number[] = [];
    let match: RegExpExecArray | null;
    LRC_TAG_RE.lastIndex = 0;
    while ((match = LRC_TAG_RE.exec(line)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fracRaw = match[3] || "0";
      const frac = fracRaw.length === 3 ? Number(fracRaw) / 1000 : Number(fracRaw.padEnd(2, "0")) / 100;
      stamps.push(Math.max(0, minutes * 60 + seconds + frac - offsetSec));
    }
    if (!stamps.length) continue;
    const text = line.replace(LRC_TAG_RE, "").trim();
    if (!text) continue;
    for (const time of stamps) {
      rows.push({ time, text, order });
      order += 1;
    }
  }
  if (!rows.length) return null;
  rows.sort((a, b) => (a.time === b.time ? a.order - b.order : a.time - b.time));

  // 合并相同时间戳的双语行（第二行作为第一行的中文翻译）
  const grouped: { time: number; text: string; translation?: string }[] = [];
  for (const row of rows) {
    const prev = grouped.at(-1);
    if (prev && Math.abs(row.time - prev.time) <= 0.025 && !prev.translation && normalizeForMatch(row.text) !== normalizeForMatch(prev.text)) {
      prev.translation = row.text;
    } else {
      grouped.push({ time: row.time, text: row.text });
    }
  }

  const safeDuration = durationSec && Number.isFinite(durationSec) && durationSec > 0
    ? durationSec
    : (grouped.at(-1)?.time ?? 0) + 4;
  return grouped.map((row, index) => {
    const next = grouped[index + 1]?.time ?? safeDuration;
    const end = Math.max(row.time + 0.4, Math.min(next, safeDuration));
    return {
      id: `lrc-${index}`,
      text: row.text,
      translation: row.translation,
      start: row.time,
      end,
      matched: true,
    };
  });
}

function parseStructuredEntries(raw: string): {
  entries: ParsedLyricEntry[];
  hasLeadingIntro: boolean;
  hasTrailingOutro: boolean;
} {
  const entries: ParsedLyricEntry[] = [];
  let pendingSection: string | undefined;
  let hasLeadingIntro = false;
  let hasTrailingOutro = false;
  let interludeBefore = false;
  let sawSungLine = false;
  let blankStreak = 0;

  for (const rawLine of raw.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      blankStreak += 1;
      continue;
    }
    const header = SECTION_HEADER_RE.exec(line);
    if (header) {
      const label = canonicalSection(header[1]) ?? header[1].trim();
      const trailing = header[2]?.trim() || "";
      if (!sawSungLine && /^(intro|前奏|引子)$/i.test(label) && !trailing) {
        hasLeadingIntro = true;
        // 前奏、尾奏下面也可能写了歌词，那就照常显示段落名
        pendingSection = label;
        blankStreak = 0;
        continue;
      }
      if (sawSungLine && INSTRUMENTAL_SECTION_RE.test(label) && !trailing) {
        if (/^(outro|尾奏|结尾)$/i.test(label)) {
          hasTrailingOutro = true;
          pendingSection = label;
        } else interludeBefore = true;
        blankStreak = 0;
        continue;
      }
      pendingSection = label;
      if (!trailing) {
        blankStreak = 0;
        continue;
      }
      entries.push({
        text: trailing,
        section: pendingSection,
        gapBefore: sawSungLine ? (interludeBefore ? 2.6 : 1.1) : 0,
        interludeBefore,
      });
      pendingSection = undefined;
      interludeBefore = false;
      hasTrailingOutro = false;
      sawSungLine = true;
      blankStreak = 0;
      continue;
    }
    const gapBefore = !sawSungLine
      ? 0
      : interludeBefore
        ? 2.6
        : pendingSection
          ? 1.15
          : blankStreak > 0
            ? 0.85
            : 0.18;
    entries.push({
      text: line,
      section: pendingSection,
      gapBefore,
      interludeBefore,
    });
    pendingSection = undefined;
    interludeBefore = false;
    hasTrailingOutro = false;
    sawSungLine = true;
    blankStreak = 0;
  }

  return { entries, hasLeadingIntro, hasTrailingOutro };
}

/** 从解码后的单声道音频里估计有效发声区间（跳过前导静音/弱前奏与尾奏淡出）。 */
function detectActiveAudioSpan(
  samples: Float32Array,
  sampleRate: number,
  durationSec: number,
  hasLeadingIntro: boolean,
  hasTrailingOutro: boolean,
): { start: number; end: number } {
  if (!samples.length || sampleRate <= 0 || durationSec <= 0) {
    return {
      start: hasLeadingIntro ? Math.min(12, durationSec * 0.1) : Math.min(3, durationSec * 0.03),
      end: hasTrailingOutro ? durationSec * 0.9 : durationSec * 0.96,
    };
  }
  const stepSec = 0.25;
  const stepSamples = Math.max(1, Math.floor(sampleRate * stepSec));
  const frameCount = Math.max(1, Math.floor(samples.length / stepSamples));
  const rms = new Float32Array(frameCount);
  const midBand = new Float32Array(frameCount);
  let maxRms = 1e-6;
  let maxMid = 1e-6;

  // 简易一阶高通 + 差分近似突出人声中频（300Hz-3.2kHz）活动度
  const hpAlpha = Math.exp((-2 * Math.PI * 300) / sampleRate);
  const lpAlpha = Math.exp((-2 * Math.PI * 3200) / sampleRate);
  for (let f = 0; f < frameCount; f += 1) {
    const start = f * stepSamples;
    const end = Math.min(samples.length, start + stepSamples);
    let sumSq = 0;
    let midSq = 0;
    let hp = 0;
    let prevX = samples[start] ?? 0;
    let lp = 0;
    for (let i = start; i < end; i += 1) {
      const x = samples[i];
      sumSq += x * x;
      hp = hpAlpha * (hp + x - prevX);
      prevX = x;
      lp += (1 - lpAlpha) * (hp - lp);
      midSq += lp * lp;
    }
    const len = Math.max(1, end - start);
    rms[f] = Math.sqrt(sumSq / len);
    midBand[f] = Math.sqrt(midSq / len);
    if (rms[f] > maxRms) maxRms = rms[f];
    if (midBand[f] > maxMid) maxMid = midBand[f];
  }

  // 找非静音起点与终点
  let musicStartFrame = 0;
  for (let f = 0; f < frameCount; f += 1) {
    if (rms[f] >= maxRms * 0.06) {
      musicStartFrame = f;
      break;
    }
  }
  let musicEndFrame = frameCount - 1;
  for (let f = frameCount - 1; f >= 0; f -= 1) {
    if (rms[f] >= maxRms * 0.06) {
      musicEndFrame = f;
      break;
    }
  }

  // 在开头窗口寻找人声频段明显抬升处作为入唱点
  const maxIntroSec = hasLeadingIntro ? Math.min(20, durationSec * 0.22) : Math.min(8, durationSec * 0.1);
  const minIntroSec = hasLeadingIntro ? Math.min(4, durationSec * 0.05) : 0;
  let vocalStartSec = Math.max(musicStartFrame * stepSec, minIntroSec);
  const searchEndFrame = Math.min(musicEndFrame, Math.floor(maxIntroSec / stepSec));
  const midThreshold = maxMid * (hasLeadingIntro ? 0.24 : 0.16);
  for (let f = Math.floor(vocalStartSec / stepSec); f < searchEndFrame; f += 1) {
    if (midBand[f] >= midThreshold && (midBand[f + 1] ?? midBand[f]) >= midThreshold * 0.85) {
      vocalStartSec = f * stepSec;
      break;
    }
  }

  const maxOutroMargin = hasTrailingOutro ? Math.min(18, durationSec * 0.16) : Math.min(6, durationSec * 0.06);
  let vocalEndSec = Math.min(durationSec, (musicEndFrame + 1) * stepSec);
  const tailStartFrame = Math.max(Math.floor(vocalStartSec / stepSec) + 2, Math.floor((vocalEndSec - maxOutroMargin) / stepSec));
  for (let f = musicEndFrame; f >= tailStartFrame; f -= 1) {
    if (midBand[f] >= maxMid * 0.18) {
      vocalEndSec = Math.min(durationSec, (f + 1) * stepSec);
      break;
    }
  }

  if (vocalEndSec - vocalStartSec < Math.max(3, durationSec * 0.35)) {
    vocalStartSec = hasLeadingIntro ? Math.min(10, durationSec * 0.1) : Math.min(2, durationSec * 0.03);
    vocalEndSec = hasTrailingOutro ? durationSec * 0.9 : durationSec * 0.96;
  }
  return { start: vocalStartSec, end: Math.max(vocalStartSec + 1, vocalEndSec) };
}

function distributeEntriesInSpan(
  entries: ParsedLyricEntry[],
  spanStart: number,
  spanEnd: number,
  idPrefix: string,
): SyncedLyricLine[] {
  if (!entries.length) return [];
  const totalSpan = Math.max(0.8, spanEnd - spanStart);
  const lineWeights = entries.map((entry) => lyricLineWeight(entry.text));
  const gapWeights = entries.map((entry, index) => (index === 0 ? 0 : entry.gapBefore * 1.45));
  const totalWeight = lineWeights.reduce((sum, w) => sum + w, 0) + gapWeights.reduce((sum, w) => sum + w, 0);
  const unit = totalSpan / Math.max(1, totalWeight);

  let cursor = spanStart;
  return entries.map((entry, index) => {
    cursor += gapWeights[index] * unit;
    const start = cursor;
    const duration = Math.max(0.35, lineWeights[index] * unit);
    const end = Math.min(spanEnd, start + duration);
    cursor = end;
    return {
      id: `${idPrefix}-${index}`,
      text: entry.text,
      section: entry.section,
      start,
      end: Math.max(start + 0.3, end),
      matched: false,
    };
  });
}

function normalizeSectionKey(label?: string): string {
  if (!label) return "";
  const canonical = canonicalSection(label) ?? label;
  return canonical.toLowerCase().replace(/\s+\d+$/, "").trim();
}

function estimateWithCoverScore(entries: ParsedLyricEntry[], coverScore: string, durationSec: number): SyncedLyricLine[] | null {
  let scoreSections;
  try {
    scoreSections = parseScoreSections(coverScore);
  } catch {
    return null;
  }
  const vocalScoreSections = scoreSections.filter((section) => !INSTRUMENTAL_SECTION_RE.test(section.label));
  if (!vocalScoreSections.length) return null;

  // 按歌词段落分组
  const groups: { section?: string; items: ParsedLyricEntry[] }[] = [];
  for (const entry of entries) {
    if (entry.section || !groups.length) {
      groups.push({ section: entry.section, items: [entry] });
    } else {
      groups[groups.length - 1].items.push(entry);
    }
  }
  if (groups.length < 2) return null;

  // 顺次把歌词段落锚定到乐谱段落
  const scoreEnd = scoreSections.at(-1)?.end || durationSec;
  const timeScale = scoreEnd > 0 && durationSec > 0 ? durationSec / scoreEnd : 1;
  const mapped: { group: typeof groups[number]; start: number; end: number }[] = [];
  let cursor = 0;
  for (const group of groups) {
    const key = normalizeSectionKey(group.section);
    let found = -1;
    if (key) {
      for (let i = cursor; i < vocalScoreSections.length; i += 1) {
        if (normalizeSectionKey(vocalScoreSections[i].label) === key) {
          found = i;
          break;
        }
      }
    }
    if (found < 0 && cursor < vocalScoreSections.length) found = cursor;
    if (found < 0) return null;
    const target = vocalScoreSections[found];
    mapped.push({
      group,
      start: Math.max(0, Math.min(durationSec, target.start * timeScale)),
      end: Math.max(0, Math.min(durationSec, target.end * timeScale)),
    });
    cursor = found + 1;
  }
  if (mapped.length !== groups.length) return null;

  const lines: SyncedLyricLine[] = [];
  mapped.forEach((item, groupIdx) => {
    const spanEnd = Math.max(item.start + 0.8, item.end);
    lines.push(...distributeEntriesInSpan(item.group.items, item.start, spanEnd, `score-${groupIdx}`));
  });
  return lines;
}

/**
 * 即时生成可同步滚动的歌词时间轴（零等待）：
 * 1. 若原文带 LRC 时间戳，直接精确解析；
 * 2. 若翻唱带 SheetSage2 ABC 乐谱，按乐谱段落时间锚定各段；
 * 3. 否则结合已解码音频能量包络跳过前奏/尾奏，并按唱词音节权重分配每行区间。
 */
export function estimateLyricsTimeline(
  rawLyrics: string,
  durationSec: number,
  opts?: { samples?: Float32Array; sampleRate?: number; coverScore?: string },
): SyncedLyricsData {
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 180;
  const trimmed = rawLyrics.trim();
  if (!trimmed) {
    return { source: "estimated", lines: [] };
  }

  const lrc = parseLrcLyrics(trimmed, safeDuration);
  if (lrc) {
    return { source: "lrc", lines: lrc };
  }

  const { entries, hasLeadingIntro, hasTrailingOutro } = parseStructuredEntries(trimmed);
  if (!entries.length) {
    return { source: "estimated", lines: [] };
  }

  if (opts?.coverScore) {
    const fromScore = estimateWithCoverScore(entries, opts.coverScore, safeDuration);
    if (fromScore?.length) {
      return { source: "score", lines: fromScore };
    }
  }

  const span = opts?.samples?.length && opts.sampleRate
    ? detectActiveAudioSpan(opts.samples, opts.sampleRate, safeDuration, hasLeadingIntro, hasTrailingOutro)
    : {
        start: hasLeadingIntro ? Math.min(12, safeDuration * 0.1) : Math.min(2.5, safeDuration * 0.03),
        end: hasTrailingOutro ? safeDuration * 0.9 : safeDuration * 0.96,
      };
  return {
    source: "estimated",
    lines: distributeEntriesInSpan(entries, span.start, span.end, "est"),
  };
}

/** 把 ASR / 强制对齐返回的片段拆成更细的带时间子句，便于逐行对齐。 */
function expandTimedSpans(spans: TimedTextSpan[]): TimedTextSpan[] {
  const result: TimedTextSpan[] = [];
  for (const span of spans) {
    const cleaned = span.text.trim();
    if (!cleaned || !Number.isFinite(span.start) || !Number.isFinite(span.end)) continue;
    const start = Math.max(0, span.start);
    const end = Math.max(start + 0.05, span.end);
    const parts = cleaned
      .replace(/\r\n?/g, "\n")
      .split(/\n+|(?<=[。！？!?；;])/)
      .flatMap((chunk) => (chunk.length > 26 ? chunk.split(/[，,]+/) : [chunk]))
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length <= 1) {
      result.push({ text: cleaned, start, end });
      continue;
    }
    const weights = parts.map(lyricLineWeight);
    const total = weights.reduce((a, b) => a + b, 0) || parts.length;
    let cursor = start;
    parts.forEach((part, idx) => {
      const piece = ((end - start) * weights[idx]) / total;
      const pieceEnd = idx === parts.length - 1 ? end : cursor + piece;
      result.push({ text: part, start: cursor, end: Math.max(cursor + 0.05, pieceEnd) });
      cursor = pieceEnd;
    });
  }
  return result.sort((a, b) => a.start - b.start);
}

/** 去除 MOSS-Transcribe-Diarize 等模型输出的说话人前缀（如 `[S01]`、`S01:`、`Speaker 1:`）。 */
export function stripSpeakerPrefix(text: string): string {
  let out = text.trim();
  for (;;) {
    const next = out
      .replace(/^[\[【]\s*(?:S\d+|SPK\d*|SPEAKER[_\s-]*\d+|说话人\s*\d+)\s*[\]】]\s*[:：]?\s*/i, "")
      .replace(/^(?:S\d+|SPK\d*|SPEAKER[_\s-]*\d+|说话人\s*\d+)\s*[:：]\s*/i, "")
      .trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

function parseClockSeconds(raw: string): number | null {
  const cleaned = raw.trim().replace(",", ".");
  if (!cleaned) return null;
  if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
    const val = Number(cleaned);
    return Number.isFinite(val) ? val : null;
  }
  const parts = cleaned.split(":");
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    return Number.isFinite(m) && Number.isFinite(s) ? m * 60 + s : null;
  }
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    return Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s) ? h * 3600 + m * 60 + s : null;
  }
  return null;
}

/**
 * 解析 MOSS-Transcribe-Diarize 等模型内嵌在纯文本里的时间轴标记，例如：
 * - `[0.28][S01] 第一句 [4.52][5.10][S01] 第二句 [9.80]`
 * - `[00:05.12 - 00:09.40] S01: 第一句`
 * - `[00:05.12] [S01] 第一句`
 */
export function parseInlineTimestampedTranscript(text: string, durationSec?: number): TimedTextSpan[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  // 1. 优先匹配显式区间格式 `[start - end] text` / `[start --> end] text`
  const rangeSpans: TimedTextSpan[] = [];
  const rangeLineRe = /^[\[【]\s*(\d+(?::\d{2}){0,2}(?:[.,]\d+)?)\s*(?:-|-->|->|~|–|—|,)\s*(\d+(?::\d{2}){0,2}(?:[.,]\d+)?)\s*[\]】]\s*(.+)$/;
  for (const rawLine of trimmed.replace(/\r\n?/g, "\n").split("\n")) {
    const match = rangeLineRe.exec(rawLine.trim());
    if (!match) continue;
    const start = parseClockSeconds(match[1]);
    const end = parseClockSeconds(match[2]);
    const cleaned = stripSpeakerPrefix(match[3]);
    if (start != null && end != null && cleaned) {
      rangeSpans.push({ text: cleaned, start: Math.max(0, start), end: Math.max(start + 0.05, end) });
    }
  }
  if (rangeSpans.length >= 2) {
    return rangeSpans.sort((a, b) => a.start - b.start);
  }

  // 2. 扫描行内方括号时间标记（同时兼容 MOSS 成对起止秒 `[0.28][S01]...[4.52]` 与单时间点 `[00:12.30]...`）
  const tokenRe = /[\[【]\s*(\d+(?::\d{2}){0,2}(?:[.,]\d+)?)\s*[\]】]/g;
  const tokens: { time: number; index: number; endIndex: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(trimmed)) !== null) {
    const sec = parseClockSeconds(m[1]);
    if (sec != null) {
      tokens.push({ time: sec, index: m.index, endIndex: m.index + m[0].length });
    }
  }
  if (!tokens.length) return [];

  const spans: TimedTextSpan[] = [];
  const safeDuration = durationSec && Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const cur = tokens[i];
    const next = tokens[i + 1];
    const rawSlice = trimmed.slice(cur.endIndex, next ? next.index : trimmed.length);
    const cleaned = stripSpeakerPrefix(rawSlice.replace(/\s+/g, " "));
    // 若两个时间戳之间没有文本，说明 cur 是上一句的结束时间戳，直接跳过
    if (!cleaned || !normalizeForMatch(cleaned)) continue;
    const start = Math.max(0, cur.time);
    const fallbackEnd = safeDuration > start ? safeDuration : start + Math.max(1.2, lyricLineWeight(cleaned) * 0.35);
    const rawEnd = next && next.time > start ? next.time : fallbackEnd;
    spans.push({
      text: cleaned,
      start,
      end: Math.max(start + 0.05, rawEnd),
    });
  }
  return spans.sort((a, b) => a.start - b.start);
}

/** 兼容 audio.cpp 转录（MOSS-Transcribe-Diarize / Whisper / ASR）与强制对齐的多种时间戳响应结构。 */
export function extractTimedSpansFromResponse(value: unknown, durationSec?: number): TimedTextSpan[] {
  if (typeof value === "string") {
    return parseInlineTimestampedTranscript(value, durationSec);
  }
  if (!value || typeof value !== "object") return [];
  const row = value as Record<string, unknown>;
  const sampleRate = typeof row.sample_rate === "number" && row.sample_rate > 0
    ? row.sample_rate
    : typeof row.sampleRate === "number" && row.sampleRate > 0
      ? row.sampleRate
      : 16000;

  const parseArray = (items: unknown): TimedTextSpan[] => {
    if (!Array.isArray(items)) return [];
    const spans: TimedTextSpan[] = [];
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const rawText = String(item.text ?? item.word ?? item.token ?? item.char ?? item.label ?? "").trim();
      if (!rawText) continue;
      // 若单条 segment 文本内部本身还包含更细粒度的 MOSS 时间戳，展开之
      const inlineInside = parseInlineTimestampedTranscript(rawText, durationSec);
      if (inlineInside.length >= 2) {
        spans.push(...inlineInside);
        continue;
      }
      const text = stripSpeakerPrefix(rawText);
      if (!text) continue;
      let start: number | null = null;
      let end: number | null = null;
      if (typeof item.start_sample === "number" && typeof item.end_sample === "number") {
        start = item.start_sample / sampleRate;
        end = item.end_sample / sampleRate;
      } else if (typeof item.start_ms === "number" && typeof item.end_ms === "number") {
        start = item.start_ms / 1000;
        end = item.end_ms / 1000;
      } else if (typeof item.start_sec === "number" && typeof item.end_sec === "number") {
        start = item.start_sec;
        end = item.end_sec;
      } else if (typeof item.start_time === "number" && typeof item.end_time === "number") {
        start = item.start_time;
        end = item.end_time;
      } else if (typeof item.start === "number" && typeof item.end === "number") {
        start = item.start;
        end = item.end;
      } else if (Array.isArray(item.timestamp) && item.timestamp.length >= 2) {
        const s = Number(item.timestamp[0]);
        const e = Number(item.timestamp[1]);
        if (Number.isFinite(s) && Number.isFinite(e)) {
          start = s;
          end = e;
        }
      }
      if (start == null || end == null || !Number.isFinite(start) || !Number.isFinite(end)) continue;
      spans.push({ text, start: Math.max(0, start), end: Math.max(start + 0.02, end) });
    }
    return spans.sort((a, b) => a.start - b.start);
  };

  let structured: TimedTextSpan[] = [];
  for (const key of ["words", "items", "alignments", "word_timestamps", "timestamps", "segments", "turns", "utterances"]) {
    const parsed = parseArray(row[key]);
    if (parsed.length) {
      structured = parsed;
      break;
    }
  }
  if (!structured.length && row.result && typeof row.result === "object") {
    structured = extractTimedSpansFromResponse(row.result, durationSec);
  }

  // 同时检查顶层 text 中的行内 MOSS 时间轴：若结构化分段缺失或过粗（仅 0~1 段），优先用行内细粒度时间轴
  const plainText = transcriptionText(row);
  const inline = plainText ? parseInlineTimestampedTranscript(plainText, durationSec) : [];
  if (inline.length > structured.length && (structured.length <= 1 || inline.length >= structured.length * 1.5)) {
    return inline;
  }
  return structured;
}

/**
 * 将带词级时间戳的强制对齐结果映射回原始分行歌词。
 * 因为强制对齐器的输入本身来自已知歌词，按归一化字符游标顺次对应即可实现高精度行首/行尾定位。
 */
export function mapWordTimestampsToLyrics(
  rawLyrics: string,
  wordSpans: TimedTextSpan[],
  durationSec: number,
): SyncedLyricLine[] | null {
  const { entries } = parseStructuredEntries(rawLyrics);
  if (!entries.length || !wordSpans.length) return null;
  const aligned = alignLyricsToTimedSegments(rawLyrics, wordSpans, durationSec);
  return aligned.some((line) => line.matched) ? aligned : null;
}

/**
 * 基于字符级全局单调动态规划（Needleman-Wunsch）将带时间轴的转录结果（如 MOSS-Transcribe-Diarize）精准对齐到已知分行歌词：
 * - 天然支持「多句歌词落在同一条 MOSS 长分段里（多对一）」「一句歌词跨两条分段（一对多）」与断句不一致；
 * - 容忍演唱识别错字、语气词、插话与漏词，并通过全局单调路径避免多遍重复副歌错位；
 * - 对行首/行尾漏字做按字速平滑外推，未直接命中的行在相邻锚点之间按唱词权重插值。
 */
export function alignLyricsToTimedSegments(
  rawLyrics: string,
  rawSpans: TimedTextSpan[],
  durationSec: number,
): SyncedLyricLine[] {
  const { entries, hasLeadingIntro, hasTrailingOutro } = parseStructuredEntries(rawLyrics);
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0
    ? durationSec
    : (rawSpans.at(-1)?.end ?? 180);

  const cleanedSpans = rawSpans
    .map((span) => ({
      text: stripSpeakerPrefix(span.text),
      start: Math.max(0, span.start),
      end: Math.max(span.start + 0.05, span.end),
    }))
    .filter((span) => span.text && Number.isFinite(span.start) && Number.isFinite(span.end))
    .sort((a, b) => a.start - b.start);

  if (!entries.length) {
    return expandTimedSpans(cleanedSpans).map((span, index) => ({
      id: `asr-${index}`,
      text: span.text,
      start: span.start,
      end: Math.max(span.start + 0.3, span.end),
      matched: true,
    }));
  }

  if (!cleanedSpans.length) {
    return estimateLyricsTimeline(rawLyrics, safeDuration).lines;
  }

  // 1. 构建带精确时间戳的 ASR 字符流
  const asrChars: { ch: string; start: number; end: number }[] = [];
  for (const span of cleanedSpans) {
    const norm = normalizeForMatch(span.text);
    if (!norm) continue;
    const len = norm.length;
    const step = (span.end - span.start) / len;
    for (let k = 0; k < len; k += 1) {
      asrChars.push({
        ch: norm[k],
        start: span.start + step * k,
        end: span.start + step * (k + 1),
      });
    }
  }
  if (!asrChars.length) {
    return estimateLyricsTimeline(rawLyrics, safeDuration).lines;
  }

  // 2. 构建展平的已知歌词字符流并记录每行起止索引
  const lyricChars: string[] = [];
  const lineRanges: { startIdx: number; endIdx: number }[] = [];
  for (const entry of entries) {
    const norm = normalizeForMatch(entry.text);
    const startIdx = lyricChars.length;
    for (let k = 0; k < norm.length; k += 1) lyricChars.push(norm[k]);
    lineRanges.push({ startIdx, endIdx: lyricChars.length });
  }

  const N = lyricChars.length;
  const M = asrChars.length;
  if (!N) {
    return estimateLyricsTimeline(rawLyrics, safeDuration).lines;
  }

  // 超长歌曲（> 400万单元）回退到分段级匹配避免内存膨胀
  if (N * M > 4_000_000) {
    return alignLyricsBySpanFallback(entries, cleanedSpans, safeDuration, hasLeadingIntro, hasTrailingOutro);
  }

  // 3. 全局单调字符级 DP（Match +30 / Mismatch -10 / Skip ASR -2 / Skip Lyric -4）
  const MATCH = 30;
  const MISMATCH = -10;
  const SKIP_ASR = -2;
  const SKIP_LYRIC = -4;

  const cols = M + 1;
  let prev = new Int32Array(cols);
  let curr = new Int32Array(cols);
  const trace = new Uint8Array((N + 1) * cols); // 1=diag, 2=up(skip lyric), 3=left(skip asr)

  for (let j = 1; j <= M; j += 1) {
    prev[j] = prev[j - 1] + SKIP_ASR;
    trace[j] = 3;
  }

  for (let i = 1; i <= N; i += 1) {
    const chA = lyricChars[i - 1];
    const rowOffset = i * cols;
    curr[0] = prev[0] + SKIP_LYRIC;
    trace[rowOffset] = 2;

    for (let j = 1; j <= M; j += 1) {
      const diag = prev[j - 1] + (chA === asrChars[j - 1].ch ? MATCH : MISMATCH);
      const up = prev[j] + SKIP_LYRIC;
      const left = curr[j - 1] + SKIP_ASR;

      if (diag >= up && diag >= left) {
        curr[j] = diag;
        trace[rowOffset + j] = 1;
      } else if (up >= left) {
        curr[j] = up;
        trace[rowOffset + j] = 2;
      } else {
        curr[j] = left;
        trace[rowOffset + j] = 3;
      }
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }

  // 4. 回溯出每个歌词字符对齐到的 ASR 字符索引（仅记录真实相等匹配点）
  const matchedAsrIdx = new Int32Array(N).fill(-1);
  let ci = N;
  let cj = M;
  while (ci > 0 || cj > 0) {
    const dir = trace[ci * cols + cj];
    if (dir === 1 && ci > 0 && cj > 0) {
      if (lyricChars[ci - 1] === asrChars[cj - 1].ch) {
        matchedAsrIdx[ci - 1] = cj - 1;
      }
      ci -= 1;
      cj -= 1;
    } else if (dir === 2 && ci > 0) {
      ci -= 1;
    } else if (cj > 0) {
      cj -= 1;
    } else {
      break;
    }
  }

  // 估计全曲平均单字演唱时长（兼容中文字与英文字符，用于边界漏字外推）
  const totalSpanSec = cleanedSpans.reduce((sum, s) => sum + (s.end - s.start), 0);
  const globalCharSec = Math.max(0.05, Math.min(0.45, totalSpanSec / Math.max(1, M)));

  // 5. 把字符级匹配汇总为每句歌词的起止锚点（带离群值剔除与边缘外推）
  const anchors: ({ start: number; end: number } | null)[] = new Array(entries.length).fill(null);
  let matchedLines = 0;

  for (let lineIdx = 0; lineIdx < entries.length; lineIdx += 1) {
    const { startIdx, endIdx } = lineRanges[lineIdx];
    const len = endIdx - startIdx;
    if (len <= 0) continue;

    const hits: { offset: number; start: number; end: number }[] = [];
    for (let k = startIdx; k < endIdx; k += 1) {
      const asrPos = matchedAsrIdx[k];
      if (asrPos >= 0) {
        hits.push({
          offset: k - startIdx,
          start: asrChars[asrPos].start,
          end: asrChars[asrPos].end,
        });
      }
    }
    const minHits = len <= 2 ? 1 : Math.max(2, Math.ceil(len * 0.25));
    if (hits.length < minHits) continue;

    // 剔除偏离该句中位时间过远的孤立偶发单字命中
    const medianTime = hits[Math.floor(hits.length / 2)].start;
    const maxSpread = Math.max(7, len * 0.85);
    const cleanHits = hits.filter((h) => Math.abs(h.start - medianTime) <= maxSpread);
    if (cleanHits.length < minHits) continue;

    const first = cleanHits[0];
    const last = cleanHits[cleanHits.length - 1];
    const spanChars = last.offset - first.offset;
    const localCharSec = spanChars >= 2
      ? Math.max(0.04, Math.min(0.65, (last.end - first.start) / (spanChars + 1)))
      : globalCharSec;

    const lineStart = Math.max(0, first.start - first.offset * localCharSec);
    const trailingChars = len - 1 - last.offset;
    const lineEnd = Math.min(safeDuration, Math.max(lineStart + 0.3, last.end + trailingChars * localCharSec));

    anchors[lineIdx] = { start: lineStart, end: lineEnd };
    matchedLines += 1;
  }

  if (matchedLines === 0) {
    const fallbackStart = cleanedSpans[0]?.start ?? (hasLeadingIntro ? safeDuration * 0.1 : safeDuration * 0.03);
    const fallbackEnd = cleanedSpans.at(-1)?.end ?? (hasTrailingOutro ? safeDuration * 0.9 : safeDuration * 0.96);
    return distributeEntriesInSpan(entries, fallbackStart, Math.max(fallbackStart + 2, fallbackEnd), "asr-fallback");
  }

  return finalizeAnchoredLines(entries, anchors, safeDuration, "aligned");
}

function alignLyricsBySpanFallback(
  entries: ParsedLyricEntry[],
  cleanedSpans: TimedTextSpan[],
  safeDuration: number,
  hasLeadingIntro: boolean,
  hasTrailingOutro: boolean,
): SyncedLyricLine[] {
  const spans = expandTimedSpans(cleanedSpans);
  const n = entries.length;
  const m = spans.length;
  const normLines = entries.map((e) => normalizeForMatch(e.text));
  const normSpans = spans.map((s) => normalizeForMatch(s.text));
  const anchors: ({ start: number; end: number } | null)[] = new Array(n).fill(null);
  let cursor = 0;
  let matched = 0;
  for (let i = 0; i < n; i += 1) {
    let bestIdx = -1;
    let bestScore = 0;
    const limit = Math.min(m, cursor + 12);
    for (let j = cursor; j < limit; j += 1) {
      const score = diceSimilarity(normLines[i], normSpans[j]);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = j;
      }
    }
    if (bestIdx >= 0 && bestScore >= 0.36) {
      anchors[i] = { start: spans[bestIdx].start, end: spans[bestIdx].end };
      cursor = bestIdx + 1;
      matched += 1;
    }
  }
  if (!matched) {
    const fallbackStart = spans[0]?.start ?? (hasLeadingIntro ? safeDuration * 0.1 : safeDuration * 0.03);
    const fallbackEnd = spans.at(-1)?.end ?? (hasTrailingOutro ? safeDuration * 0.9 : safeDuration * 0.96);
    return distributeEntriesInSpan(entries, fallbackStart, Math.max(fallbackStart + 2, fallbackEnd), "asr-fallback");
  }
  return finalizeAnchoredLines(entries, anchors, safeDuration, "aligned");
}

function finalizeAnchoredLines(
  entries: ParsedLyricEntry[],
  anchors: ({ start: number; end: number } | null)[],
  durationSec: number,
  idPrefix: string,
): SyncedLyricLine[] {
  const n = entries.length;
  const safeDuration = Math.max(durationSec, ...anchors.map((a) => a?.end ?? 0), 1);
  const result: SyncedLyricLine[] = new Array(n);

  // 计算整首歌平均每秒权重，用于首尾未命中行的外推
  let anchoredSpan = 0;
  let anchoredWeight = 0;
  const anchorIndices: number[] = [];
  anchors.forEach((a, idx) => {
    if (a) {
      anchorIndices.push(idx);
      anchoredSpan += Math.max(0.4, a.end - a.start);
      anchoredWeight += lyricLineWeight(entries[idx].text);
    }
  });
  const secPerWeight = anchoredWeight > 0 ? Math.max(0.18, Math.min(0.85, anchoredSpan / anchoredWeight)) : 0.35;

  // 1. 填入已命中的行
  for (const idx of anchorIndices) {
    const a = anchors[idx]!;
    result[idx] = {
      id: `${idPrefix}-${idx}`,
      text: entries[idx].text,
      section: entries[idx].section,
      start: Math.max(0, Math.min(safeDuration, a.start)),
      end: Math.max(a.start + 0.3, Math.min(safeDuration, a.end)),
      matched: true,
    };
  }

  // 2. 填补首部未命中行
  const firstIdx = anchorIndices[0];
  if (firstIdx > 0) {
    const targetEnd = result[firstIdx].start;
    const needed = entries.slice(0, firstIdx).reduce((sum, e) => sum + lyricLineWeight(e.text) * secPerWeight, 0);
    const spanStart = Math.max(0, targetEnd - Math.min(targetEnd, needed * 1.15));
    const filled = distributeEntriesInSpan(entries.slice(0, firstIdx), spanStart, Math.max(spanStart + 0.5, targetEnd), `${idPrefix}-head`);
    filled.forEach((line, k) => { result[k] = line; });
  }

  // 3. 填补相邻锚点之间的未命中行
  for (let a = 0; a < anchorIndices.length - 1; a += 1) {
    const left = anchorIndices[a];
    const right = anchorIndices[a + 1];
    if (right - left <= 1) continue;
    const gapStart = result[left].end;
    const gapEnd = Math.max(gapStart + 0.4, result[right].start);
    const slice = entries.slice(left + 1, right);
    const filled = distributeEntriesInSpan(slice, gapStart, gapEnd, `${idPrefix}-mid-${left}`);
    filled.forEach((line, k) => { result[left + 1 + k] = line; });
  }

  // 4. 填补尾部未命中行
  const lastIdx = anchorIndices[anchorIndices.length - 1];
  if (lastIdx < n - 1) {
    const spanStart = result[lastIdx].end;
    const tailEntries = entries.slice(lastIdx + 1);
    const needed = tailEntries.reduce((sum, e) => sum + lyricLineWeight(e.text) * secPerWeight, 0);
    const spanEnd = Math.min(safeDuration, Math.max(spanStart + 0.6, spanStart + needed * 1.15));
    const filled = distributeEntriesInSpan(tailEntries, spanStart, spanEnd, `${idPrefix}-tail`);
    filled.forEach((line, k) => { result[lastIdx + 1 + k] = line; });
  }

  // 5. 保证严格非递减且每行有合理结束时间（延展至下一行开始前的小间隔内）
  for (let idx = 0; idx < n; idx += 1) {
    const current = result[idx];
    const prev = idx > 0 ? result[idx - 1] : null;
    if (prev && current.start < prev.start + 0.15) {
      current.start = Math.min(safeDuration, prev.start + 0.15);
    }
    if (prev && prev.end > current.start) {
      prev.end = Math.max(prev.start + 0.15, current.start);
    }
    if (current.end <= current.start) {
      current.end = Math.min(safeDuration, current.start + 0.5);
    }
  }
  return result;
}

/** 根据播放位置与偏移量，返回当前激活歌词索引与行内进度（0..1）。 */
export function activeLyricAt(
  lines: SyncedLyricLine[],
  currentTimeSec: number,
  offsetSec = 0,
): { index: number; progress: number } {
  if (!lines.length || !Number.isFinite(currentTimeSec)) return { index: -1, progress: 0 };
  const t = currentTimeSec + offsetSec;
  if (t < lines[0].start) return { index: -1, progress: 0 };

  let active = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].start <= t) active = i;
    else break;
  }
  const line = lines[active];
  const nextStart = lines[active + 1]?.start ?? line.end;
  const effectiveEnd = Math.max(line.end, Math.min(nextStart, line.end + 1.2));
  const span = Math.max(0.2, effectiveEnd - line.start);
  const progress = Math.max(0, Math.min(1, (t - line.start) / span));
  return { index: active, progress };
}

function formatLrcTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const centis = Math.floor((safe - Math.floor(safe)) * 100);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(centis).padStart(2, "0")}`;
}

/** 导出标准 / 双语 LRC 文件内容（有译文时采用通用的同时间戳双行格式）。 */
export function formatLyricsToLrc(
  lines: SyncedLyricLine[],
  meta?: { title?: string; artist?: string; album?: string; offsetSec?: number; includeTranslation?: boolean },
): string {
  const out: string[] = [];
  if (meta?.title) out.push(`[ti:${meta.title}]`);
  if (meta?.artist) out.push(`[ar:${meta.artist}]`);
  if (meta?.album) out.push(`[al:${meta.album}]`);
  const offset = meta?.offsetSec ?? 0;
  const includeTrans = meta?.includeTranslation !== false;
  for (const line of lines) {
    const stamp = formatLrcTimestamp(Math.max(0, line.start - offset));
    out.push(`[${stamp}]${line.text}`);
    if (includeTrans && line.translation?.trim()) {
      out.push(`[${stamp}]${line.translation.trim()}`);
    }
  }
  return out.join("\n") + (out.length ? "\n" : "");
}

/** 重新对齐时间戳后尽量保留已有的中文翻译。 */
export function mergeLyricsTranslations(
  nextLines: SyncedLyricLine[],
  previousLines: SyncedLyricLine[],
): SyncedLyricLine[] {
  if (!previousLines.length) return nextLines;
  const byText = new Map<string, string>();
  for (const line of previousLines) {
    if (!line.translation?.trim()) continue;
    const key = normalizeForMatch(line.text);
    if (key && !byText.has(key)) byText.set(key, line.translation.trim());
  }
  return nextLines.map((line, index) => {
    if (line.translation?.trim()) return line;
    const samePos = previousLines[index];
    if (samePos?.translation?.trim() && normalizeForMatch(samePos.text) === normalizeForMatch(line.text)) {
      return { ...line, translation: samePos.translation.trim() };
    }
    const matched = byText.get(normalizeForMatch(line.text));
    return matched ? { ...line, translation: matched } : line;
  });
}

function cleanTranslation(original: string, candidate: unknown): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const cleaned = candidate.trim().replace(/^["「『]|["」』]$/g, "").trim();
  if (!cleaned) return undefined;
  if (normalizeForMatch(cleaned) === normalizeForMatch(original)) return undefined;
  return cleaned;
}

/** 解析大模型返回的逐行中文翻译（兼容 JSON 对象、JSON 数组与编号行文本）。 */
export function parseLyricsTranslationResponse(
  rawText: string,
  originalLines: string[],
): (string | undefined)[] | null {
  const count = originalLines.length;
  if (!count) return [];
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim() ?? trimmed;
  const tryJson = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      const objStart = text.indexOf("{");
      const objEnd = text.lastIndexOf("}");
      if (objStart >= 0 && objEnd > objStart) {
        try {
          return JSON.parse(text.slice(objStart, objEnd + 1));
        } catch {
          /* continue */
        }
      }
      const arrStart = text.indexOf("[");
      const arrEnd = text.lastIndexOf("]");
      if (arrStart >= 0 && arrEnd > arrStart) {
        try {
          return JSON.parse(text.slice(arrStart, arrEnd + 1));
        } catch {
          /* continue */
        }
      }
      return null;
    }
  };

  const parsed = tryJson(fenced);
  if (Array.isArray(parsed) && parsed.length === count) {
    return originalLines.map((orig, i) => cleanTranslation(orig, parsed[i]));
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const list = rec.translations ?? rec.lines ?? rec.lyrics ?? rec.result;
    if (Array.isArray(list) && list.length === count) {
      return originalLines.map((orig, i) => cleanTranslation(orig, list[i]));
    }
    const indexed = originalLines.map((orig, i) => cleanTranslation(orig, rec[String(i)] ?? rec[String(i + 1)]));
    const hits = originalLines.filter((_, i) => String(i) in rec || String(i + 1) in rec).length;
    if (hits >= Math.ceil(count * 0.7)) return indexed;
  }

  // 兜底解析编号行（如 "0: ..." 或 "1. ..."）
  const rawLines = fenced.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  const byNumber = new Map<number, string>();
  let oneBased = false;
  for (const row of rawLines) {
    const m = /^(\d+)\s*[.:：、)\]-]\s*(.*)$/.exec(row);
    if (!m) continue;
    const idx = Number(m[1]);
    if (idx === count) oneBased = true;
    byNumber.set(idx, m[2].trim());
  }
  if (byNumber.size >= Math.ceil(count * 0.7)) {
    const base = oneBased && !byNumber.has(0) ? 1 : 0;
    return originalLines.map((orig, i) => cleanTranslation(orig, byNumber.get(i + base)));
  }

  if (rawLines.length === count) {
    return originalLines.map((orig, i) => cleanTranslation(orig, rawLines[i]));
  }
  return null;
}

function buildTranslationMessages(batch: string[], title: string, style: string): ChatMessage[] {
  const numbered = batch.map((line, i) => `${i}: ${line}`).join("\n");
  return [
    {
      role: "system",
      content:
        "你是专业歌词翻译，擅长把外语或双语歌词逐行翻译成自然、贴合旋律意境的简体中文双语歌词。严格按要求只输出 JSON，不附加解释或 Markdown。",
    },
    {
      role: "user",
      content: [
        title ? `曲名：${title}` : "",
        style ? `风格参考：${style}` : "",
        `请将以下 ${batch.length} 行歌词逐行翻译为简体中文：`,
        "规则：",
        "1. 严格保持 1 对 1 行数对应，返回数组长度必须正好等于输入行数。",
        "2. 译文简洁优美、贴合歌曲情绪与口语节奏，不要加括号注释。",
        "3. 如果某一行本身已经是纯简体中文且无需翻译，该位置返回空字符串 \"\"；若是外语、粤语/繁体或中英混杂句，请翻译为完整自然的简体中文。",
        '4. 只输出一个 JSON 对象，格式为：{"translations":["第0行译文","第1行译文"]}',
        "",
        "待翻译歌词：",
        numbered,
      ]
        .filter(Boolean)
        .join("\n"),
    },
  ];
}

const NON_CHINESE_ADLIB_WORDS = new Set([
  "oh", "ooh", "oooh", "ah", "aah", "ha", "hah", "haha", "la", "na", "da", "ba",
  "ya", "yeah", "yea", "yep", "uh", "uhh", "mm", "mmm", "hm", "hmm", "woah",
  "whoa", "hey", "yo", "ay", "ayy", "eh", "du", "do", "sha", "naa", "laa",
]);

/**
 * 判断同步歌词是否属于非中文内容（或包含明显外语段落），用于决定音乐生成后是否自动调用 AI 生成中文双语歌词。
 * 规则：
 * - 日文假名或韩文谚文出现 >= 3 个字符时直接判为非中文（避免把含汉字的日语/韩语误判为中文）；
 * - 无中文汉字时，存在 >= 2 个有效外语词或 >= 4 个其他语种字母（俄/阿/泰/希/印地等）则判为非中文；
 * - 中外混杂时，仅含 1~2 个常见英文口语词的中文歌仍视为中文，包含多行纯外语段落或外语占主导时才判为非中文。
 */
export function isNonChineseLyrics(lines: readonly Pick<SyncedLyricLine, "text">[]): boolean {
  if (!lines.length) return false;
  let hanCount = 0;
  let kanaCount = 0;
  let hangulCount = 0;
  let latinWords = 0;
  let latinChars = 0;
  let otherLetters = 0;
  let foreignOnlyLines = 0;

  for (const line of lines) {
    const cleaned = line.text.replace(/[\[【][^\]】]+[\]】]/g, " ").trim();
    if (!cleaned) continue;
    const han = (cleaned.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
    const kana = (cleaned.match(/[\u3040-\u309f\u30a0-\u30ff\u31f0-\u31ff]/g) || []).length;
    const hangul = (cleaned.match(/[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/g) || []).length;
    const other = (cleaned.match(/[\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u0900-\u097f\u0370-\u03ff]/g) || []).length;
    const rawLatinWords = cleaned.match(/[A-Za-z\u00c0-\u024f]{2,}/g) || [];
    const meaningfulLatin = rawLatinWords.filter((w) => !NON_CHINESE_ADLIB_WORDS.has(w.toLowerCase()));
    const lineLatinChars = meaningfulLatin.reduce((sum, w) => sum + w.length, 0);

    hanCount += han;
    kanaCount += kana;
    hangulCount += hangul;
    otherLetters += other;
    latinWords += meaningfulLatin.length;
    latinChars += lineLatinChars;

    if (han === 0 && (meaningfulLatin.length >= 2 || other >= 4 || kana >= 2 || hangul >= 2)) {
      foreignOnlyLines += 1;
    }
  }

  if (kanaCount >= 3 || hangulCount >= 3) return true;
  if (hanCount === 0) return latinWords >= 2 || otherLetters >= 4;
  if (foreignOnlyLines >= 2) return true;
  if (latinWords >= 4 && latinChars > hanCount * 1.2) return true;
  if (otherLetters >= 6 && otherLetters > hanCount) return true;
  return false;
}

function cancelledLyricError(operation = "syncMusicLyrics"): AppError {
  return new AppError({
    category: "cancelled",
    code: "cancelled",
    message: "已取消歌词处理",
    operation,
  });
}

/**
 * 调用设置页配置的大模型为同步歌词生成逐行中文翻译（双语歌词）。
 * 长歌词自动按每批 45 行分段翻译，解析失败时自动纠正重试一次。
 */
export async function translateLyricsToChinese(opts: {
  lines: SyncedLyricLine[];
  title?: string;
  style?: string;
  settings: Settings;
  signal?: { cancelled: () => boolean };
  onStage?: (message: string) => void;
}): Promise<{ lines: SyncedLyricLine[]; translatedCount: number; model: string }> {
  const { lines, title = "", style = "", settings, signal, onStage } = opts;
  if (!lines.length) {
    return { lines, translatedCount: 0, model: settings.ai.model };
  }
  const effectiveAi = await resolveEffectiveAi(settings);

  const batchSize = 45;
  const totalBatches = Math.ceil(lines.length / batchSize);
  const translated: (string | undefined)[] = new Array(lines.length).fill(undefined);

  for (let b = 0; b < totalBatches; b += 1) {
    if (signal?.cancelled()) throw cancelledLyricError("translateLyrics");
    const start = b * batchSize;
    const slice = lines.slice(start, start + batchSize).map((line) => line.text);
    onStage?.(totalBatches > 1 ? `正在翻译歌词（${b + 1}/${totalBatches}）…` : "正在生成中文双语歌词…");
    const messages = buildTranslationMessages(slice, title, style);
    let raw = await chatComplete(effectiveAi, messages, signal);
    let parsed = parseLyricsTranslationResponse(raw, slice);
    if (!parsed) {
      if (signal?.cancelled()) throw cancelledLyricError("translateLyrics");
      onStage?.("正在整理翻译格式…");
      raw = await chatComplete(
        effectiveAi,
        [
          ...messages,
          { role: "assistant", content: raw.slice(0, 2000) },
          {
            role: "user",
            content: `请严格只输出一个合法 JSON 对象 {"translations":[...]}，数组长度必须为 ${slice.length}，不要任何其他文字。`,
          },
        ],
        signal,
      );
      parsed = parseLyricsTranslationResponse(raw, slice);
    }
    if (!parsed) {
      throw new AppError({
        category: "operational",
        code: "invalid_output",
        message: "大模型返回的翻译格式无法与歌词逐行对应，请重试或更换模型。",
        operation: "translateLyrics",
      });
    }
    parsed.forEach((value, idx) => {
      translated[start + idx] = value;
    });
  }

  let translatedCount = 0;
  const nextLines = lines.map((line, index) => {
    const trans = translated[index];
    if (trans) translatedCount += 1;
    return { ...line, translation: trans };
  });
  return { lines: nextLines, translatedCount, model: effectiveAi.model };
}

export const MOSS_TRANSCRIBE_FAMILY = "moss_transcribe_diarize";
export const RECOMMENDED_TIMELINE_ASR_PACKAGE_ID = "moss_transcribe_diarize_q8_0";

function hasAsrTimelineCapability(family: ModelFamily): boolean {
  const caps = Array.isArray(family.capabilities?.asr) ? family.capabilities.asr : [];
  return caps.includes("segments") || caps.includes("word_timestamps");
}

function orderedPackagesFor(family: ModelFamily, preferredId?: string): ModelPackage[] {
  const result: ModelPackage[] = [];
  const pushUnique = (pkg?: ModelPackage) => {
    if (pkg && !result.some((item) => item.id === pkg.id)) result.push(pkg);
  };
  if (preferredId) pushUnique(family.packages.find((p) => p.id === preferredId));
  pushUnique(recommendedPackage(family));
  for (const pkg of family.packages) pushUnique(pkg);
  return result;
}

async function findInstalledForcedAligner(settings: Settings) {
  const candidates = modelsForOperation("align").filter((family) => family.family === "qwen3_forced_aligner");
  const preferredId = settings.modelDefaults?.align || "";
  if (preferredId) {
    const preferred = packageById(preferredId);
    if (preferred && preferred.family.family === "qwen3_forced_aligner" && await packageIsInstalled(settings.paths.modelsRoot, preferred.pkg)) {
      return preferred;
    }
  }
  for (const family of candidates) {
    for (const pkg of orderedPackagesFor(family)) {
      if (await packageIsInstalled(settings.paths.modelsRoot, pkg)) {
        return { family, pkg };
      }
    }
  }
  return null;
}

export interface LyricSyncModelChoice {
  kind: "moss" | "timeline_asr" | "aligner" | "asr";
  family: ModelFamily;
  pkg: ModelPackage;
}

/**
 * 为音乐歌词对齐选择最合适的本地时间线模型：
 * 1. 优先 MOSS-Transcribe-Diarize（原生整曲长音频转写 + 精准时间轴，不切碎乐句）；
 * 2. 其次已安装的支持 segments / word_timestamps 的转录模型（如 Whisper / Parakeet / CrisperWhisper）；
 * 3. 若有已知歌词且上述未安装，再看 Qwen3 Forced Aligner；
 * 4. 最后回退到默认/任意已安装转录模型。
 */
export async function selectLyricSyncModel(
  settings: Settings,
  hasKnownLyrics: boolean,
): Promise<LyricSyncModelChoice | null> {
  const asrFamilies = modelsForOperation("asr");
  const configuredAsrId = settings.modelDefaults?.asr || "";

  // 1. 优先 MOSS-Transcribe-Diarize（整曲自带时间线）
  const mossFamily = asrFamilies.find((family) => family.family === MOSS_TRANSCRIBE_FAMILY);
  if (mossFamily) {
    for (const pkg of orderedPackagesFor(mossFamily, configuredAsrId)) {
      if (await packageIsInstalled(settings.paths.modelsRoot, pkg)) {
        return { kind: "moss", family: mossFamily, pkg };
      }
    }
  }

  // 2. 其他支持 segments / word_timestamps 的转录模型（优先用户默认转录模型）
  if (configuredAsrId) {
    const configured = packageById(configuredAsrId);
    if (
      configured &&
      hasAsrTimelineCapability(configured.family) &&
      await packageIsInstalled(settings.paths.modelsRoot, configured.pkg)
    ) {
      return { kind: "timeline_asr", family: configured.family, pkg: configured.pkg };
    }
  }
  for (const family of asrFamilies) {
    if (family.family === MOSS_TRANSCRIBE_FAMILY || !hasAsrTimelineCapability(family)) continue;
    for (const pkg of orderedPackagesFor(family)) {
      if (await packageIsInstalled(settings.paths.modelsRoot, pkg)) {
        return { kind: "timeline_asr", family, pkg };
      }
    }
  }

  // 3. 强制对齐器（已知歌词场景）
  if (hasKnownLyrics) {
    const aligner = await findInstalledForcedAligner(settings);
    if (aligner) return { kind: "aligner", ...aligner };
  }

  // 4. 兜底：任意已安装的默认/可用转录模型
  const fallback = await referenceTranscriptionModel(settings).catch(() => undefined);
  if (fallback?.installed) {
    return { kind: "asr", family: fallback.family, pkg: fallback.pkg };
  }
  return null;
}

export interface SyncMusicLyricsOptions {
  audioPath: string;
  rawLyrics: string;
  durationSec: number;
  settings: Settings;
  signal?: { cancelled: () => boolean };
  unloadBeforeLoad?: boolean;
  onStage?: (message: string) => void;
}

/**
 * 使用本地已安装模型为音乐做真实声学歌词对齐（独占引擎会话）：
 * - 优先使用 MOSS-Transcribe-Diarize 整曲一次性输出精准时间轴，再用字符级全局单调 DP 对齐到每行歌词；
 * - 若未安装 MOSS，则顺次使用其他带时间戳的转录模型、Qwen3 Forced Aligner 或兜底分块 ASR；
 * - 无原始歌词时直接将模型识别出的时间轴转换为同步歌词。
 */
export function syncMusicLyricsWithModel(opts: SyncMusicLyricsOptions): Promise<SyncedLyricsData> {
  return withEngineSession(() => syncMusicLyricsWithinSession(opts));
}

/** 在 [fromSec, toSec] 里找最安静的 0.4 秒，从那里切开不会切断正在唱的字。 */
export function quietestSplitSec(samples: Float32Array, rate: number, fromSec: number, toSec: number): number {
  const windowSec = 0.4;
  const size = Math.max(1, Math.round(rate * windowSec));
  const step = Math.max(1, Math.round(size / 4));
  const first = Math.max(0, Math.floor(fromSec * rate));
  const last = Math.min(samples.length, Math.ceil(toSec * rate)) - size;
  let best = (fromSec + toSec) / 2;
  let bestEnergy = Infinity;
  for (let at = first; at <= last; at += step) {
    let energy = 0;
    for (let i = at; i < at + size; i += 1) energy += samples[i] * samples[i];
    if (energy < bestEnergy) {
      bestEnergy = energy;
      best = (at + size / 2) / rate;
    }
  }
  return best;
}

/** 整段识别为空时，长于这个长度就从中间切开重试：MOSS 听长音频有时一开口就结束，切短后正常。 */
const RETRY_EMPTY_SEC = 60;

/**
 * 在已有 `withEngineSession` 会话内执行歌词时间线识别（避免嵌套互斥锁死锁），
 * 供 `executeMusicJob` 生成完音频后直接串联 MOSS 识别使用。
 */
export async function syncMusicLyricsWithinSession(opts: SyncMusicLyricsOptions): Promise<SyncedLyricsData> {
  const { audioPath, rawLyrics, durationSec, settings, signal, unloadBeforeLoad, onStage } = opts;
  if (signal?.cancelled()) throw cancelledLyricError();
  const hasKnownLyrics = parseStructuredEntries(rawLyrics).entries.length > 0;
  const choice = await selectLyricSyncModel(settings, hasKnownLyrics);

  if (!choice) {
    throw new AppError({
      category: "operational",
      code: "model_missing",
      message: "精准歌词对齐推荐使用 MOSS-Transcribe-Diarize（原生带时间线），请先安装该模型或其他转录模型。",
      operation: "syncMusicLyrics",
      details: RECOMMENDED_TIMELINE_ASR_PACKAGE_ID,
    });
  }

  if (signal?.cancelled()) throw cancelledLyricError();
  await ensureEngineReady(signal);
  if (signal?.cancelled()) throw cancelledLyricError();
  const pending = await createPending(`music-lyric-sync-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    if (unloadBeforeLoad) {
      await unloadAll().catch(() => undefined);
    }
    // 伴奏会干扰识别，整首歌直接听经常什么都识别不出来：装了分离模型就先提取人声
    let vocalsPath = "";
    const separator = await resolveVocalSeparationModel(settings, LYRIC_VOCAL_SEP_PACKAGE_ID).catch(() => null);
    if (separator?.installed) {
      onStage?.("正在分离人声…");
      try {
        vocalsPath = await separateVocals(audioPath, pending, separator, settings);
      } catch (err) {
        if (isCancelled(err)) throw err;
        console.warn("分离人声失败，改用原曲识别歌词", err);
      }
      await unloadAll().catch(() => undefined);
      if (signal?.cancelled()) throw cancelledLyricError();
    }
    onStage?.("正在准备音频…");
    let decoded: { samples: Float32Array; sampleRate: number } = { samples: new Float32Array(), sampleRate: 16000 };
    let wav16 = "";
    const useSource = async (sourcePath: string) => {
      try {
        decoded = await loadMonoSamples(sourcePath, 16000, signal);
        if (signal?.cancelled()) throw cancelledLyricError();
        if (!decoded.samples.length) {
          throw new AppError({
            category: "operational",
            code: "input",
            message: "源文件中没有有效声音",
            operation: "syncMusicLyrics",
          });
        }
        wav16 = `${pending}\\source_16k.wav`;
        await native.writeBytes(wav16, bytesToBase64(encodePcm16Wav(decoded.samples, decoded.sampleRate || 16000)));
      } catch (err) {
        if (isCancelled(err)) throw err;
        wav16 = await ensureMonoWav(sourcePath, pending, 16000);
        decoded = await loadMonoSamples(wav16, 16000, signal);
      }
    };
    if (vocalsPath) {
      try {
        await useSource(vocalsPath);
      } catch (err) {
        if (isCancelled(err)) throw err;
        console.warn("分离出的人声无法读取，改用原曲识别歌词", err);
        vocalsPath = "";
      }
    }
    if (!vocalsPath) await useSource(audioPath);
    if (signal?.cancelled()) throw cancelledLyricError();

    const modelLabel = choice.pkg.display_name || choice.family.display_name;

    // 强制对齐分支
    if (choice.kind === "aligner" && hasKnownLyrics) {
      onStage?.(`正在使用 ${modelLabel} 精准对齐歌词…`);
      await ensureLoaded(choice.family, choice.pkg, settings.paths.modelsRoot, "align");
      if (signal?.cancelled()) throw cancelledLyricError();
      const cleanText = parseStructuredEntries(rawLyrics).entries.map((e) => e.text).join("\n");
      const alignedJson = await enginePost(
        "/v1/tasks/run",
        buildGenericRunBody({
          model: choice.pkg.id,
          audio: winToPosix(wav16),
          text: cleanText,
          options: { clamp_timestamps_to_audio: true },
        }),
        300_000,
      );
      const wordSpans = extractTimedSpansFromResponse(alignedJson, durationSec);
      const mapped = mapWordTimestampsToLyrics(rawLyrics, wordSpans, durationSec);
      if (mapped?.length) {
        return {
          source: "aligned",
          lines: mapped,
          model: modelLabel,
          updatedAt: new Date().toISOString(),
        };
      }
      throw new AppError({
        category: "operational",
        code: "empty",
        message: "强制对齐未能匹配到有效演唱时间点，建议安装 MOSS-Transcribe-Diarize 后重新对齐。",
        operation: "syncMusicLyrics",
      });
    }

    // MOSS-Transcribe-Diarize / 带时间线 ASR / 兜底 ASR 分支
    onStage?.(`正在加载 ${modelLabel}…`);
    await ensureLoaded(choice.family, choice.pkg, settings.paths.modelsRoot, "asr");
    if (signal?.cancelled()) throw cancelledLyricError();
    const rate = decoded.sampleRate || 16000;
    const totalSec = decoded.samples.length > 0 ? decoded.samples.length / rate : durationSec;
    const instruct = choice.family.family === "audio_flamingo"
      ? "Transcribe only the sung lyrics from this music. Preserve line breaks. Do not describe the music."
      : undefined;

    const splitAt = (startSec: number, endSec: number) => {
      const middle = (startSec + endSec) / 2;
      const reach = Math.min(10, (endSec - startSec) / 6);
      return quietestSplitSec(decoded.samples, rate, middle - reach, middle + reach);
    };
    const transcribeSlice = async (
      startSec: number,
      endSec: number,
      fullWavPath?: string,
      depth = 0,
    ): Promise<TimedTextSpan[]> => {
      if (signal?.cancelled()) throw cancelledLyricError();
      const spanDur = Math.max(0.5, endSec - startSec);
      let fileToSend = fullWavPath;
      if (!fileToSend) {
        const slice = decoded.samples.subarray(
          Math.floor(startSec * rate),
          Math.min(decoded.samples.length, Math.floor(endSec * rate)),
        );
        if (slice.length < rate * 0.5) return [];
        const chunkPath = `${pending}\\chunk-${Math.round(startSec * 1000)}.wav`;
        await native.writeBytes(chunkPath, bytesToBase64(encodePcm16Wav(slice, rate)));
        fileToSend = chunkPath;
      }
      try {
        const res = await native.transcribe(choice.pkg.id, fileToSend, undefined, true, instruct);
        const spans = extractTimedSpansFromResponse(res, spanDur);
        if (spans.length) {
          return spans.map((span) => ({
            text: span.text,
            start: startSec + span.start,
            end: startSec + span.end,
          }));
        }
        const plain = stripSpeakerPrefix(transcriptionText(res));
        if (!plain) {
          if (spanDur <= RETRY_EMPTY_SEC) return [];
          const mid = splitAt(startSec, endSec);
          return [
            ...(await transcribeSlice(startSec, mid, undefined, depth + 1)),
            ...(await transcribeSlice(mid, endSec, undefined, depth + 1)),
          ];
        }
        return [{ text: plain, start: startSec, end: endSec }];
      } catch (err) {
        if (isCancelled(err)) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const retryable = /max_tokens|EOS|context/i.test(msg);
        if (!retryable || depth >= 2 || spanDur <= 15) throw err;
        const mid = splitAt(startSec, endSec);
        return [
          ...(await transcribeSlice(startSec, mid, undefined, depth + 1)),
          ...(await transcribeSlice(mid, endSec, undefined, depth + 1)),
        ];
      }
    };

    const collected: TimedTextSpan[] = [];
    let chunkError: unknown;
    const collect = async () => {
      if (choice.kind === "moss" && totalSec <= 360) {
        // MOSS-Transcribe-Diarize 支持整首歌曲一次完整转写并自带精准时间线，避免切块打断乐句
        onStage?.(`正在用 ${choice.family.display_name} 提取整曲时间线…`);
        collected.push(...(await transcribeSlice(0, totalSec, wav16)));
      } else {
        // 其他短窗模型按窗口分块；纯文本 ASR 用更细窗口减少时间粒度误差
        const windowSec = choice.kind === "moss" ? 240 : choice.kind === "timeline_asr" ? 45 : 22;
        const totalChunks = Math.max(1, Math.ceil(totalSec / windowSec));
        for (let idx = 0; idx < totalChunks; idx += 1) {
          if (signal?.cancelled()) throw cancelledLyricError();
          const start = idx * windowSec;
          const end = Math.min(totalSec, start + windowSec);
          onStage?.(`正在用 ${choice.family.display_name} 提取时间线（${idx + 1}/${totalChunks}）…`);
          try {
            collected.push(...(await transcribeSlice(start, end)));
          } catch (err) {
            if (isCancelled(err)) throw err;
            chunkError ??= err;
          }
        }
      }
    };
    await collect();
    if (!collected.length && vocalsPath) {
      // 分离偶尔会把人声一起去掉，再听一遍原曲
      onStage?.("人声轨没有识别到歌词，正在改听原曲…");
      await useSource(audioPath);
      await collect();
    }

    if (!collected.length) {
      // 每一段都是报错而不是没听到人声时，把真正的原因告诉用户
      if (chunkError) throw chunkError;
      throw new AppError({
        category: "operational",
        code: "empty",
        message: "未能从音频中识别出清晰人声歌词，可继续使用智能同步或手动微调时间偏移。",
        operation: "syncMusicLyrics",
      });
    }

    if (hasKnownLyrics) {
      const aligned = alignLyricsToTimedSegments(rawLyrics, collected, totalSec);
      return {
        source: "aligned",
        lines: aligned,
        model: modelLabel,
        updatedAt: new Date().toISOString(),
      };
    }

    // 原始任务没有歌词时，直接基于时间线识别结果生成结构化同步歌词
    const formatted = await structureRecognizedLyrics({
      sample_rate: rate,
      segments: collected.map((span) => ({
        start_sample: Math.round(span.start * rate),
        end_sample: Math.round(span.end * rate),
        text: span.text,
      })),
    }, settings, signal, onStage);
    const synced = alignLyricsToTimedSegments(formatted || collected.map((s) => s.text).join("\n"), collected, totalSec);
    return {
      source: "asr" as LyricSyncSource,
      lines: synced,
      model: modelLabel,
      updatedAt: new Date().toISOString(),
    };
  } finally {
    await native.removePath(pending).catch(() => undefined);
  }
}
