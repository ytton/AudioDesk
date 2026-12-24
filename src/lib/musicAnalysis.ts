import { ensureMonoWav, withSampleRateRetry } from "./audioPrep";
import { packageById } from "./catalog";
import { engineRun, ensureEngineReady, ensureLoaded, packageIsInstalled, winToPosix, withEngineSession } from "./engineApi";
import { modelsForOperation, orderedModelPackages } from "./modelDefaults";
import { audioTask } from "./modelOptions";
import { AppError, native } from "./native";
import { referenceTranscriptionModel } from "./referenceTranscription";
import { createPending } from "./results";
import { buildGenericRunBody, parseGenericRun } from "./runProtocol";
import type { LyricLineTiming } from "./musicLyricsMatch";
import type { ModelFamily, ModelPackage, MusicStyleAnalysis, Settings } from "./types";

export const MUSIC_STYLE_PACKAGE_ID = "moss_music_style_q4";
export const RECOMMENDED_ASR_PACKAGE_ID = "qwen3_asr_1_7b_q8_0";
export const RECOMMENDED_VOCAL_SEP_PACKAGE_ID = "bs_roformer_q8_0";
/** 识别歌词只求人声够清楚：HTDemucs 比 RoFormer 快三倍多、体积只有三分之一，识别准确率够用。 */
export const LYRIC_VOCAL_SEP_PACKAGE_ID = "htdemucs_q8_0";

export interface LabelingModelsStatus {
  style: { packageId: string; name: string; installed: boolean };
  asr: { packageId: string; name: string; installed: boolean };
  vocalSep: { packageId: string; name: string; installed: boolean };
}

export interface RecognizedMusicLyrics {
  lyrics: string;
  lineTimings: LyricLineTiming[];
}

interface TranscriptionSegment {
  start_sample: number;
  end_sample: number;
  text: string;
}

export interface SungLine {
  text: string;
  /** 与上一句之间的停顿（秒）；同一段识别结果拆出来的句子记 0。 */
  gap: number;
}

export interface FormattedSection {
  label: string;
  lines: string[];
}

const SECTION_TAG = /^[\[【]\s*(intro|verse(?:\s*\d+)?|pre[\s-]*chorus|chorus|refrain|bridge|interlude|instrumental|outro|前奏|引子|主歌(?:\s*\d+)?|预副歌|副歌|桥段|间奏|尾奏|结尾)\s*[\]】]\s*(.*)$/i;

function operationError(code: string, message: string): AppError {
  return new AppError({ category: "operational", code, message, operation: "musicAnalysis" });
}

export function transcriptionText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return "";
  const row = value as Record<string, unknown>;
  for (const key of ["text", "transcript", "caption", "answer", "content"]) {
    if (typeof row[key] === "string" && row[key].trim()) return row[key].trim();
  }
  const choices = row.choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue;
      const item = choice as Record<string, unknown>;
      if (typeof item.text === "string" && item.text.trim()) return item.text.trim();
      const message = item.message;
      if (message && typeof message === "object") {
        const content = (message as Record<string, unknown>).content;
        if (typeof content === "string" && content.trim()) return content.trim();
      }
    }
  }
  return "";
}

function cleanLyricLine(value: string): string {
  return value
    .replace(/^```(?:text|lyrics)?\s*/i, "")
    .replace(/```$/i, "")
    .replace(/^\s*[-*•]\s+/, "")
    .replace(/\s+/g, " ")
    .replace(/[，,。！？!?；;]+$/g, "")
    .trim();
}

