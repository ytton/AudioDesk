import { chordHint, type AcousticWindow, type LoopGroup, type MusicMapResult, type MusicSection, type SectionLabel } from "./musicMap";
import type { ChatMessage } from "./llm";

export interface MusicWindow {
  start: number;
  end: number;
  /** 人声在场的比例（250ms 子帧里人声压过伴奏的比例），0..1 */
  vocalPresence: number;
  /** 伴奏 RMS 电平（dBFS） */
  musicDb: number;
  /** 这一段有没有检测到人声（比例或歌词） */
  vocalActive: boolean;
  lyrics: string;
  /** 每秒起音数 */
  onsetRate: number;
  /** 频谱重心 Hz */
  brightness: number;
  /** 最突出的音级，如 C,E,G */
  chord: string;
  /** 与相隔 8 秒以上窗口的最高相似度 */
  repetition: number;
  /** 与上一窗口的差异 */
  change: number;
}

export interface AsrSegment {
  start_sample: number;
  end_sample: number;
  text?: string;
}

const LABELS = new Set<SectionLabel>(["intro", "verse", "chorus", "interlude", "bridge", "outro", "section"]);
const LABEL_ALIASES: Record<string, SectionLabel> = {
  intro: "intro", 前奏: "intro", 引子: "intro",
  verse: "verse", 主歌: "verse",
  chorus: "chorus", 副歌: "chorus",
  interlude: "interlude", 间奏: "interlude", 過門: "interlude", 过门: "interlude",
  bridge: "bridge", 桥段: "bridge", 橋段: "bridge",
  outro: "outro", 尾奏: "outro", 结尾: "outro", 結尾: "outro",
  section: "section", 段落: "section",
};

function rmsOf(samples: Float32Array, from: number, to: number): number {
  const start = Math.max(0, Math.min(samples.length, from));
  const end = Math.max(start, Math.min(samples.length, to));
  if (end <= start) return 0;
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / (end - start));
}

/** 逐窗口量出「人声占比 / 伴奏电平 / 歌词」，作为大模型的判断依据 */
export function buildMusicWindows(opts: {
  duration: number;
  vocals: Float32Array;
  instrumental: Float32Array;
  sampleRate: number;
  asrSegments?: AsrSegment[];
  asrSampleRate?: number;
  windowSeconds?: number;
  acoustic?: AcousticWindow[];
}): MusicWindow[] {
  const windowSeconds = opts.windowSeconds ?? 4;
  const windows: MusicWindow[] = [];
  const segments = (opts.asrSegments ?? []).map((segment) => ({
    start: segment.start_sample / (opts.asrSampleRate || 16000),
    end: segment.end_sample / (opts.asrSampleRate || 16000),
    text: (segment.text ?? "").trim(),
  }));
  const probeSeconds = 0.25;
  let index = 0;
  for (let start = 0; start < opts.duration; start += windowSeconds, index += 1) {
    const end = Math.min(opts.duration, start + windowSeconds);
    let voiced = 0;
    let probes = 0;
    for (let probe = start; probe < end; probe += probeSeconds) {
      const probeEnd = Math.min(end, probe + probeSeconds);
      const from = Math.floor(probe * opts.sampleRate);
      const to = Math.floor(probeEnd * opts.sampleRate);
      const vocal = rmsOf(opts.vocals, from, to);
      const music = rmsOf(opts.instrumental, from, to);
      // 人声要同时「有能量」且「压过伴奏」，安静段的底噪不算在唱
      if (vocal > 0.015 && vocal > music * 0.45) voiced += 1;
      probes += 1;
    }
    const from = Math.floor(start * opts.sampleRate);
    const to = Math.floor(end * opts.sampleRate);
    const music = rmsOf(opts.instrumental, from, to);
    const presence = probes ? voiced / probes : 0;
    const lyrics = segments
      .filter((segment) => Math.min(segment.end, end) - Math.max(segment.start, start) > 0.15 && segment.text)
      .map((segment) => segment.text)
      .join(" ")
      .slice(0, 90);
    const acoustic = opts.acoustic?.[index];
    windows.push({
      start,
      end,
      vocalPresence: presence,
      musicDb: 20 * Math.log10(music + 1e-6),
      vocalActive: presence >= 0.35 || lyrics.length > 0,
      lyrics,
      onsetRate: acoustic?.onsetRate ?? 0,
      brightness: acoustic?.brightness ?? 0,
      chord: acoustic ? chordHint(acoustic.chroma) : "",
      repetition: acoustic?.repetition ?? 0,
      change: acoustic?.change ?? 0,
    });
  }
  return windows;
}

