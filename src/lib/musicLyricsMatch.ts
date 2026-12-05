export interface LyricLineTiming {
  text: string;
  start: number | null;
}

export interface ScoreSection {
  label: string;
  start: number;
  end: number;
}

export interface LyricsMatchProposal {
  lyrics: string;
  matchedCount: number;
  uncertainCount: number;
  unchanged: boolean;
  sections: ScoreSection[];
}

interface ParsedScore {
  sections: ScoreSection[];
  barSeconds: number;
}

interface LyricBlock {
  tag: string | null;
  body: string[];
}

const SECTION_NAMES: Record<string, string> = {
  intro: "Intro",
  verse: "Verse",
  "pre chorus": "Pre-Chorus",
  prechorus: "Pre-Chorus",
  chorus: "Chorus",
  refrain: "Chorus",
  hook: "Chorus",
  bridge: "Bridge",
  interlude: "Instrumental",
  instrumental: "Instrumental",
  outro: "Outro",
};

function sectionLabel(value: string): string | null {
  const key = value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  return SECTION_NAMES[key] ?? (/^verse\s+\d+$/.test(key) ? `Verse ${key.match(/\d+$/)?.[0]}` : null);
}

function fraction(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const match = /^(\d+)\s*\/\s*(\d+)$/.exec(value.trim());
  if (!match) return fallback;
  const denominator = Number(match[2]);
  return denominator > 0 ? Number(match[1]) / denominator : fallback;
}

function tokenMultiplier(amount?: string, divisor?: string): number {
  const numerator = amount ? Number(amount) : 1;
  if (divisor === undefined) return numerator;
  return numerator / (divisor ? Number(divisor) : 2);
}

function vocalLineQuarters(line: string, defaultQuarterLength: number, measureQuarters: number): number {
  const source = line
    .replace(/"[^"]*"/g, "")
    .replace(/![^!]*!/g, "")
    .replace(/\{[^}]*\}/g, "");
  const tokens = source.matchAll(/\((\d+)|\bZ(\d*)|(?:\^{1,2}|_{1,2}|=)?[A-Ga-gzxX][,']*(\d+)?(?:\/(\d*)?)?/g);
  let quarters = 0;
  let tupletRemaining = 0;
  let tupletFactor = 1;
  for (const match of tokens) {
    if (match[1]) {
      const count = Number(match[1]);
      tupletRemaining = count;
      tupletFactor = count > 1 ? (count - 1) / count : 1;
      continue;
    }
    if (match[0].startsWith("Z")) {
      quarters += measureQuarters * Math.max(1, Number(match[2] || 1));
      continue;
    }
    const value = defaultQuarterLength * tokenMultiplier(match[3], match[4]);
    quarters += value * (tupletRemaining > 0 ? tupletFactor : 1);
    if (tupletRemaining > 0) tupletRemaining -= 1;
  }
  return quarters;
}

function parseScore(abc: string): ParsedScore {
  const lines = abc.replace(/\r\n?/g, "\n").split("\n");
  const lengthHeader = lines.find((line) => /^L\s*:/.test(line));
  const meterHeader = lines.find((line) => /^M\s*:/.test(line));
  const tempoHeader = lines.find((line) => /^Q\s*:/.test(line));
  const defaultLength = fraction(lengthHeader?.split(":").slice(1).join(":"), 1 / 8);
  const meterText = meterHeader?.split(":").slice(1).join(":").trim() || "4/4";
  const meter = meterText === "C" ? 1 : meterText === "C|" ? 1 : fraction(meterText, 1);
  const bpm = Math.max(1, Number(tempoHeader?.match(/=(\d+(?:\.\d+)?)/)?.[1] || 120));
  const defaultQuarterLength = defaultLength * 4;
  const measureQuarters = meter * 4;
  const quarterSeconds = 60 / bpm;
  const starts: { label: string; quarter: number }[] = [];
  let activeVoice = "";
  let vocalQuarters = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const comment = /^%\s*([^%]+?)\s*$/.exec(line);
    if (comment) {
      const label = sectionLabel(comment[1]);
      if (label && starts.at(-1)?.quarter !== vocalQuarters) starts.push({ label, quarter: vocalQuarters });
      else if (label && starts.length === 0) starts.push({ label, quarter: vocalQuarters });
      continue;
    }
    const voice = /^V\s*:\s*([^\s]+)/i.exec(line);
    if (voice) {
      activeVoice = voice[1].toLowerCase();
      continue;
    }
    if (!line || activeVoice !== "vocal" || /^[A-Z]\s*:/.test(line)) continue;
    vocalQuarters += vocalLineQuarters(line, defaultQuarterLength, measureQuarters);
  }

  if (!starts.length) throw new Error("乐谱中没有可识别的段落标记。");
  const songEnd = Math.max(vocalQuarters * quarterSeconds, starts.at(-1)!.quarter * quarterSeconds + measureQuarters * quarterSeconds);
  const sections = starts.map((item, index) => ({
    label: item.label,
    start: item.quarter * quarterSeconds,
    end: index + 1 < starts.length ? starts[index + 1].quarter * quarterSeconds : songEnd,
  }));
  return { sections, barSeconds: measureQuarters * quarterSeconds };
}

export function parseScoreSections(abc: string): ScoreSection[] {
  return parseScore(abc).sections;
}

function splitBlocks(lyrics: string): LyricBlock[] {
  const blocks: LyricBlock[] = [];
  for (const line of lyrics.replace(/\r\n?/g, "\n").split("\n")) {
    const tag = /^\s*\[([^\]]+)]\s*$/.exec(line);
    if (tag) {
      blocks.push({ tag: tag[1].trim(), body: [] });
      continue;
    }
    if (!blocks.length) blocks.push({ tag: null, body: [] });
    blocks.at(-1)!.body.push(line);
  }
  return blocks.map((block) => ({ ...block, body: block.body.join("\n").trim().split("\n") }));
}