function splitLyricLines(value: string): string[] {
  const result: string[] = [];
  for (const rawLine of value.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || /^```(?:text|lyrics)?$/i.test(line)) continue;
    const sentences = line.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [line];
    for (const sentence of sentences) {
      const chunks = sentence.length > 32 ? sentence.split(/[，,]+/) : [sentence];
      for (const chunk of chunks) {
        const cleaned = cleanLyricLine(chunk);
        if (cleaned) result.push(cleaned);
      }
    }
  }
  return result;
}

function canonicalSectionLabel(value: string): string | null {
  const compact = value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  const verse = /^(?:verse|主歌)\s*(\d+)?$/.exec(compact);
  if (verse) return verse[1] ? `Verse ${verse[1]}` : "Verse";
  if (["intro", "前奏", "引子"].includes(compact)) return "Intro";
  if (["pre chorus", "预副歌"].includes(compact)) return "Pre-Chorus";
  if (["chorus", "refrain", "副歌"].includes(compact)) return "Chorus";
  if (["bridge", "桥段"].includes(compact)) return "Bridge";
  if (["interlude", "instrumental", "间奏"].includes(compact)) return "Interlude";
  if (["outro", "尾奏", "结尾"].includes(compact)) return "Outro";
  return null;
}

export function formatSections(sections: FormattedSection[]): string {
  const merged: FormattedSection[] = [];
  for (const section of sections) {
    const lines = section.lines.map(cleanLyricLine).filter(Boolean);
    const previous = merged[merged.length - 1];
    if (previous && previous.label === section.label && section.label !== "Chorus") previous.lines.push(...lines);
    else merged.push({ label: section.label, lines });
  }
  return merged.map((section) => `[${section.label}]${section.lines.length ? `\n${section.lines.join("\n")}` : ""}`).join("\n\n");
}

function normalizeTaggedLyrics(text: string): string | null {
  const sections: { label: string; lines: string[] }[] = [];
  let current: { label: string; lines: string[] } | null = null;
  let sawTag = false;
  const untagged: string[] = [];

  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    const match = SECTION_TAG.exec(rawLine.trim());
    if (match) {
      const label = canonicalSectionLabel(match[1]);
      if (label) {
        sawTag = true;
        current = { label, lines: [] };
        sections.push(current);
        if (match[2]) current.lines.push(...splitLyricLines(match[2]));
        continue;
      }
    }
    const lines = splitLyricLines(rawLine);
    if (current) current.lines.push(...lines);
    else untagged.push(...lines);
  }
  if (!sawTag) return null;
  if (untagged.length) sections.unshift({ label: "Intro", lines: untagged });

  let verseNumber = 0;
  return formatSections(sections.map((section) => {
    if (section.label !== "Verse") return section;
    verseNumber += 1;
    return { ...section, label: `Verse ${verseNumber}` };
  }));
}

function transcriptionSegments(value: unknown): { segments: TranscriptionSegment[]; sampleRate: number } {
  if (!value || typeof value !== "object") return { segments: [], sampleRate: 16000 };
  const row = value as Record<string, unknown>;
  const sampleRate = typeof row.sample_rate === "number" && row.sample_rate > 0 ? row.sample_rate : 16000;
  if (!Array.isArray(row.segments)) return { segments: [], sampleRate };
  const segments = row.segments.flatMap((item): TranscriptionSegment[] => {
    if (!item || typeof item !== "object") return [];
    const segment = item as Record<string, unknown>;
    const start = Number(segment.start_sample);
    const end = Number(segment.end_sample);
    const text = typeof segment.text === "string" ? segment.text.trim() : "";
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !text) return [];
    return [{ start_sample: start, end_sample: end, text }];
  });
  return { segments: segments.sort((a, b) => a.start_sample - b.start_sample), sampleRate };
}

function lyricLineTimings(value: unknown): LyricLineTiming[] {
  const parsed = transcriptionSegments(value);
  return parsed.segments.flatMap((segment) => {
    const lines = splitLyricLines(segment.text);
    if (!lines.length) return [];
    const start = segment.start_sample / parsed.sampleRate;
    const end = segment.end_sample / parsed.sampleRate;
    const span = Math.max(0, end - start);
    return lines.map((text, index) => ({ text, start: start + (span * index) / lines.length }));
  });
}

function sungLines(segments: TranscriptionSegment[], sampleRate: number): SungLine[] {
  let previousEnd: number | null = null;
  return segments.flatMap((segment) => {
    const texts = splitLyricLines(segment.text);
    if (!texts.length) return [];
    const gap = previousEnd === null ? 0 : Math.max(0, (segment.start_sample - previousEnd) / sampleRate);
    previousEnd = segment.end_sample;
    return texts.map((text, index) => ({ text, gap: index ? 0 : gap }));
  });
}

/** 一首歌平常的句间停顿。慢歌每句之间都会停两三秒，不能拿固定秒数当段落间隔。 */
function typicalGap(lines: SungLine[]): number {
  const gaps = lines.slice(1).map((line) => line.gap).sort((a, b) => a - b);
  return gaps.length ? gaps[Math.floor((gaps.length - 1) / 2)] : 0;
}

/** 段落起点（行号）：停顿明显长于这首歌平常的句间停顿。 */
function sectionBreaks(lines: SungLine[]): number[] {
  const threshold = Math.max(1.6, typicalGap(lines) * 2);
  const breaks = lines.flatMap((line, index) => (index > 0 && line.gap >= threshold ? [index] : []));
  if (lines.length < 8) return breaks;
  // 整首歌里孤零零的一句不单独成段，并到停顿较短的那一边
  for (let index = 0; index <= breaks.length; index += 1) {
    const start = index ? breaks[index - 1] : 0;
    const end = breaks[index] ?? lines.length;
    if (end - start !== 1 || !breaks.length) continue;
    const joinNext = index === 0 || (index < breaks.length && lines[end].gap <= lines[start].gap);
    breaks.splice(joinNext ? index : index - 1, 1);
    index = -1;
  }
  return breaks;
}

function normalizedLyrics(lines: string[]): string {
  return lines.join("\n").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function diceSimilarity(left: string, right: string): number {
  if (left === right) return left ? 1 : 0;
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

/** 找全曲重复出现的几句，当作副歌。 */
function repeatedPassage(lines: string[]): { length: number; occurrences: number[] } | null {
  if (lines.length < 6) return null;
  let best: { length: number; occurrences: number[]; score: number } | null = null;
  const maxLength = Math.min(6, Math.floor(lines.length / 2));
  for (let length = maxLength; length >= 2; length -= 1) {
    for (let start = 0; start + length <= lines.length; start += 1) {
      const needle = normalizedLyrics(lines.slice(start, start + length));
      if (needle.length < 8) continue;
      const occurrences = [start];
      for (let next = start + length; next + length <= lines.length; next += 1) {
        const candidate = normalizedLyrics(lines.slice(next, next + length));
        if (diceSimilarity(needle, candidate) >= 0.9) {
          occurrences.push(next);
          next += length - 1;
        }
      }
      if (occurrences.length < 2) continue;
      const score = length * occurrences.length * Math.min(needle.length, 80);
      if (!best || score > best.score) best = { length, occurrences, score };
    }
  }
  return best;
}

function chorusRanges(lines: SungLine[], breaks: number[]): { start: number; end: number }[] {
  const passage = repeatedPassage(lines.map((line) => line.text));
  if (!passage) return [];
  return passage.occurrences.map((start, index) => {
    const end = start + passage.length;
    const limit = passage.occurrences[index + 1] ?? lines.length;
    const pause = breaks.find((at) => at > end && at <= limit);
    const tail = (pause ?? limit) - end;
    // 副歌后面紧跟一两句就停顿，多半是副歌里每次换词的结尾
    if (pause !== undefined && tail <= 2 && !breaks.includes(end)) return { start, end: pause };
    // 只有开头两三句重复、后面换词的副歌，按常见的四句一段补齐
    const missing = 4 - passage.length;
    if (missing > 0 && tail >= missing + 2 && !breaks.some((at) => at >= end && at < end + missing)) return { start, end: end + missing };
    return { start, end };
  });
}

function classifyLines(lines: SungLine[]): FormattedSection[] {
  const breaks = sectionBreaks(lines);
  const choruses = chorusRanges(lines, breaks);
  const sections: FormattedSection[] = [{ label: "Intro", lines: [] }];
  const texts = (start: number, end: number) => lines.slice(start, end).map((line) => line.text);
  let verseNumber = 0;

  const addPlain = (start: number, end: number, afterChorus: number) => {
    const isOutro = choruses.length > 0 && afterChorus === choruses.length;
    const isBridge = choruses.length >= 3 && afterChorus === choruses.length - 1;
    let from = start;
    for (let at = start + 1; at <= end; at += 1) {
      // 没有重复段落可参考时，唱满四句后稍长的停顿也算换段
      const softBreak = !choruses.length && at < end && at - from >= 4 && lines[at].gap >= Math.max(0.55, typicalGap(lines) * 2);
      if (at < end && !breaks.includes(at) && !softBreak) continue;
      const label = isOutro ? "Outro" : isBridge ? "Bridge" : `Verse ${(verseNumber += 1)}`;
      sections.push({ label, lines: texts(from, at) });
      from = at;
    }
  };

  let cursor = 0;
  choruses.forEach((chorus, index) => {
    if (chorus.start > cursor) addPlain(cursor, chorus.start, index);
    // 主歌唱完停一下、再接两句就进副歌，这两句是预副歌
    const [verse, lead] = sections.slice(-2);
    if (lead.label.startsWith("Verse") && verse.label.startsWith("Verse") && lead.lines.length === 2 && verse.lines.length >= 3) {
      lead.label = "Pre-Chorus";
      verseNumber -= 1;
    }
    sections.push({ label: "Chorus", lines: texts(chorus.start, chorus.end) });
    cursor = chorus.end;
  });
  if (cursor < lines.length) addPlain(cursor, lines.length, choruses.length);
  return sections;
}

export interface SongStructure { lines: SungLine[]; sections: FormattedSection[] }

export function sameLyric(left: string, right: string): boolean {
  return diceSimilarity(normalizedLyrics([left]), normalizedLyrics([right])) >= 0.82;
}

/** 识别结果按停顿和重复切出的基础分段；识别模型已自带段落标记时返回 null。 */
export function recognizedStructure(value: unknown): SongStructure | null {
  const parsed = transcriptionSegments(value);
  const text = transcriptionText(value) || parsed.segments.map((segment) => segment.text).join("\n");
  if (!text || normalizeTaggedLyrics(text) || normalizeTaggedLyrics(parsed.segments.map((segment) => segment.text).join("\n"))) return null;
  const lines = parsed.segments.length
    ? sungLines(parsed.segments, parsed.sampleRate)
    : splitLyricLines(text).map((line) => ({ text: line, gap: 0 }));
  return { lines, sections: classifyLines(lines) };
}

/** Convert detailed ASR output into sectioned lyrics suitable for music generation. */
export function formatRecognizedLyrics(value: unknown): string {
  const parsed = transcriptionSegments(value);
  const text = transcriptionText(value) || parsed.segments.map((segment) => segment.text).join("\n");
  if (!text) return "";
  const tagged = normalizeTaggedLyrics(text)
    ?? normalizeTaggedLyrics(parsed.segments.map((segment) => segment.text).join("\n"));
  if (tagged) return tagged;

  return formatSections(recognizedStructure(value)?.sections ?? []);
}

async function withPreparedAudio<T>(file: string, sampleRate: number | null, run: (wav: string) => Promise<T>) {
  const pending = await createPending(`music-analysis-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    return await run(await ensureMonoWav(file, pending, sampleRate));
  } finally {
    await native.removePath(pending).catch(() => undefined);
  }
}

