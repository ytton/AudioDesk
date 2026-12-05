/**
 * YuE2 / SheetSage2 原生两声部 ABC 乐谱方言工具集（纯 TypeScript，零外部依赖）。
 *
 * 完整覆盖官方 `yue2-music` Skill 的符号乐谱工作流：
 * - `parseYue2Abc` / `inspectYue2Abc`：按精确有理数拍位校验原生方言（15 种和弦、11 种原生时值、跨八度变音、跨小节连音）
 * - `stripYue2Chords`：翻唱前无损去除和弦标注（支持保留双轨或单轨 Vocal/Ins），并自检旋律不变量
 * - `compareYue2Abc`：按合并连音后的真实发声音符事件校验改谱前后的旋律、节拍与速度不变量
 * - `compileYue2Events`：将显式拍位事件编译为原生纯器乐 ABC 并做往返自检
 * - `instrumentalizeYue2Abc`：纯音乐专用 `Vocal → Ins` 音符事件级移轨（保留原和弦与不重叠间奏）
 */

export type Yue2VoiceName = "Vocal" | "Ins";
export const YUE2_VOICES: readonly Yue2VoiceName[] = ["Vocal", "Ins"] as const;

export const YUE2_ABC_DURATIONS = new Set([1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48]);
const SORTED_DURATIONS_DESC = [48, 32, 24, 16, 12, 8, 6, 4, 3, 2, 1];

export const YUE2_CHORD_QUALITIES = [
  "",
  "m",
  "dim",
  "aug",
  "7",
  "maj7",
  "m7",
  "dim7",
  "m7b5",
  "sus4",
  "sus2",
  "6",
  "m6",
  "7sus4",
  "m(maj7)",
] as const;

export const YUE2_ABC_SECTIONS = new Set([
  "intro",
  "verse",
  "pre-chorus",
  "chorus",
  "bridge",
  "interlude",
  "outro",
  "instrumental",
]);

const PITCH_NAME_SRC = "[A-G](?:bb|##|b|#)?";
const QUALITY_ALT = [...YUE2_CHORD_QUALITIES]
  .sort((a, b) => b.length - a.length)
  .map((q) => q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");
const CHORD_FULL_RE = new RegExp(`^${PITCH_NAME_SRC}(?:${QUALITY_ALT})(?:/${PITCH_NAME_SRC})?$`);
const TOKEN_RE =
  /"([^"\n]*)"|\[K:([^\]\n]+)\]|(\^\^|__|\^|_|=)?([A-Ga-gz])([,']*)([0-9]*)(-?)/g;

const NATURAL: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

const KEYS: Record<string, number> = {
  Cb: -7, Gb: -6, Db: -5, Ab: -4, Eb: -3, Bb: -2, F: -1, C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, "F#": 6, "C#": 7,
  Abm: -7, Ebm: -6, Bbm: -5, Fm: -4, Cm: -3, Gm: -2, Dm: -1, Am: 0, Em: 1, Bm: 2, "F#m": 3, "C#m": 4, "G#m": 5, "D#m": 6, "A#m": 7,
};

const EXPECTED_VOICE_HEADERS = [
  'V: Vocal clef=treble name="Vocal Melody" snm="Vocal"',
  'V: Ins clef=treble name="Ins Melody" snm="Inst."',
] as const;

export class Yue2AbcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Yue2AbcError";
  }
}

function fail(condition: boolean, message: string): void {
  if (condition) throw new Yue2AbcError(message);
}

