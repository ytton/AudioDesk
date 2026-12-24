import { describe, expect, it } from "vitest";
import { batchLines, scriptFromFile } from "./scriptImport";
import { formatSubtitles, parseSrt } from "./subtitles";

const srt = "\uFEFF1\r\n00:00:01,500 --> 00:00:03,000\r\n第一句\r\n\r\n2\r\n01:02:03,004 --> 01:02:05,000\r\n第二句\r\n接着说\r\n";

describe("subtitles", () => {
  it("parses BOM, CRLF and multi-line cues", () => {
    const cues = parseSrt(srt);
    expect(cues.map((c) => [c.startMs, c.endMs])).toEqual([[1500, 3000], [3723004, 3725000]]);
    expect(cues[0].text).toBe("第一句");
    expect(cues[1].text).toContain("接着说");
  });

  it("round-trips SRT and ignores malformed blocks", () => {
    const cues = parseSrt(srt);
    expect(parseSrt(formatSubtitles(cues, "srt"))).toEqual(cues);
    expect(parseSrt("随便写的文字\n\n没有时间轴")).toEqual([]);
  });

  it("writes each export format in its own syntax", () => {
    const cues = [{ startMs: 61230, endMs: 62000, text: '他说"好"' }];
    expect(formatSubtitles(cues, "vtt")).toMatch(/^WEBVTT/);
    expect(formatSubtitles(cues, "vtt")).toContain("00:01:01.230 --> 00:01:02.000");
    expect(formatSubtitles(cues, "lrc")).toContain("[01:01.23]");
    expect(formatSubtitles(cues, "csv")).toContain('"他说""好"""');
  });
});

describe("script import", () => {
  it("drops timing from subtitles but keeps plain text", () => {
    expect(batchLines(scriptFromFile("a.SRT", srt))[0]).toBe("第一句");
    expect(scriptFromFile("a.srt", srt)).not.toContain("-->");
    expect(scriptFromFile("a.txt", "\uFEFF甲\r\n乙")).toBe("甲\n乙");
  });

  it("splits batches on non-empty lines", () => {
    expect(batchLines(" 甲 \n\n\r\n乙\n")).toEqual(["甲", "乙"]);
  });
});
