export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

export type SubtitleFormat = "srt" | "vtt" | "lrc" | "csv";

export const SUBTITLE_FORMATS: { id: SubtitleFormat; label: string; hint: string }[] = [
  { id: "srt", label: "SRT 字幕", hint: "剪映、Premiere、达芬奇通用" },
  { id: "vtt", label: "VTT 字幕", hint: "网页播放器" },
  { id: "lrc", label: "LRC 歌词", hint: "音乐播放器逐行滚动" },
  { id: "csv", label: "CSV 表格", hint: "Excel 打开校对" },
];

const TIME = /(\d+):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/;

function ms(h: string, m: string, s: string, f: string) {
  return Number(h) * 3_600_000 + Number(m) * 60_000 + Number(s) * 1000 + Number(f.padEnd(3, "0"));
}

export function parseSrt(source: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const block of source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((line) => TIME.test(line));
    if (at < 0) continue;
    const match = TIME.exec(lines[at])!;
    const text = lines.slice(at + 1).join("\n").trim();
    if (!text) continue;
    cues.push({
      startMs: ms(match[1], match[2], match[3], match[4]),
      endMs: ms(match[5], match[6], match[7], match[8]),
      text,
    });
  }
  return cues;
}

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

function clock(total: number, separator: string) {
  const value = Math.max(0, Math.round(total));
  return `${pad(Math.floor(value / 3_600_000))}:${pad(Math.floor((value % 3_600_000) / 60_000))}:${pad(Math.floor((value % 60_000) / 1000))}${separator}${pad(value % 1000, 3)}`;
}

function lrcClock(total: number) {
  const centis = Math.max(0, Math.round(total / 10));
  return `[${pad(Math.floor(centis / 6000))}:${pad(Math.floor((centis % 6000) / 100))}.${pad(centis % 100)}]`;
}

/** 以 = + - @ 开头的单元格会被 Excel 当公式执行，前面补单引号。 */
function csvCell(value: string) {
  const text = /^[=+\-@\t]/.test(value) ? `'${value}` : value;
  return `"${text.replace(/"/g, '""')}"`;
}

export function formatSubtitles(cues: SubtitleCue[], format: SubtitleFormat): string {
  switch (format) {
    case "srt":
      return `${cues.map((cue, index) => `${index + 1}\n${clock(cue.startMs, ",")} --> ${clock(cue.endMs, ",")}\n${cue.text}`).join("\n\n")}\n`;
    case "vtt":
      return `WEBVTT\n\n${cues.map((cue) => `${clock(cue.startMs, ".")} --> ${clock(cue.endMs, ".")}\n${cue.text}`).join("\n\n")}\n`;
    case "lrc":
      return `${cues.map((cue) => `${lrcClock(cue.startMs)}${cue.text.replace(/\s*\n\s*/g, " ")}`).join("\n")}\n`;
    case "csv":
      // 带 BOM，Excel 才会按 UTF-8 读中文
      return `\uFEFF开始,结束,文本\r\n${cues.map((cue) => [clock(cue.startMs, "."), clock(cue.endMs, "."), csvCell(cue.text)].join(",")).join("\r\n")}\r\n`;
  }
}