export function recognizeMusicLyricsDetailed(file: string, settings: Settings): Promise<RecognizedMusicLyrics> {
  return withEngineSession(() => recognizeMusicLyricsJob(file, settings));
}

async function recognizeMusicLyricsJob(file: string, settings: Settings): Promise<RecognizedMusicLyrics> {
  const hit = await referenceTranscriptionModel(settings);
  if (!hit) throw operationError("model", "没有可用的歌词识别模型，请先安装转录模型。 ");
  if (!hit.installed) {
    throw new AppError({
      category: "operational",
      code: "model_missing",
      message: `歌词识别需要先安装 ${hit.pkg.display_name || hit.pkg.id}。`,
      operation: "musicAnalysis",
      details: hit.pkg.id,
    });
  }
  await ensureEngineReady();
  await ensureLoaded(hit.family, hit.pkg, settings.paths.modelsRoot, "asr");
  return withPreparedAudio(file, 16000, async (wav) => {
    const instruct = hit.family.family === "audio_flamingo"
      ? "Transcribe only the sung lyrics from this music. Preserve line breaks and section changes. Do not describe the music."
      : undefined;
    const response = await native.transcribe(hit.pkg.id, wav, undefined, true, instruct);
    const lyrics = formatRecognizedLyrics(response);
    if (!lyrics) throw operationError("empty", "识别模型没有返回歌词，请换一首人声更清晰的音频后重试。");
    return { lyrics, lineTimings: lyricLineTimings(response) };
  });
}

