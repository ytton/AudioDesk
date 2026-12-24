import { chatComplete, resolveEffectiveAi, type ChatMessage } from "./llm";
import { formatRecognizedLyrics, formatSections, recognizedStructure, sameLyric, type SongStructure } from "./musicAnalysis";
import { isCancelled } from "./native";
import type { Settings } from "./types";

type Label = "verse" | "pre-chorus" | "chorus" | "bridge" | "outro";
type Range = { from: number; to: number; label: Label };

const NAMES: Record<Label, string> = { verse: "Verse", "pre-chorus": "Pre-Chorus", chorus: "Chorus", bridge: "Bridge", outro: "Outro" };
const ALIASES: Record<string, Label> = {
  主歌: "verse", 预副歌: "pre-chorus", 导歌: "pre-chorus", prechorus: "pre-chorus", 副歌: "chorus", 桥段: "bridge", 尾声: "outro", 尾奏: "outro",
};

function toLabel(value: unknown): Label | null {
  const key = String(value ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-?\d+$/, "");
  return key in NAMES ? key as Label : ALIASES[key] ?? null;
}

function skeletonRanges({ sections }: SongStructure): Range[] {
  let next = 1;
  return sections.filter((section) => section.lines.length).map((section) => {
    const from = next;
    next += section.lines.length;
    return { from, to: next - 1, label: toLabel(section.label) ?? "verse" };
  });
}

/** 每一句第一次出现在第几句（没重复过就是自己）。 */
function firstOccurrences(texts: string[]): number[] {
  return texts.map((text, index) => {
    const first = texts.findIndex((other) => sameLyric(other, text));
    return first < 0 ? index : first;
  });
}

/** 同一句词在不同地方标成了不同段落的次数，越少越可信。 */
function conflicts(ranges: Range[], first: number[]): number {
  const labelAt = (index: number) => ranges.find((range) => index + 1 >= range.from && index + 1 <= range.to)?.label;
  return first.filter((at, index) => labelAt(at) !== labelAt(index)).length;
}

export function buildRefineMessages(song: SongStructure): ChatMessage[] {
  const first = firstOccurrences(song.lines.map((line) => line.text));
  const body = skeletonRanges(song).map((range) => [
    `【第 ${range.from}-${range.to} 句，初步标为 ${range.label}】`,
    ...song.lines.slice(range.from - 1, range.to).map((line, offset) => {
      const index = range.from - 1 + offset;
      const notes = [index && line.gap >= 1 ? `停顿${line.gap.toFixed(1)}秒` : "", first[index] !== index ? `与第${first[index] + 1}句相同` : ""].filter(Boolean);
      return `${index + 1}. ${line.text}${notes.length ? `（${notes.join("，")}）` : ""}`;
    }),
  ].join("\n")).join("\n");
  return [
    { role: "system", content: "你是歌词编辑，负责检查歌曲的段落划分。只输出 JSON，不要解释。" },
    { role: "user", content: [
      "下面是一首歌的歌词，程序已经按停顿和重复初步分好段。请逐段检查，把标错的改对，该拆的拆开，没问题的保持原样。",
      "",
      "可用的标签：",
      "- verse 主歌：讲述内容，每次歌词不同，通常 4 句一段",
      "- pre-chorus 预副歌：紧挨在副歌前面、把情绪推向副歌的 2 句左右",
      "- chorus 副歌：全曲反复出现的核心段落",
      "- bridge 桥段：后半首里只出现一次的新内容，后面还会回到副歌",
      "- outro 尾声：最后一遍副歌之后收尾的几句",
      "",
      "要求：",
      "1. 相同的歌词要用相同的标签。",
      `2. 从第 1 句到第 ${song.lines.length} 句，每一句都要属于且只属于一段，顺序不能变；每段至少 2 句。`,
      '3. 只输出 JSON 数组，每段一项，from 和 to 是句子编号，格式：[{"from":起始句,"to":结束句,"label":"标签"}]',
      "",
      body,
    ].join("\n") },
  ];
}

/** 检查 AI 的分段；有遗漏、越界、比原来更乱的情况就返回 null，由调用方保留基础分段。 */
export function parseRefinement(reply: string, song: SongStructure): Range[] | null {
  const start = reply.indexOf("[");
  const end = reply.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(reply.slice(start, end + 1)); } catch { return null; }
  if (!Array.isArray(parsed)) return null;

  const total = song.lines.length;
  const ranges: Range[] = [];
  let next = 1;
  for (const item of parsed as Record<string, unknown>[]) {
    const from = Number(item?.from);
    const to = Number(item?.to);
    const label = toLabel(item?.label);
    if (!label || from !== next || !Number.isInteger(to) || to < from || to > total) return null;
    ranges.push({ from, to, label });
    next = to + 1;
  }
  if (next !== total + 1) return null;

  const base = skeletonRanges(song);
  const singles = (list: Range[]) => list.filter((range) => range.from === range.to).length;
  const longest = (list: Range[]) => Math.max(...list.map((range) => range.to - range.from + 1));
  const has = (list: Range[], label: Label) => list.some((range) => range.label === label);
  if (singles(ranges) > singles(base) || longest(ranges) > Math.max(8, longest(base))) return null;
  if (has(base, "chorus") && !has(ranges, "chorus")) return null;
  // 预副歌后面必须接副歌，尾声只能在最后
  if (ranges.some((range, index) => range.label === "pre-chorus" && ranges[index + 1]?.label !== "chorus")) return null;
  if (ranges.some((range, index) => range.label === "outro" && index < ranges.length - 1)) return null;
  const first = firstOccurrences(song.lines.map((line) => line.text));
  return conflicts(ranges, first) > conflicts(base, first) ? null : ranges;
}

export function formatRanges(ranges: Range[], song: SongStructure): string {
  let verse = 0;
  return formatSections([{ label: "Intro", lines: [] }, ...ranges.map((range) => ({
    label: range.label === "verse" ? `Verse ${(verse += 1)}` : NAMES[range.label],
    lines: song.lines.slice(range.from - 1, range.to).map((line) => line.text),
  }))]);
}

/**
 * 识别结果整理成带段落的歌词：先按停顿和重复切好，再让已配置的大模型修正标签和边界。
 * 没配大模型、调用失败或结果不合格时，直接用基础分段。歌词文字始终来自识别结果，大模型改不到。
 */
export async function structureRecognizedLyrics(
  value: unknown,
  settings: Settings,
  signal?: { cancelled: () => boolean },
  onStage?: (stage: string) => void,
): Promise<string> {
  const base = formatRecognizedLyrics(value);
  const song = recognizedStructure(value);
  if (!song || song.lines.length < 8) return base;
  try {
    const ai = await resolveEffectiveAi(settings);
    onStage?.("正在用 AI 整理段落…");
    const ranges = parseRefinement(await chatComplete(ai, buildRefineMessages(song), signal, 60_000, true), song);
    return ranges ? formatRanges(ranges, song) : base;
  } catch (err) {
    if (isCancelled(err)) throw err;
    console.warn("AI 整理段落失败，使用基础分段", err);
    return base;
  }
}
