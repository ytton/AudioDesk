import { parseSrt } from "./subtitles";

/** 台词导入：字幕去掉序号和时间轴，其余按纯文本处理。 */
export function scriptFromFile(name: string, content: string): string {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (/\.srt$/i.test(name)) {
    const cues = parseSrt(text);
    if (cues.length) return cues.map((cue) => cue.text.replace(/\s*\n\s*/g, " ")).join("\n");
  }
  return text.trim();
}

/** 批量配音：每个非空行是一条独立作品；同一行里的 {{语气}} 指令照常生效。 */
export function batchLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}