export async function recognizeMusicLyrics(file: string, settings: Settings): Promise<string> {
  return (await recognizeMusicLyricsDetailed(file, settings)).lyrics;
}

export type VocalSeparationModel = { family: ModelFamily; pkg: ModelPackage; installed: boolean };

export async function resolveVocalSeparationModel(
  settings: Settings,
  recommendedId = RECOMMENDED_VOCAL_SEP_PACKAGE_ID,
): Promise<VocalSeparationModel | null> {
  const available = modelsForOperation("separate");
  const preferredId = settings.modelDefaults?.separate || recommendedId;
  const ordered = orderedModelPackages(available, preferredId);
  for (const hit of ordered) {
    if (await packageIsInstalled(settings.paths.modelsRoot, hit.pkg)) {
      return { ...hit, installed: true };
    }
  }
  const fallback = packageById(recommendedId) ?? ordered[0];
  return fallback ? { ...fallback, installed: false } : null;
}

/** 检查 LoRA 数据集打标所需的本地模型安装状态（曲风识别 + ASR 歌词转录 + 可选人声分离）。 */
export async function checkLabelingModelsStatus(settings: Settings): Promise<LabelingModelsStatus> {
  const root = settings.paths.modelsRoot;
  const styleHit = packageById(MUSIC_STYLE_PACKAGE_ID);
  const styleInstalled = styleHit ? await packageIsInstalled(root, styleHit.pkg) : false;

  const asrHit = await referenceTranscriptionModel(settings).catch(() => undefined);
  const fallbackAsr = packageById(RECOMMENDED_ASR_PACKAGE_ID);
  const asrInfo = asrHit
    ? {
        packageId: asrHit.pkg.id,
        name: asrHit.pkg.display_name || asrHit.pkg.id,
        installed: asrHit.installed,
      }
    : {
        packageId: fallbackAsr?.pkg.id || RECOMMENDED_ASR_PACKAGE_ID,
        name: fallbackAsr?.pkg.display_name || "Qwen3-ASR 1.7B",
        installed: false,
      };

  const sepHit = await resolveVocalSeparationModel(settings);
  const sepInfo = sepHit
    ? {
        packageId: sepHit.pkg.id,
        name: sepHit.pkg.display_name || sepHit.pkg.id,
        installed: sepHit.installed,
      }
    : {
        packageId: RECOMMENDED_VOCAL_SEP_PACKAGE_ID,
        name: "BS-Roformer 人声分离",
        installed: false,
      };

  return {
    style: {
      packageId: styleHit?.pkg.id || MUSIC_STYLE_PACKAGE_ID,
      name: styleHit?.pkg.display_name || "MOSS Music 曲风识别",
      installed: styleInstalled,
    },
    asr: asrInfo,
    vocalSep: sepInfo,
  };
}