export function formatWindows(windows: MusicWindow[]): string {
  return windows
    .map((window) => {
      const lyric = window.lyrics ? `歌词「${window.lyrics}」` : "无歌词";
      const acoustic = `起音${window.onsetRate.toFixed(1)}/s 亮度${Math.round(window.brightness)}Hz 和弦${window.chord || "-"} 重复${window.repetition.toFixed(2)} 变化${window.change.toFixed(2)}`;
      return `${window.start.toFixed(1)}-${window.end.toFixed(1)}s 人声在场${Math.round(window.vocalPresence * 100)}% 伴奏${window.musicDb.toFixed(1)}dB ${acoustic} ${lyric}`;
    })
    .join("\n");
}

export function buildStructureMessages(opts: {
  duration: number;
  bpm: number | null;
  barSeconds: number | null;
  windows: MusicWindow[];
}): ChatMessage[] {
  const system =
    "你是音乐编辑助手。你会拿到一首歌的逐段测量数据（来自本地人声分离与语音识别模型），" +
    "需要判断歌曲结构并找出可循环的段落。你只根据数据判断，不要虚构不存在的信息。";
  const user = [
    `全曲时长 ${opts.duration.toFixed(1)} 秒。`,
    opts.bpm ? `本地估计速度 ${Math.round(opts.bpm)} BPM，每小节约 ${opts.barSeconds?.toFixed(2)} 秒。` : "速度未能估计。",
    "数据说明：每一行是一个时间窗口；「人声在场」是检测到人声压过伴奏的时间占比（越高越像有人在唱），「伴奏」是伴奏电平（dBFS，越高越响），「起音」是每秒起音数（节奏密度），「亮度」是频谱重心（越大越亮），「和弦」是该窗口最突出的音级，「重复」是与相隔 8 秒以上某段的最高相似度（越高越像同一段材料），「变化」是与上一窗口的差异（越大越像换了段落），「歌词」来自语音识别（可能为空或有错字）。",
    "",
    "请判断：",
    "1. 段落结构，标签只能是 intro（前奏）、verse（主歌）、chorus（副歌）、interlude（间奏）、bridge（桥段）、outro（尾奏）。段落必须从 0 秒开始、连续覆盖到结尾，不重叠，每段至少 6 秒。",
    "2. 判断依据：同一段歌词反复出现、伴奏更满更响的通常是副歌；副歌前歌词不同、能量稍低的通常是主歌；没有人声且能量明显下降的独立段是间奏；副歌之间出现的新材料、通常更安静、之后接最后一遍副歌的是桥段。",
    "   如果是纯音乐（人声一直很低），就看「重复」「变化」「起音」「亮度」「和弦」：重复度高、变化小的连续窗口通常是同一段材料；变化度突然变大、亮度/起音密度改变的位置是段落边界候选；副歌通常比主歌更满、更亮、起音更密。",
    "3. loop 段：优先找「整段材料重复出现」的位置（例如副歌出现 3 次），列出每一次的时间；也可以给段落内部反复的短乐句。每段 loop 至少 2 秒，最多 6 组。",
    "",
    "输出要求：只输出一个 JSON 对象，不要 Markdown、不要解释。格式：",
    '{"sections":[{"start":0,"end":12.5,"label":"intro"},{"start":12.5,"end":40,"label":"verse"}],',
    ' "loops":[{"name":"A","occurrences":[{"start":45.0,"end":72.0},{"start":120.0,"end":147.0}]}]}',
    "时间单位是秒，保留 1 位小数，必须在 0 到 " + opts.duration.toFixed(1) + " 之间。",
    "",
    "测量数据：",
    formatWindows(opts.windows),
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("大模型没有返回 JSON");
  return JSON.parse(body.slice(start, end + 1));
}

function normaliseLabel(value: unknown): SectionLabel | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  const alias = LABEL_ALIASES[key] ?? LABEL_ALIASES[value.trim()];
  if (alias) return alias;
  return LABELS.has(key as SectionLabel) ? (key as SectionLabel) : null;
}