/** 精确有理数（以四分音符为单位，避免浮点精度漂移）。 */
export interface Rat {
  readonly n: number;
  readonly d: number;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function lcm(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return Math.abs((a / gcd(a, b)) * b);
}

export function rat(n: number, d = 1): Rat {
  fail(!Number.isInteger(n) || !Number.isInteger(d) || d === 0, `无效有理数: ${n}/${d}`);
  const sign = d < 0 ? -1 : 1;
  const g = gcd(n, d);
  return { n: (sign * n) / g, d: (sign * d) / g };
}

const ZERO = rat(0, 1);

function ratAdd(a: Rat, b: Rat): Rat {
  return rat(a.n * b.d + b.n * a.d, a.d * b.d);
}
function ratSub(a: Rat, b: Rat): Rat {
  return rat(a.n * b.d - b.n * a.d, a.d * b.d);
}
function ratMul(a: Rat, b: Rat): Rat {
  return rat(a.n * b.n, a.d * b.d);
}
function ratDiv(a: Rat, b: Rat): Rat {
  fail(b.n === 0, "有理数除零");
  return rat(a.n * b.d, a.d * b.n);
}
function ratCmp(a: Rat, b: Rat): number {
  const diff = a.n * b.d - b.n * a.d;
  return diff < 0 ? -1 : diff > 0 ? 1 : 0;
}
function ratEq(a: Rat, b: Rat): boolean {
  return a.n === b.n && a.d === b.d;
}
export function ratToString(r: Rat): string {
  return r.d === 1 ? String(r.n) : `${r.n}/${r.d}`;
}
function ratToNumber(r: Rat): number {
  return r.n / r.d;
}

function parseRat(value: number | string, context: string): Rat {
  if (typeof value === "number") {
    fail(!Number.isInteger(value), `${context}: 请使用整数或分数字符串（如 "3/2"），不要传浮点数`);
    return rat(value, 1);
  }
  const s = value.trim();
  const m = /^(-?[0-9]+)(?:\/([1-9][0-9]*))?$/.exec(s);
  fail(!m, `${context}: 无效分数 ${JSON.stringify(value)}`);
  return rat(Number(m![1]), m![2] ? Number(m![2]) : 1);
}

function keyAccidentals(key: string): Record<string, number> {
  fail(!(key in KEYS), `不支持的调号 ${JSON.stringify(key)}；请使用标准大/小调 K: 字段（如 C、G、Dm、F#m）`);
  const count = KEYS[key];
  const result: Record<string, number> = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  const order = count > 0 ? "FCGDAEB" : "BEADGCF";
  for (let i = 0; i < Math.abs(count); i += 1) {
    result[order[i]] = count > 0 ? 1 : -1;
  }
  return result;
}

function parseMeter(text: string): [number, number] {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(text);
  fail(!m, `不支持的拍号 ${JSON.stringify(text)}；请使用显式分数如 4/4、3/4、6/8`);
  const n = Number(m![1]);
  const d = Number(m![2]);
  fail(d > 1024 || (d & (d - 1)) !== 0, `不支持的拍号分母 ${d}`);
  return [n, d];
}

export interface SoundingNote {
  onset: Rat;
  midiPitch: number;
  duration: Rat;
}

export interface BarSpan {
  start: Rat;
  length: Rat;
  meter: [number, number];
}

export interface ChordEvent {
  onset: Rat;
  symbol: string;
}

export interface KeyEvent {
  onset: Rat;
  key: string;
}

export interface ParsedVoice {
  meter: [number, number];
  key: string;
  time: Rat;
  notes: SoundingNote[];
  bars: BarSpan[];
  chords: ChordEvent[];
  keys: KeyEvent[];
  pending: { pitch: number; written: number } | null;
}

export interface ParsedYue2Abc {
  text: string;
  unit: Rat;
  bpm: number;
  voices: Record<Yue2VoiceName, ParsedVoice>;
  musicLines: Map<number, Yue2VoiceName>;
  sections: { onset: Rat; label: string }[];
}

function parseBar(body: string, voice: ParsedVoice, unit: Rat, context: string): void {
  const [n, d] = voice.meter;
  const length = rat(4 * n, d);
  const start = voice.time;
  let offset = ZERO;
  let local: Record<string, number> = {};

  if (body === "Z") {
    fail(voice.pending !== null, `${context}: 连音不能接入整小节休止符 Z`);
    offset = length;
  } else {
    let cursor = 0;
    while (cursor < body.length) {
      if (/\s/.test(body[cursor])) {
        cursor += 1;
        continue;
      }
      TOKEN_RE.lastIndex = cursor;
      const match = TOKEN_RE.exec(body);
      fail(!match || match.index !== cursor, `${context}: 不支持的记谱标记 ${JSON.stringify(body.slice(cursor, cursor + 24))}`);
      cursor = TOKEN_RE.lastIndex;

      const [, chord, inlineKey, acc, note, octave, durStr, tie] = match!;
      fail(ratCmp(offset, length) >= 0, `${context}: 音符/事件超出小节总时值`);

      if (chord !== undefined) {
        fail(!CHORD_FULL_RE.test(chord), `${context}: 不支持的原生和弦符号 ${JSON.stringify(chord)}`);
        voice.chords.push({ onset: ratAdd(start, offset), symbol: chord });
        continue;
      }
      if (inlineKey !== undefined) {
        keyAccidentals(inlineKey);
        voice.key = inlineKey;
        voice.keys.push({ onset: ratAdd(start, offset), key: inlineKey });
        local = {};
        continue;
      }

      const units = durStr ? Number(durStr) : 1;
      fail(!YUE2_ABC_DURATIONS.has(units), `${context}: 不支持的时值倍率 ${units}；请拆分为原生时值连音`);
      const duration = ratMul(rat(units * 4, 1), unit);
      fail(ratCmp(ratAdd(offset, duration), length) > 0, `${context}: 音符或休止符超出当前拍号长度`);
      fail(octave.includes(",") && octave.includes("'"), `${context}: 混合使用了高八度与低八度记号`);

      if (note === "z") {
        fail(Boolean(acc || octave || tie), `${context}: 休止符不能带变音记号、八度记号或连音线`);
        fail(voice.pending !== null, `${context}: 连音不能接入休止符`);
      } else {
        const letter = note.toUpperCase();
        const isLower = note === letter.toLowerCase();
        let written = 60 + NATURAL[letter] + (isLower ? 12 : 0);
        for (const ch of octave) {
          written += ch === "'" ? 12 : -12;
        }
        let alteration = letter in local ? local[letter] : keyAccidentals(voice.key)[letter];
        if (acc) {
          alteration = acc === "=" ? 0 : acc === "_" ? -1 : acc === "__" ? -2 : acc === "^" ? 1 : 2;
          local[letter] = alteration;
        }
        let pitch = written + alteration;
        if (voice.pending !== null) {
          const { pitch: oldPitch, written: oldWritten } = voice.pending;
          if (!acc && written === oldWritten) {
            pitch = oldPitch;
          }
          fail(pitch !== oldPitch, `${context}: 连音前后音高不一致（MIDI ${oldPitch} → ${pitch}）`);
          const prev = voice.notes[voice.notes.length - 1];
          prev.duration = ratAdd(prev.duration, duration);
        } else {
          fail(pitch < 0 || pitch > 127, `${context}: MIDI 音高 ${pitch} 越界`);
          voice.notes.push({ onset: ratAdd(start, offset), midiPitch: pitch, duration });
        }
        voice.pending = tie ? { pitch, written } : null;
      }
      offset = ratAdd(offset, duration);
    }
  }

  fail(!ratEq(offset, length), `${context}: 小节实际时值 ${ratToString(offset)} 拍 ≠ 拍号 ${ratToString(length)} 拍`);
  voice.bars.push({ start, length, meter: [n, d] });
  voice.time = ratAdd(voice.time, length);
}

function sameBars(a: BarSpan[], b: BarSpan[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (bar, i) =>
      ratEq(bar.start, b[i].start) &&
      ratEq(bar.length, b[i].length) &&
      bar.meter[0] === b[i].meter[0] &&
      bar.meter[1] === b[i].meter[1],
  );
}

function sameKeys(a: KeyEvent[], b: KeyEvent[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((k, i) => ratEq(k.onset, b[i].onset) && k.key === b[i].key);
}

function sameNotes(a: SoundingNote[], b: SoundingNote[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (n, i) => ratEq(n.onset, b[i].onset) && n.midiPitch === b[i].midiPitch && ratEq(n.duration, b[i].duration),
  );
}

/** 严格解析 YuE2 / SheetSage2 原生两声部 ABC 乐谱。 */
export function parseYue2Abc(rawText: string): ParsedYue2Abc {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  fail(lines.length < 12, "原生两声部 ABC 乐谱不完整（至少需要 8 行标准头 + 声部正文）");
  fail(lines[0] !== "X:1" || lines[1] !== "T:", "标准头前两行必须为 X:1 与空白 T:");
  fail(!lines[2].startsWith("M:"), "缺少拍号头 M:");
  const meter = parseMeter(lines[2].slice(2));
  const unitMatch = /^L:1\/([1-9][0-9]*)$/.exec(lines[3]);
  fail(!unitMatch, "标准头第 4 行必须为 L:1/<2的幂>，通常为 L:1/32");
  const denominator = Number(unitMatch![1]);
  fail(denominator > 1024 || (denominator & (denominator - 1)) !== 0, `不支持的 L: 单位分母 ${denominator}`);
  const unit = rat(1, denominator);

  const tempoMatch = /^Q:1\/4=([1-9][0-9]*)$/.exec(lines[4]);
  fail(!tempoMatch, "标准头第 5 行必须为正整数四分音符速度 Q:1/4=<BPM>");
  const bpm = Number(tempoMatch![1]);

  fail(
    lines[5] !== EXPECTED_VOICE_HEADERS[0] || lines[6] !== EXPECTED_VOICE_HEADERS[1],
    "请保留原生 Vocal 与 Ins 声部定义头（V: Vocal clef=treble ... / V: Ins clef=treble ...）",
  );
  fail(!lines[7].startsWith("K:"), "缺少调号头 K:");
  const key = lines[7].slice(2);
  keyAccidentals(key);

  const voices: Record<Yue2VoiceName, ParsedVoice> = {
    Vocal: { meter, key, time: ZERO, notes: [], bars: [], chords: [], keys: [{ onset: ZERO, key }], pending: null },
    Ins: { meter, key, time: ZERO, notes: [], bars: [], chords: [], keys: [{ onset: ZERO, key }], pending: null },
  };
  const musicLines = new Map<number, Yue2VoiceName>();
  const sections: { onset: Rat; label: string }[] = [];

  let cursor = 8;
  let group = 0;
  while (cursor < lines.length) {
    let pendingSection: string | null = null;
    while (cursor < lines.length && lines[cursor].startsWith("% ")) {
      pendingSection = lines[cursor].slice(2).trim();
      cursor += 1;
    }
    fail(cursor >= lines.length, "乐谱末尾存在悬空的段落注释（% ...）");
    group += 1;
    if (pendingSection) {
      sections.push({ onset: voices.Vocal.time, label: pendingSection });
    }
    const counts: number[] = [];
    for (const name of YUE2_VOICES) {
      const ctx = `第 ${group} 组 ${name}`;
      fail(cursor >= lines.length || lines[cursor] !== `V: ${name}`, `${ctx}: 期望 V: ${name}`);
      cursor += 1;
      const voice = voices[name];
      const fields = new Set<string>();
      while (cursor < lines.length && (lines[cursor].startsWith("M:") || lines[cursor].startsWith("K:"))) {
        const colon = lines[cursor].indexOf(":");
        const fieldName = lines[cursor].slice(0, colon);
        const value = lines[cursor].slice(colon + 1);
        fail(fields.has(fieldName), `${ctx}: 重复的 ${fieldName}: 字段`);
        fields.add(fieldName);
        if (fieldName === "M") {
          voice.meter = parseMeter(value);
        } else {
          keyAccidentals(value);
          voice.key = value;
          voice.keys.push({ onset: voice.time, key: value });
        }
        cursor += 1;
      }
      fail(cursor >= lines.length, `${ctx}: 缺少旋律正文行`);
      const line = lines[cursor];
      fail(!line.endsWith("|"), `${ctx}: 旋律行必须以单小节线 | 结尾`);
      musicLines.set(cursor, name);
      cursor += 1;

      const bars: string[] = [];
      for (const rawBar of line.slice(0, -1).split("|")) {
        const bar = rawBar.trim();
        fail(!bar, `${ctx}: 存在空小节或不支持的双小节/反复线`);
        const rest = /^Z([2-4])?$/.exec(bar);
        if (rest) {
          const repeat = rest[1] ? Number(rest[1]) : 1;
          for (let r = 0; r < repeat; r += 1) bars.push("Z");
        } else {
          bars.push(bar);
        }
      }
      fail(bars.length < 1 || bars.length > 4, `${ctx}: 每组展开后应包含 1–4 小节，实际为 ${bars.length} 小节`);
      counts.push(bars.length);
      for (const bar of bars) {
        parseBar(bar, voice, unit, `${ctx} 第 ${voice.bars.length + 1} 小节`);
      }
    }
    fail(counts[0] !== counts[1], `第 ${group} 组: Vocal (${counts[0]} 小节) 与 Ins (${counts[1]} 小节) 小节数不一致`);
  }

  for (const name of YUE2_VOICES) {
    fail(voices[name].pending !== null, `${name}: 乐谱结尾存在未闭合连音线`);
  }
  fail(voices.Ins.chords.length > 0, "原生和弦标注只能放在 Vocal 声部中，不能写在 Ins 声部");
  fail(!sameBars(voices.Vocal.bars, voices.Ins.bars), "Vocal 与 Ins 声部的拍号/小节时间网格不一致");
  fail(!sameKeys(voices.Vocal.keys, voices.Ins.keys), "Vocal 与 Ins 声部的转调时间线不一致");

  return { text: rawText, unit, bpm, voices, musicLines, sections };
}

export interface Yue2AbcReport {
  bpm: number;
  key: string;
  meter: string;
  unitLength: string;
  measureCount: number;
  durationQuarters: string;
  nominalDurationSec: number;
  sections: { onsetQuarters: string; label: string }[];
  uniqueChords: string[];
  voices: Record<
    Yue2VoiceName,
    {
      soundingNotes: number;
      measures: number;
      chordCount: number;
      chords: { onsetQuarters: string; symbol: string }[];
      keys: { onsetQuarters: string; key: string }[];
    }
  >;
}

export function buildYue2AbcReport(score: ParsedYue2Abc): Yue2AbcReport {
  const vocal = score.voices.Vocal;
  const ins = score.voices.Ins;
  const firstBar = vocal.bars[0];
  const uniqueChords: string[] = [];
  for (const c of vocal.chords) {
    if (!uniqueChords.includes(c.symbol)) uniqueChords.push(c.symbol);
  }
  return {
    bpm: score.bpm,
    key: vocal.keys[0]?.key ?? vocal.key,
    meter: firstBar ? `${firstBar.meter[0]}/${firstBar.meter[1]}` : "4/4",
    unitLength: ratToString(score.unit),
    measureCount: vocal.bars.length,
    durationQuarters: ratToString(vocal.time),
    nominalDurationSec: Number(((ratToNumber(vocal.time) * 60) / score.bpm).toFixed(2)),
    sections: score.sections.map((s) => ({ onsetQuarters: ratToString(s.onset), label: s.label })),
    uniqueChords,
    voices: {
      Vocal: {
        soundingNotes: vocal.notes.length,
        measures: vocal.bars.length,
        chordCount: vocal.chords.length,
        chords: vocal.chords.map((c) => ({ onsetQuarters: ratToString(c.onset), symbol: c.symbol })),
        keys: vocal.keys.map((k) => ({ onsetQuarters: ratToString(k.onset), key: k.key })),
      },
      Ins: {
        soundingNotes: ins.notes.length,
        measures: ins.bars.length,
        chordCount: ins.chords.length,
        chords: [],
        keys: ins.keys.map((k) => ({ onsetQuarters: ratToString(k.onset), key: k.key })),
      },
    },
  };
}

export function inspectYue2Abc(text: string): Yue2AbcReport {
  return buildYue2AbcReport(parseYue2Abc(text));
}

export interface Yue2AbcComparison {
  match: boolean;
  comparedVoices: Yue2VoiceName[];
  tempoChangeAllowed: boolean;
  differences: string[];
}

export function compareParsedYue2Abc(
  before: ParsedYue2Abc,
  after: ParsedYue2Abc,
  options?: { voices?: "both" | Yue2VoiceName; allowTempoChange?: boolean },
): Yue2AbcComparison {
  const names: Yue2VoiceName[] =
    !options?.voices || options.voices === "both" ? ["Vocal", "Ins"] : [options.voices];
  const allowTempoChange = Boolean(options?.allowTempoChange);
  const differences: string[] = [];

  if (before.bpm !== after.bpm && !allowTempoChange) {
    differences.push(`四分音符速度变化：${before.bpm} → ${after.bpm} BPM`);
  }
  for (const name of names) {
    const a = before.voices[name];
    const b = after.voices[name];
    if (!sameBars(a.bars, b.bars)) {
      differences.push(`${name}: 小节拍号或时间网格发生变化`);
    }
    if (!sameNotes(a.notes, b.notes)) {
      const common = Math.min(a.notes.length, b.notes.length);
      let first = common;
      for (let i = 0; i < common; i += 1) {
        if (
          !ratEq(a.notes[i].onset, b.notes[i].onset) ||
          a.notes[i].midiPitch !== b.notes[i].midiPitch ||
          !ratEq(a.notes[i].duration, b.notes[i].duration)
        ) {
          first = i;
          break;
        }
      }
      differences.push(
        `${name}: 真实发声音符自第 ${first + 1} 个音符起不同（前 ${a.notes.length} 音 vs 后 ${b.notes.length} 音）`,
      );
    }
  }
  return {
    match: differences.length === 0,
    comparedVoices: names,
    tempoChangeAllowed: allowTempoChange,
    differences,
  };
}

export function compareYue2Abc(
  beforeText: string,
  afterText: string,
  options?: { voices?: "both" | Yue2VoiceName; allowTempoChange?: boolean },
): Yue2AbcComparison {
  return compareParsedYue2Abc(parseYue2Abc(beforeText), parseYue2Abc(afterText), options);
}

/**
 * 去除音乐正文中的所有和弦符号（不破坏头部声部引号），用于 `cot="melody"` 自由重编翻唱。
 * 可选 `keepVoice` 指定仅保留 Vocal 或 Ins，另一轨自动替换为等长休止符。
 */
export function stripYue2Chords(text: string, keepVoice: "both" | Yue2VoiceName = "both"): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const source = parseYue2Abc(normalized);
  const lines = normalized.split("\n");

  for (const [index, name] of source.musicLines.entries()) {
    lines[index] = lines[index].replace(
      TOKEN_RE,
      (full, chord: string | undefined, _key: string | undefined, _acc: string | undefined, note: string | undefined, _oct: string | undefined, durStr: string | undefined) => {
        if (chord !== undefined) return "";
        if (keepVoice !== "both" && name !== keepVoice && note !== undefined) {
          return `z${durStr || ""}`;
        }
        return full;
      },
    );
  }

  const output = lines.join("\n").replace(/\n*$/, "\n");
  const result = parseYue2Abc(output);
  const invariant = compareParsedYue2Abc(source, result, { voices: keepVoice });
  fail(!invariant.match, `去和弦导致旋律变化：${invariant.differences.join("；")}`);
  fail(
    result.voices.Vocal.chords.length > 0 || result.voices.Ins.chords.length > 0,
    "去和弦后仍残留和弦标注",
  );
  if (keepVoice !== "both") {
    const silenced: Yue2VoiceName = keepVoice === "Vocal" ? "Ins" : "Vocal";
    fail(result.voices[silenced].notes.length > 0, `未选中的 ${silenced} 声部未完全静音`);
  }
  return output;
}

function splitIntoNativeLengths(units: Rat): number[] {
  fail(units.d !== 1 || units.n <= 0, `无法用原生 ABC 单位表示的时值：${ratToString(units)}`);
  let left = units.n;
  const out: number[] = [];
  for (const part of SORTED_DURATIONS_DESC) {
    while (left >= part) {
      out.push(part);
      left -= part;
    }
  }
  return out;
}

function spellMidiPitch(midiPitch: number, key: string, active: Record<string, number>): string {
  const sig = keyAccidentals(key);
  const sigSum = Object.values(sig).reduce((s, v) => s + v, 0);
  const preferSharp = sigSum >= 0;

  let best:
    | { score: [number, number, number]; letter: string; alteration: number; octave: number }
    | null = null;

  for (const [letter, pc] of Object.entries(NATURAL)) {
    for (const alteration of [-1, 0, 1]) {
      const base = midiPitch - alteration - 60 - pc;
      if (((base % 12) + 12) % 12 !== 0) continue;
      const octave = Math.round(base / 12);
      const score: [number, number, number] = [
        alteration !== sig[letter] ? 1 : 0,
        Math.abs(alteration),
        (preferSharp ? alteration < 0 : alteration > 0) ? 1 : 0,
      ];
      if (
        !best ||
        score[0] < best.score[0] ||
        (score[0] === best.score[0] && score[1] < best.score[1]) ||
        (score[0] === best.score[0] && score[1] === best.score[1] && score[2] < best.score[2]) ||
        (score[0] === best.score[0] && score[1] === best.score[1] && score[2] === best.score[2] && letter < best.letter)
      ) {
        best = { score, letter, alteration, octave };
      }
    }
  }
  fail(!best, `无法拼写 MIDI 音高 ${midiPitch}`);
  const { letter, alteration, octave } = best!;
  const current = letter in active ? active[letter] : sig[letter];
  let acc = "";
  if (alteration !== current) {
    acc = alteration === -1 ? "_" : alteration === 0 ? "=" : "^";
    active[letter] = alteration;
  }
  const name =
    octave < 0
      ? letter + ",".repeat(-octave)
      : octave === 0
        ? letter
        : letter.toLowerCase() + "'".repeat(octave - 1);
  return `${acc}${name}`;
}

function compressRestBars(renderedBars: string[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < renderedBars.length) {
    if (renderedBars[i] !== "Z") {
      out.push(`${renderedBars[i]}|`);
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < renderedBars.length && renderedBars[end] === "Z") end += 1;
    const count = end - i;
    out.push(`Z${count > 1 ? count : ""}|`);
    i = end;
  }
  return out.join("");
}

export interface Yue2EventBar {
  meter?: string;
  key?: string;
  section?: string;
}

export interface Yue2EventScoreInput {
  bpm: number;
  key?: string;
  bars: Yue2EventBar[];
  /** `[onsetQuarters, durationQuarters, midiPitch]` */
  notes: [number | string, number | string, number][];
  /** `[onsetQuarters, chordSymbol]` */
  chords?: [number | string, string][];
}

function dedupHarmony(events: ChordEvent[]): ChordEvent[] {
  const out: ChordEvent[] = [];
  for (const item of events) {
    if (!out.length || out[out.length - 1].symbol !== item.symbol) {
      out.push(item);
    }
  }
  return out;
}

function compileEventsInternal(
  data: Yue2EventScoreInput,
  allowCustomSections: boolean,
): { abc: string; parsed: ParsedYue2Abc; report: Yue2AbcReport } {
  fail(!Number.isInteger(data.bpm) || data.bpm <= 0, "bpm 必须是正整数四分音符速度");
  const initialKey = data.key || "C";
  keyAccidentals(initialKey);
  fail(!Array.isArray(data.bars) || data.bars.length === 0, "bars 不能为空");

  let currentMeter = "4/4";
  let currentKey = initialKey;
  let currentSection: string | undefined;
  let time = ZERO;
  let unitDenominator = 32;

  const bars: { start: Rat; end: Rat; meter: string; key: string; section?: string }[] = [];
  for (let i = 0; i < data.bars.length; i += 1) {
    const item = data.bars[i];
    currentMeter = item.meter ?? currentMeter;
    currentKey = item.key ?? currentKey;
    const [n, d] = parseMeter(currentMeter);
    keyAccidentals(currentKey);
    unitDenominator = lcm(unitDenominator, 4 * d);
    const incoming = item.section !== undefined ? item.section : currentSection;
    if (incoming !== undefined && !allowCustomSections && !YUE2_ABC_SECTIONS.has(incoming)) {
      fail(true, `第 ${i + 1} 小节: section 必须是 ${[...YUE2_ABC_SECTIONS].join("/")} 之一`);
    }
    currentSection = incoming;
    const end = ratAdd(time, rat(4 * n, d));
    bars.push({ start: time, end, meter: currentMeter, key: currentKey, section: currentSection });
    time = end;
  }

  const notes: SoundingNote[] = [];
  for (let i = 0; i < (data.notes ?? []).length; i += 1) {
    const item = data.notes[i];
    fail(!Array.isArray(item) || item.length !== 3, `第 ${i + 1} 个音符格式应为 [onset, duration, midiPitch]`);
    const onset = parseRat(item[0], `第 ${i + 1} 个音符起音`);
    const duration = parseRat(item[1], `第 ${i + 1} 个音符时值`);
    const midiPitch = item[2];
    fail(!Number.isInteger(midiPitch) || midiPitch < 0 || midiPitch > 127, `第 ${i + 1} 个音符 MIDI 音高越界`);
    fail(
      ratCmp(onset, ZERO) < 0 || ratCmp(duration, ZERO) <= 0 || ratCmp(ratAdd(onset, duration), time) > 0,
      `第 ${i + 1} 个音符超出乐谱总时长`,
    );
    notes.push({ onset, midiPitch, duration });
    unitDenominator = lcm(unitDenominator, ratDiv(onset, rat(4)).d);
    unitDenominator = lcm(unitDenominator, ratDiv(duration, rat(4)).d);
  }
  notes.sort((a, b) => ratCmp(a.onset, b.onset) || a.midiPitch - b.midiPitch || ratCmp(a.duration, b.duration));
  fail(notes.length === 0, "纯音乐乐谱至少需要 1 个发声音符");
  for (let i = 0; i < notes.length - 1; i += 1) {
    if (ratCmp(ratAdd(notes[i].onset, notes[i].duration), notes[i + 1].onset) > 0) {
      fail(true, `第 ${ratToString(notes[i + 1].onset)} 拍存在旋律重叠音符；Ins 必须保持单旋律`);
    }
  }

  const chords: ChordEvent[] = [];
  for (let i = 0; i < (data.chords ?? []).length; i += 1) {
    const item = data.chords![i];
    fail(!Array.isArray(item) || item.length !== 2, `第 ${i + 1} 个和弦格式应为 [onset, symbol]`);
    const onset = parseRat(item[0], `第 ${i + 1} 个和弦起音`);
    const symbol = String(item[1] ?? "");
    fail(
      ratCmp(onset, ZERO) < 0 || ratCmp(onset, time) >= 0 || !CHORD_FULL_RE.test(symbol),
      `第 ${i + 1} 个和弦符号或位置非法：${JSON.stringify(symbol)}`,
    );
    chords.push({ onset, symbol });
    unitDenominator = lcm(unitDenominator, ratDiv(onset, rat(4)).d);
  }
  chords.sort((a, b) => ratCmp(a.onset, b.onset));
  for (let i = 0; i < chords.length - 1; i += 1) {
    fail(ratEq(chords[i].onset, chords[i + 1].onset), `第 ${ratToString(chords[i].onset)} 拍存在冲突/重复和弦`);
  }

  fail(
    unitDenominator > 1024 || (unitDenominator & (unitDenominator - 1)) !== 0,
    "节奏落在了原生 2 的幂拍点网格之外（如三连音），请先量化后再编译",
  );
  const unitQuarters = rat(4, unitDenominator);

  const insBars: string[] = [];
  const vocalBars: string[] = [];
  for (const bar of bars) {
    const events = notes.filter(
      (n) => ratCmp(n.onset, bar.end) < 0 && ratCmp(ratAdd(n.onset, n.duration), bar.start) > 0,
    );
    if (events.length === 0) {
      insBars.push("Z");
    } else {
      const pieces: string[] = [];
      let cursor = bar.start;
      const active: Record<string, number> = {};
      for (const ev of events) {
        const a = ratCmp(bar.start, ev.onset) > 0 ? bar.start : ev.onset;
        const evEnd = ratAdd(ev.onset, ev.duration);
        const b = ratCmp(bar.end, evEnd) < 0 ? bar.end : evEnd;
        if (ratCmp(a, cursor) > 0) {
          for (const len of splitIntoNativeLengths(ratDiv(ratSub(a, cursor), unitQuarters))) {
            pieces.push(`z${len !== 1 ? len : ""}`);
          }
        }
        const parts = splitIntoNativeLengths(ratDiv(ratSub(b, a), unitQuarters));
        parts.forEach((len, idx) => {
          const tie = idx < parts.length - 1 || ratCmp(b, evEnd) < 0 ? "-" : "";
          pieces.push(`${spellMidiPitch(ev.midiPitch, bar.key, active)}${len !== 1 ? len : ""}${tie}`);
        });
        cursor = b;
      }
      if (ratCmp(cursor, bar.end) < 0) {
        for (const len of splitIntoNativeLengths(ratDiv(ratSub(bar.end, cursor), unitQuarters))) {
          pieces.push(`z${len !== 1 ? len : ""}`);
        }
      }
      insBars.push(pieces.join(""));
    }

    let currentChord: string | null = null;
    for (let i = chords.length - 1; i >= 0; i -= 1) {
      if (ratCmp(chords[i].onset, bar.start) <= 0) {
        currentChord = chords[i].symbol;
        break;
      }
    }
    const changes: { when: Rat; symbol: string | null }[] = [{ when: bar.start, symbol: currentChord }];
    for (const c of chords) {
      if (ratCmp(c.onset, bar.start) > 0 && ratCmp(c.onset, bar.end) < 0) {
        changes.push({ when: c.onset, symbol: c.symbol });
      }
    }
    if (!changes.some((c) => c.symbol)) {
      vocalBars.push("Z");
    } else {
      const chunks: string[] = [];
      for (let i = 0; i < changes.length; i += 1) {
        const stop = i + 1 < changes.length ? changes[i + 1].when : bar.end;
        if (changes[i].symbol) chunks.push(`"${changes[i].symbol}"`);
        for (const len of splitIntoNativeLengths(ratDiv(ratSub(stop, changes[i].when), unitQuarters))) {
          chunks.push(`z${len !== 1 ? len : ""}`);
        }
      }
      vocalBars.push(chunks.join(""));
    }
  }

  const lines: string[] = [
    "X:1",
    "T:",
    `M:${bars[0].meter}`,
    `L:1/${unitDenominator}`,
    `Q:1/4=${data.bpm}`,
    EXPECTED_VOICE_HEADERS[0],
    EXPECTED_VOICE_HEADERS[1],
    `K:${bars[0].key}`,
  ];

  let idx = 0;
  while (idx < bars.length) {
    const bar = bars[idx];
    const prev = idx > 0 ? bars[idx - 1] : bar;
    let end = idx + 1;
    while (
      end < bars.length &&
      end - idx < 4 &&
      bars[end].meter === bar.meter &&
      bars[end].key === bar.key &&
      bars[end].section === bar.section
    ) {
      end += 1;
    }
    if (bar.section && (idx === 0 || bar.section !== prev.section)) {
      lines.push(`% ${bar.section}`);
    }
    for (const [voiceName, rendered] of [
      ["Vocal", vocalBars],
      ["Ins", insBars],
    ] as const) {
      lines.push(`V: ${voiceName}`);
      if (bar.meter !== prev.meter) lines.push(`M:${bar.meter}`);
      if (bar.key !== prev.key) lines.push(`K:${bar.key}`);
      lines.push(compressRestBars(rendered.slice(idx, end)));
    }
    idx = end;
  }

  const abc = `${lines.join("\n")}\n`;
  const parsed = parseYue2Abc(abc);
  fail(!sameNotes(parsed.voices.Ins.notes, notes) || parsed.voices.Vocal.notes.length > 0, "纯音乐 ABC 往返音符校验失败");
  const expectedH = dedupHarmony(chords);
  const actualH = dedupHarmony(parsed.voices.Vocal.chords);
  fail(
    expectedH.length !== actualH.length ||
      expectedH.some((c, i) => !ratEq(c.onset, actualH[i].onset) || c.symbol !== actualH[i].symbol),
    "纯音乐 ABC 往返和弦校验失败",
  );
  return { abc, parsed, report: buildYue2AbcReport(parsed) };
}

/** 将拍位事件直接编译为原生纯器乐 ABC 乐谱并做往返校验。 */
export function compileYue2Events(data: Yue2EventScoreInput): { abc: string; report: Yue2AbcReport } {
  const { abc, report } = compileEventsInternal(data, false);
  return { abc, report };
}

function subtractIntervals(start: Rat, duration: Rat, occupied: [Rat, Rat][]): [Rat, Rat][] {
  let pieces: [Rat, Rat][] = [[start, ratAdd(start, duration)]];
  for (const [left, right] of occupied) {
    const remaining: [Rat, Rat][] = [];
    for (const [a, b] of pieces) {
      if (ratCmp(right, a) <= 0 || ratCmp(left, b) >= 0) {
        remaining.push([a, b]);
      } else {
        if (ratCmp(a, left) < 0) remaining.push([a, left]);
        if (ratCmp(right, b) < 0) remaining.push([right, b]);
      }
    }
    pieces = remaining;
  }
  return pieces;
}

export interface Yue2InstrumentalTransferReport {
  vocalNotesBefore: number;
  vocalNotesAfter: number;
  originalInsNotes: number;
  unalteredInsNotes: number;
  outputInsNotes: number;
  affectedInsNotes: number;
  chordsMode: "preserved" | "removed";
  overlapPolicy: "vocal" | "error";
  nominalDurationSec: number;
}

/**
 * 纯音乐核心移轨：将 `V: Vocal` 的全部发声音符（音高、起音、时值）迁入 `V: Ins`，
 * `V: Vocal` 仅保留休止符与原和弦标注（或按需去和弦用于自由重编）。
 */
export function instrumentalizeYue2Abc(
  rawText: string,
  options?: { overlap?: "vocal" | "error"; keepChords?: boolean },
): { abc: string; transfer: Yue2InstrumentalTransferReport } {
  const overlap = options?.overlap ?? "vocal";
  const keepChords = options?.keepChords ?? true;
  fail(!rawText.trim(), "需要非空的原生 YuE2 ABC 乐谱");

  const source = parseYue2Abc(rawText);
  const vocal = source.voices.Vocal;
  const ins = source.voices.Ins;
  fail(vocal.notes.length === 0 && ins.notes.length === 0, "乐谱中没有任何发声音符");

  const occupied: [Rat, Rat][] = vocal.notes.map((n) => [n.onset, ratAdd(n.onset, n.duration)]);
  const merged: SoundingNote[] = vocal.notes.map((n) => ({ ...n }));
  let unalteredIns = 0;
  let affectedIns = 0;

  for (const n of ins.notes) {
    const pieces = subtractIntervals(n.onset, n.duration, occupied);
    const untouched =
      pieces.length === 1 && ratEq(pieces[0][0], n.onset) && ratEq(pieces[0][1], ratAdd(n.onset, n.duration));
    if (untouched) {
      unalteredIns += 1;
    } else {
      fail(overlap === "error", "Vocal 与 Ins 存在重叠音符；请改用 vocal 优先策略或手动编排后再转换");
      affectedIns += 1;
    }
    for (const [a, b] of pieces) {
      merged.push({ onset: a, midiPitch: n.midiPitch, duration: ratSub(b, a) });
    }
  }
  merged.sort((a, b) => ratCmp(a.onset, b.onset) || a.midiPitch - b.midiPitch || ratCmp(a.duration, b.duration));

  const barStarts = new Set(vocal.bars.map((b) => ratToString(b.start)));
  for (const k of vocal.keys) {
    fail(!barStarts.has(ratToString(k.onset)), "存在小节中途内联转调 [K:...]，请先整理为小节起始转调再移轨");
  }

  const sectionByStart = new Map(source.sections.map((s) => [ratToString(s.onset), s.label]));
  const bars: Yue2EventBar[] = vocal.bars.map((b) => {
    let activeKey = vocal.keys[0].key;
    for (let i = vocal.keys.length - 1; i >= 0; i -= 1) {
      if (ratCmp(vocal.keys[i].onset, b.start) <= 0) {
        activeKey = vocal.keys[i].key;
        break;
      }
    }
    const sec = sectionByStart.get(ratToString(b.start));
    return {
      meter: `${b.meter[0]}/${b.meter[1]}`,
      key: activeKey,
      ...(sec ? { section: sec } : {}),
    };
  });

  const chords: [string, string][] = [];
  if (keepChords) {
    for (const c of vocal.chords) {
      const onsetStr = ratToString(c.onset);
      if (chords.length > 0 && chords[chords.length - 1][0] === onsetStr) {
        fail(chords[chords.length - 1][1] !== c.symbol, `同一拍点 ${onsetStr} 存在冲突和弦`);
        continue;
      }
      chords.push([onsetStr, c.symbol]);
    }
  }

  const compiled = compileEventsInternal(
    {
      bpm: source.bpm,
      key: vocal.keys[0].key,
      bars,
      notes: merged.map((n) => [ratToString(n.onset), ratToString(n.duration), n.midiPitch]),
      chords,
    },
    true,
  );

  // 确认原 Vocal 全部发声音符已完整保留在 Ins 中
  for (const vn of vocal.notes) {
    const found = compiled.parsed.voices.Ins.notes.some(
      (tn) => ratEq(tn.onset, vn.onset) && tn.midiPitch === vn.midiPitch && ratEq(tn.duration, vn.duration),
    );
    fail(!found, "Vocal 旋律移轨后出现音符丢失");
  }

  return {
    abc: compiled.abc,
    transfer: {
      vocalNotesBefore: vocal.notes.length,
      vocalNotesAfter: 0,
      originalInsNotes: ins.notes.length,
      unalteredInsNotes: unalteredIns,
      outputInsNotes: merged.length,
      affectedInsNotes: affectedIns,
      chordsMode: keepChords ? "preserved" : "removed",
      overlapPolicy: overlap,
      nominalDurationSec: compiled.report.nominalDurationSec,
    },
  };
}