function normalized(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function dice(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) return Math.min(left.length, right.length) / Math.max(left.length, right.length);
  if (left.length < 2 || right.length < 2) return 0;
  const pairs = new Map<string, number>();
  for (let index = 0; index < left.length - 1; index += 1) {
    const pair = left.slice(index, index + 2);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  let overlap = 0;
  for (let index = 0; index < right.length - 1; index += 1) {
    const pair = right.slice(index, index + 2);
    const count = pairs.get(pair) ?? 0;
    if (count > 0) {
      overlap += 1;
      pairs.set(pair, count - 1);
    }
  }
  return (2 * overlap) / (left.length + right.length - 2);
}

function alignedLineStarts(lyrics: string, timings: LyricLineTiming[]): (number | null)[] {
  const lyricLines = lyrics.replace(/\r\n?/g, "\n").split("\n").filter((line) => line.trim() && !/^\s*\[[^\]]+]\s*$/.test(line));
  const result: (number | null)[] = [];
  let cursor = 0;
  for (const line of lyricLines) {
    const target = normalized(line);
    let best = { index: -1, score: 0 };
    for (let index = cursor; index < Math.min(timings.length, cursor + 8); index += 1) {
      const score = dice(target, normalized(timings[index].text));
      if (score > best.score) best = { index, score };
    }
    if (best.index >= 0 && best.score >= 0.42) {
      result.push(timings[best.index].start);
      cursor = best.index + 1;
    } else {
      result.push(null);
    }
  }
  return result;
}

export function matchLyricsToScore(abc: string, lyrics: string, timings: LyricLineTiming[]): LyricsMatchProposal {
  const score = parseScore(abc);
  const blocks = splitBlocks(lyrics);
  const starts = alignedLineStarts(lyrics, timings);
  let sungLine = 0;
  let matchedCount = 0;
  let uncertainCount = 0;
  let previousSection = -1;

  const output = blocks.map((block) => {
    const lines = block.body.filter((line) => line.trim());
    const firstLineTime = lines.length ? starts[sungLine] : null;
    sungLine += lines.length;
    let nextTag = block.tag;
    if (firstLineTime != null) {
      const adjusted = firstLineTime + score.barSeconds;
      let sectionIndex = -1;
      for (let index = score.sections.length - 1; index >= 0; index -= 1) {
        if (score.sections[index].start <= adjusted) {
          sectionIndex = index;
          break;
        }
      }
      const section = score.sections[Math.max(0, sectionIndex)];
      const fraction = section ? (firstLineTime - section.start) / Math.max(0.001, section.end - section.start) : 1;
      if (section && sectionIndex >= previousSection && fraction <= 0.75) {
        nextTag = section.label;
        previousSection = sectionIndex;
        matchedCount += 1;
      } else if (lines.length) {
        uncertainCount += 1;
      }
    } else if (lines.length) {
      uncertainCount += 1;
    }
    const body = block.body.join("\n").trim();
    if (!nextTag) return body;
    return body ? `[${nextTag}]\n${body}` : `[${nextTag}]`;
  }).filter(Boolean).join("\n\n");

  const original = lyrics.replace(/\r\n?/g, "\n").trim();
  return { lyrics: output, matchedCount, uncertainCount, unchanged: output === original, sections: score.sections };
}