function labelText(label: SectionLabel): string {
  return ({ intro: "前奏", verse: "主歌", chorus: "副歌", interlude: "间奏", bridge: "桥段", outro: "尾奏", section: "段落" })[label];
}

/** 让段落首尾相接、覆盖 0~duration，并丢掉碎段 */
function normaliseSections(
  raw: { start: number; end: number; label: SectionLabel }[],
  duration: number,
): { start: number; end: number; label: SectionLabel }[] {
  const list = raw
    .map((section) => ({
      start: Math.max(0, Math.min(duration, section.start)),
      end: Math.max(0, Math.min(duration, section.end)),
      label: section.label,
    }))
    .filter((section) => section.end - section.start >= 1)
    .sort((a, b) => a.start - b.start);
  if (!list.length) throw new Error("大模型没有给出有效段落");

  if (list[0].start > 0.5) list.unshift({ start: 0, end: list[0].start, label: "intro" });
  else list[0].start = 0;
  for (let i = 1; i < list.length; i++) {
    if (list[i].start > list[i - 1].end) list[i - 1].end = list[i].start;
    else list[i].start = list[i - 1].end;
    if (list[i].end <= list[i].start) list[i].end = list[i].start + 0.1;
  }
  const last = list[list.length - 1];
  if (duration - last.end > 0.5) last.end = duration;
  else last.end = duration;
  // 首尾的同类段落（例如大模型给的 0~5 前奏 + 5~10 前奏）合成一段；
  // 中间的相邻副歌保留成两段，loop 检测需要它们
  const merged: typeof list = [];
  for (const section of list) {
    const previous = merged[merged.length - 1];
    const edge = section.label === "intro" || section.label === "outro";
    if (previous && previous.label === section.label && edge) previous.end = section.end;
    else merged.push({ ...section });
  }
  return merged.filter((section) => section.end - section.start >= 1);
}

export interface LlmStructure {
  sections: MusicSection[];
  loops: LoopGroup[];
}