/** 分离出人声并存到 pending 目录，返回文件路径。调用方负责引擎会话。 */
export async function separateVocals(
  file: string,
  pending: string,
  sep: VocalSeparationModel,
  settings: Settings,
): Promise<string> {
  await ensureLoaded(sep.family, sep.pkg, settings.paths.modelsRoot, audioTask(sep.family, "separate"));
  const json = await withSampleRateRetry(file, pending, file, (audioPath) =>
    engineRun(buildGenericRunBody({ model: sep.pkg.id, audio: winToPosix(audioPath) }), pending, 600_000),
  );
  const { tracks } = parseGenericRun(json, "vocals.wav");
  const vocals = tracks.find((t) => /vocal/i.test(t.name)) ?? tracks[0];
  if (vocals?.path) return vocals.path;
  if (!vocals?.base64) throw operationError("empty", "人声分离未返回有效人声音轨");
  const dest = `${pending}\\vocals.wav`;
  await native.writeBytes(dest, vocals.base64);
  return dest;
}

/** 先提取纯人声音轨再做歌词识别，显著提升重编曲/摇滚/电音曲目的歌词准确率。 */
export async function recognizeMusicLyricsWithSeparation(
  file: string,
  settings: Settings,
): Promise<RecognizedMusicLyrics> {
  const sep = await resolveVocalSeparationModel(settings);
  if (!sep || !sep.installed) {
    throw new AppError({
      category: "operational",
      code: "model_missing",
      message: `人声分离提纯需要先安装 ${sep?.pkg.display_name || "BS-Roformer"}。`,
      operation: "musicAnalysis",
      details: sep?.pkg.id || RECOMMENDED_VOCAL_SEP_PACKAGE_ID,
    });
  }
  const pending = await createPending(`lora-vocal-sep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    const vocalWav = await withEngineSession(async () => {
      await ensureEngineReady();
      return separateVocals(file, pending, sep, settings);
    });
    return await recognizeMusicLyricsDetailed(vocalWav, settings);
  } finally {
    await native.removePath(pending).catch(() => undefined);
  }
}

export async function recognizeMusicStyle(file: string, settings: Settings): Promise<MusicStyleAnalysis> {
  const hit = packageById(MUSIC_STYLE_PACKAGE_ID);
  if (!hit) throw operationError("model", "当前模型目录不包含专用曲风识别模型。");
  if (!(await packageIsInstalled(settings.paths.modelsRoot, hit.pkg))) {
    throw new AppError({
      category: "operational",
      code: "model_missing",
      message: "曲风识别需要先导入 MOSS Music 曲风识别包。",
      operation: "musicAnalysis",
      details: hit.pkg.id,
    });
  }
  return withPreparedAudio(file, 16000, async (wav) => {
    const result = await native.recognizeMusicStyle(settings.paths.modelsRoot, wav);
    if (!result.genre.trim() || !result.caption.trim() || !result.style.trim()) {
      throw operationError("invalid_output", "曲风模型没有返回有效的 genre/caption 结构，请稍后重试。");
    }
    return result;
  });
}
