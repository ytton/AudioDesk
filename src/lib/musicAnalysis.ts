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

interface LyricBlock {
  lines: string[];
  start: number | null;
  end: number | null;
}

interface FormattedSection {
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

function formatSections(sections: FormattedSection[]): string {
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

function blocksFromSegments(segments: TranscriptionSegment[], sampleRate: number): LyricBlock[] {
  const blocks: LyricBlock[] = [];
  for (const segment of segments) {
    const lines = splitLyricLines(segment.text);
    if (!lines.length) continue;
    const start = segment.start_sample / sampleRate;
    const end = segment.end_sample / sampleRate;
    const previous = blocks[blocks.length - 1];
    const gap = previous?.end === null || previous?.end === undefined ? 0 : start - previous.end;
    if (!previous || gap >= 1.6 || (gap >= 0.55 && previous.lines.length >= 4)) {
      blocks.push({ lines, start, end });
    } else {
      previous.lines.push(...lines);
      previous.end = end;
    }
  }
  return blocks;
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

function repeatedLineBlocks(lines: string[]): LyricBlock[] | null {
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
  if (!best) return null;

  const blocks: LyricBlock[] = [];
  let cursor = 0;
  for (const occurrence of best.occurrences) {
    if (occurrence > cursor) blocks.push({ lines: lines.slice(cursor, occurrence), start: null, end: null });
    blocks.push({ lines: lines.slice(occurrence, occurrence + best.length), start: null, end: null });
    cursor = occurrence + best.length;
  }
  if (cursor < lines.length) blocks.push({ lines: lines.slice(cursor), start: null, end: null });
  return blocks.filter((block) => block.lines.length);
}

function classifyBlocks(input: LyricBlock[]): FormattedSection[] {
  let blocks = input.filter((block) => block.lines.length);
  if (blocks.length === 1) blocks = repeatedLineBlocks(blocks[0].lines) ?? blocks;

  const groups: { sample: string; indexes: number[] }[] = [];
  blocks.forEach((block, index) => {
    const normalized = normalizedLyrics(block.lines);
    const group = groups.find((candidate) => normalized.length >= 8 && diceSimilarity(candidate.sample, normalized) >= 0.82);
    if (group) group.indexes.push(index);
    else groups.push({ sample: normalized, indexes: [index] });
  });
  const chorusGroup = groups
    .filter((group) => group.indexes.length >= 2)
    .sort((a, b) => (b.indexes.length * b.sample.length) - (a.indexes.length * a.sample.length))[0];
  const chorusIndexes = new Set(chorusGroup?.indexes ?? []);

  const preChorusIndexes = new Set<number>();
  if (chorusGroup) {
    for (const group of groups) {
      if (group === chorusGroup || group.indexes.length < 2) continue;
      const followedByChorus = group.indexes.filter((index) => chorusIndexes.has(index + 1));
      if (followedByChorus.length >= 2) followedByChorus.forEach((index) => preChorusIndexes.add(index));
    }
  }

  const chorusList = [...chorusIndexes].sort((a, b) => a - b);
  const bridgeIndexes = new Set<number>();
  if (chorusList.length >= 3) {
    const penultimate = chorusList[chorusList.length - 2];
    const last = chorusList[chorusList.length - 1];
    for (let index = penultimate + 1; index < last; index += 1) {
      if (!preChorusIndexes.has(index)) bridgeIndexes.add(index);
    }
  }

  let verseNumber = 0;
  const lastChorus = chorusList[chorusList.length - 1] ?? -1;
  const sections: FormattedSection[] = [{ label: "Intro", lines: [] }];
  blocks.forEach((block, index) => {
    let label: string;
    if (chorusIndexes.has(index)) label = "Chorus";
    else if (preChorusIndexes.has(index)) label = "Pre-Chorus";
    else if (bridgeIndexes.has(index)) label = "Bridge";
    else if (lastChorus >= 0 && index > lastChorus) label = "Outro";
    else {
      verseNumber += 1;
      label = `Verse ${verseNumber}`;
    }
    sections.push({ label, lines: block.lines });
  });
  return sections;
}

/** Convert detailed ASR output into sectioned lyrics suitable for music generation. */
export function formatRecognizedLyrics(value: unknown): string {
  const parsed = transcriptionSegments(value);
  const text = transcriptionText(value) || parsed.segments.map((segment) => segment.text).join("\n");
  if (!text) return "";
  const tagged = normalizeTaggedLyrics(text)
    ?? normalizeTaggedLyrics(parsed.segments.map((segment) => segment.text).join("\n"));
  if (tagged) return tagged;

  const blocks = parsed.segments.length
    ? blocksFromSegments(parsed.segments, parsed.sampleRate)
    : [{ lines: splitLyricLines(text), start: null, end: null }];
  return formatSections(classifyBlocks(blocks));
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