export function parseStructure(text: string, opts: {
  duration: number;
  barSeconds: number | null;
  windows: MusicWindow[];
}): LlmStructure {
  const parsed = extractJson(text) as {
    sections?: { start?: unknown; end?: unknown; label?: unknown }[];
    loops?: { name?: unknown; label?: unknown; start?: unknown; end?: unknown; repeats?: unknown; occurrences?: { start?: unknown; end?: unknown }[] }[];
  };
  if (!Array.isArray(parsed.sections) || !parsed.sections.length) {
    throw new Error("大模型返回的 JSON 里没有 sections");
  }
  const raw = parsed.sections.map((section) => {
    const start = asNumber(section.start);
    const end = asNumber(section.end);
    const label = normaliseLabel(section.label);
    if (start === null || end === null || !label) throw new Error("大模型返回的段落缺少时间或标签");
    return { start, end, label };
  });
  const normalised = normaliseSections(raw, opts.duration);

  // 用本地测量数据补上每段能量，结果面板和排序会用到
  const dbValues = opts.windows.map((window) => window.musicDb);
  const maxDb = Math.max(...dbValues, -60);
  const minDb = Math.min(...dbValues, maxDb - 30);
  const energyOf = (start: number, end: number) => {
    const hits = opts.windows.filter((window) => window.end > start && window.start < end);
    if (!hits.length) return 0.5;
    const mean = hits.reduce((sum, window) => sum + window.musicDb, 0) / hits.length;
    return Math.max(0, Math.min(1, (mean - minDb) / Math.max(1, maxDb - minDb)));
  };

  const counters = new Map<SectionLabel, number>();
  const sections: MusicSection[] = normalised.map((section, index) => {
    const numbered = section.label !== "intro" && section.label !== "outro";
    let number: number | undefined;
    if (numbered) {
      const next = (counters.get(section.label) ?? 0) + 1;
      counters.set(section.label, next);
      number = next;
    }
    return {
      start: section.start,
      end: section.end,
      label: section.label,
      number,
      energy: energyOf(section.start, section.end),
      cluster: index,
    };
  });

  const loops: LoopGroup[] = [];
  const seen = new Set<string>();
  for (const [index, loop] of (parsed.loops ?? []).entries()) {
    const candidates: { start: number; end: number }[] = [];
    if (Array.isArray(loop.occurrences)) {
      for (const occurrence of loop.occurrences) {
        const start = asNumber(occurrence.start);
        const end = asNumber(occurrence.end);
        if (start === null || end === null) continue;
        candidates.push({ start: Math.max(0, start), end: Math.min(opts.duration, end) });
      }
    } else {
      const start = asNumber(loop.start);
      const end = asNumber(loop.end);
      if (start !== null && end !== null) candidates.push({ start: Math.max(0, start), end: Math.min(opts.duration, end) });
    }
    const occurrences = candidates
      .filter((occurrence) => occurrence.end - occurrence.start >= 2)
      .sort((a, b) => a.start - b.start)
      .filter((occurrence) => {
        const key = `${Math.round(occurrence.start)}-${Math.round(occurrence.end)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    if (!occurrences.length) continue;
    const bars = opts.barSeconds ? Math.max(1, Math.round((occurrences[0].end - occurrences[0].start) / opts.barSeconds)) : null;
    const repeats = Math.max(occurrences.length, asNumber(loop.repeats) ?? 1);
    loops.push({
      name: `Loop ${String.fromCharCode(65 + (index % 26))}`,
      start: occurrences[0].start,
      end: occurrences[0].end,
      bars,
      repeats: Math.round(repeats),
      kind: "section",
      occurrences,
    });
    if (loops.length >= 6) break;
  }

  // 大模型没给 loop 时，用它的段落判断兜底：副歌出现多次本身就是 loop
  if (!loops.length) {
    const chorus = sections.filter((section) => section.label === "chorus");
    if (chorus.length >= 2) {
      const bars = opts.barSeconds
        ? Math.max(1, Math.round((chorus[0].end - chorus[0].start) / opts.barSeconds))
        : null;
      loops.push({
        name: "Loop A",
        start: chorus[0].start,
        end: chorus[0].end,
        bars,
        repeats: chorus.length,
        kind: "section",
        occurrences: chorus.map((section) => ({ start: section.start, end: section.end })),
      });
    }
  }

  return { sections, loops };
}

export function structureToMap(opts: {
  duration: number;
  bpm: number | null;
  barSeconds: number | null;
  sections: MusicSection[];
  loops: LoopGroup[];
}): MusicMapResult {
  return {
    duration: opts.duration,
    bpm: opts.bpm,
    barSeconds: opts.barSeconds,
    sections: opts.sections,
    loops: opts.loops,
  };
}

/** 提示里用到的中文标签，便于测试和结果说明 */
export function sectionLabelText(label: SectionLabel): string {
  return labelText(label);
}
