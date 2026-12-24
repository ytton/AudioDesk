import { describe, expect, it, vi } from "vitest";
import * as engineApi from "./engineApi";
import {
  activeLyricAt,
  alignLyricsToTimedSegments,
  estimateLyricsTimeline,
  extractTimedSpansFromResponse,
  formatLyricsToLrc,
  isNonChineseLyrics,
  mapWordTimestampsToLyrics,
  mergeLyricsTranslations,
  parseInlineTimestampedTranscript,
  parseLrcLyrics,
  parseLyricsTranslationResponse,
  selectLyricSyncModel,
  stripSpeakerPrefix,
} from "./musicLyricsSync";
import type { Settings } from "./types";

describe("musicLyricsSync", () => {
  it("parses standard and multi-timestamp LRC lyrics with offset", () => {
    const raw = [
      "[ti:夜空中最亮的星]",
      "[offset:500]",
      "[00:05.50]第一句歌词",
      "[00:12.00][00:40.00]副歌重复句",
    ].join("\n");
    const lines = parseLrcLyrics(raw, 60);
    expect(lines).not.toBeNull();
    expect(lines).toHaveLength(3);
    expect(lines![0]).toMatchObject({ text: "第一句歌词", start: 5 });
    expect(lines![1]).toMatchObject({ text: "副歌重复句", start: 11.5 });
    expect(lines![2]).toMatchObject({ text: "副歌重复句", start: 39.5 });
  });

  it("estimates timeline skipping silent intro when PCM audio starts later", () => {
    const sampleRate = 8000;
    const duration = 30;
    const samples = new Float32Array(sampleRate * duration);
    // 前 5 秒静音，第 5-27 秒模拟 800Hz 人声中频信号
    for (let i = sampleRate * 5; i < sampleRate * 27; i += 1) {
      samples[i] = 0.5 * Math.sin((2 * Math.PI * 800 * i) / sampleRate);
    }
    const lyrics = [
      "[Intro]",
      "",
      "[Verse 1]",
      "窗外的风轻轻吹过",
      "街道亮起温暖灯光",
      "",
      "[Chorus]",
      "我们一起向前奔跑吧",
      "[Outro]",
    ].join("\n");
    const data = estimateLyricsTimeline(lyrics, duration, { samples, sampleRate });
    expect(data.source).toBe("estimated");
    expect(data.lines).toHaveLength(3);
    expect(data.lines[0].section).toBe("Verse 1");
    expect(data.lines[0].start).toBeGreaterThanOrEqual(4.5);
    expect(data.lines[2].section).toBe("Chorus");
    expect(data.lines[2].end).toBeLessThanOrEqual(27.5);
    expect(data.lines[0].start).toBeLessThan(data.lines[1].start);
    expect(data.lines[1].start).toBeLessThan(data.lines[2].start);
  });

  it("前奏、尾奏里写了歌词时照常显示段落名", () => {
    const lyrics = "[Intro]\n醒来啦\n\n[Chorus]\n一起向前奔跑\n\n[Outro]\n慢慢走远了\n灯也灭了";
    const spans = ["醒来啦", "一起向前奔跑", "慢慢走远了", "灯也灭了"].map((text, index) => ({ text, start: index * 5, end: index * 5 + 4 }));
    expect(alignLyricsToTimedSegments(lyrics, spans, 20).map((line) => line.section)).toEqual(["Intro", "Chorus", "Outro", undefined]);
  });

  it("anchors estimated sections to SheetSage2 ABC cover score when available", () => {
    const abc = [
      "X:1",
      "M:4/4",
      "L:1/4",
      "Q:1/4=120",
      "% Intro",
      "V:vocal",
      "Z4",
      "% Verse",
      "V:vocal",
      "C D E F | G A B c | C D E F | G A B c |",
      "% Chorus",
      "V:vocal",
      "c B A G | F E D C | c B A G | F E D C |",
    ].join("\n");
    const lyrics = [
      "[Verse]",
      "主歌第一句",
      "主歌第二句",
      "",
      "[Chorus]",
      "副歌高潮句",
    ].join("\n");
    const data = estimateLyricsTimeline(lyrics, 24, { coverScore: abc });
    expect(data.source).toBe("score");
    expect(data.lines).toHaveLength(3);
    // 120 BPM 下 4/4 一小节 2 秒：Intro 4小节=8s，Verse 4小节=8..16s，Chorus 4小节=16..24s
    expect(data.lines[0].start).toBeCloseTo(8, 1);
    expect(data.lines[2].start).toBeCloseTo(16, 1);
  });

  it("aligns known lyrics monotonically onto ASR timed spans including repeated choruses", () => {
    const lyrics = [
      "[Verse 1]",
      "清晨的阳光洒在窗台",
      "微风带来远方的消息",
      "[Chorus]",
      "一起唱这首快乐的歌",
      "[Verse 2]",
      "傍晚的晚霞染红天空",
      "[Chorus]",
      "一起唱这首快乐的歌",
    ].join("\n");
    const asrSpans = [
      { text: "清晨的阳光洒在窗台", start: 6.2, end: 9.8 },
      // 故意缺一句 Verse 1 第二句，测试锚点间插值
      { text: "一起唱这首快乐的歌", start: 15.0, end: 19.2 },
      { text: "傍晚的晚霞染红天空", start: 22.5, end: 26.0 },
      { text: "一起唱这首快乐的歌", start: 29.0, end: 33.4 },
    ];
    const aligned = alignLyricsToTimedSegments(lyrics, asrSpans, 40);
    expect(aligned).toHaveLength(5);
    expect(aligned[0]).toMatchObject({ start: 6.2, matched: true });
    // 第二句应在 9.8..15.0 之间平滑插值
    expect(aligned[1].matched).toBe(false);
    expect(aligned[1].start).toBeGreaterThanOrEqual(9.8);
    expect(aligned[1].end).toBeLessThanOrEqual(15.05);
    // 两遍相同副歌应各自匹配到对应时间段
    expect(aligned[2]).toMatchObject({ start: 15.0, matched: true });
    expect(aligned[3]).toMatchObject({ start: 22.5, matched: true });
    expect(aligned[4]).toMatchObject({ start: 29.0, matched: true });
  });

  it("extracts forced aligner word timestamps and maps them back onto multi-line lyrics", () => {
    const response = {
      words: [
        { word: "今天", start_ms: 1000, end_ms: 1600 },
        { word: "天气", start_ms: 1650, end_ms: 2300 },
        { word: "真好", start_ms: 2350, end_ms: 3000 },
        { word: "我们", start_ms: 4200, end_ms: 4800 },
        { word: "去散步", start_ms: 4850, end_ms: 5900 },
      ],
    };
    const spans = extractTimedSpansFromResponse(response);
    expect(spans).toHaveLength(5);
    const mapped = mapWordTimestampsToLyrics("今天天气真好\n我们去散步", spans, 10);
    expect(mapped).not.toBeNull();
    expect(mapped![0]).toMatchObject({ text: "今天天气真好", start: 1, end: 3, matched: true });
    expect(mapped![1]).toMatchObject({ text: "我们去散步", start: 4.2, end: 5.9, matched: true });
  });

  it("resolves active lyric line and round-trips LRC export with offset", () => {
    const lines = [
      { id: "0", text: "第一句", start: 5, end: 9, matched: true },
      { id: "1", text: "第二句", start: 10, end: 15, matched: true },
    ];
    expect(activeLyricAt(lines, 2).index).toBe(-1);
    expect(activeLyricAt(lines, 7)).toEqual({ index: 0, progress: 0.4 });
    expect(activeLyricAt(lines, 9.6, 0.5).index).toBe(1);

    const lrc = formatLyricsToLrc(lines, { title: "测试曲" });
    expect(lrc).toContain("[ti:测试曲]");
    expect(lrc).toContain("[00:05.00]第一句");
    expect(lrc).toContain("[00:10.00]第二句");
    const reparsed = parseLrcLyrics(lrc, 20);
    expect(reparsed?.map((l) => [l.text, l.start])).toEqual([
      ["第一句", 5],
      ["第二句", 10],
    ]);
  });

  it("round-trips bilingual LRC lyrics with shared timestamps", () => {
    const bilingual = [
      { id: "0", text: "Hello from the other side", translation: "你好，来自彼岸的我", start: 4.5, end: 9.2, matched: true },
      { id: "1", text: "I must have called a thousand times", translation: "我一定打过上千次电话", start: 9.5, end: 14.0, matched: true },
    ];
    const lrc = formatLyricsToLrc(bilingual, { title: "Hello" });
    expect(lrc).toContain("[00:04.50]Hello from the other side\n[00:04.50]你好，来自彼岸的我");
    const parsed = parseLrcLyrics(lrc, 20);
    expect(parsed).toHaveLength(2);
    expect(parsed![0]).toMatchObject({ text: "Hello from the other side", translation: "你好，来自彼岸的我", start: 4.5 });
    expect(parsed![1]).toMatchObject({ text: "I must have called a thousand times", translation: "我一定打过上千次电话", start: 9.5 });
  });

  it("parses LLM bilingual translation responses in JSON, fenced, or numbered formats and deduplicates identical Chinese lines", () => {
    const originals = ["Take my hand tonight", "今夜牵起我的手", "Run into the light"];
    const jsonResp = '```json\n{"translations": ["今晚牵起我的手", "今夜牵起我的手", "奔向那道光芒"]}\n```';
    expect(parseLyricsTranslationResponse(jsonResp, originals)).toEqual([
      "今晚牵起我的手",
      undefined,
      "奔向那道光芒",
    ]);

    const numberedResp = "1. 今晚牵起我的手\n2. \n3. 奔向光芒";
    expect(parseLyricsTranslationResponse(numberedResp, originals)).toEqual([
      "今晚牵起我的手",
      undefined,
      "奔向光芒",
    ]);

    const merged = mergeLyricsTranslations(
      [
        { id: "new-0", text: "Take my hand tonight", start: 2, end: 5 },
        { id: "new-1", text: "Run into the light", start: 6, end: 9 },
      ],
      [
        { id: "old-0", text: "Take my hand tonight", translation: "今晚牵起我的手", start: 1, end: 4 },
        { id: "old-1", text: "Run into the light", translation: "奔向那道光芒", start: 5, end: 8 },
      ],
    );
    expect(merged.map((line) => line.translation)).toEqual(["今晚牵起我的手", "奔向那道光芒"]);
  });

  it("parses MOSS-Transcribe-Diarize inline timeline formats and strips speaker tags", () => {
    expect(stripSpeakerPrefix("[S01] 你好世界")).toBe("你好世界");
    expect(stripSpeakerPrefix("Speaker 2: Hello")).toBe("Hello");

    const mossInline = "[0.28][S01] 窗外的风轻轻吹过 [4.52][5.10][S01] 街道亮起温暖灯光 [9.80]";
    const spans = parseInlineTimestampedTranscript(mossInline, 20);
    expect(spans).toEqual([
      { text: "窗外的风轻轻吹过", start: 0.28, end: 4.52 },
      { text: "街道亮起温暖灯光", start: 5.1, end: 9.8 },
    ]);

    const rangeText = "[00:05.50 - 00:09.20] S01: 第一句歌词\n[00:10.00 - 00:14.50] S01: 第二句歌词";
    const fromResponse = extractTimedSpansFromResponse({ text: rangeText, segments: [] }, 30);
    expect(fromResponse).toEqual([
      { text: "第一句歌词", start: 5.5, end: 9.2 },
      { text: "第二句歌词", start: 10, end: 14.5 },
    ]);
  });

  it("aligns multiple lyric lines inside one long MOSS segment and across segment boundaries accurately", () => {
    const lyrics = [
      "[Verse]",
      "窗外的风轻轻吹过",
      "街道亮起温暖灯光",
      "我一个人走在夜里",
    ].join("\n");
    // 模拟 MOSS 把三句歌词合并在一条 8s~20s 的连续时间段里（并夹带一个错字）
    const mossSegments = [
      { text: "[S01] 窗外的风轻轻吹过 街道亮起温暖灯光 我一个人走在夜里", start: 8.0, end: 20.0 },
    ];
    const aligned = alignLyricsToTimedSegments(lyrics, mossSegments, 30);
    expect(aligned).toHaveLength(3);
    expect(aligned[0].matched).toBe(true);
    expect(aligned[1].matched).toBe(true);
    expect(aligned[2].matched).toBe(true);
    // 三句各 8 字，均匀切分在 8..12, 12..16, 16..20 附近
    expect(aligned[0].start).toBeCloseTo(8.0, 0);
    expect(aligned[1].start).toBeCloseTo(12.0, 0);
    expect(aligned[2].start).toBeCloseTo(16.0, 0);
    expect(aligned[2].end).toBeCloseTo(20.0, 0);
  });

  it("prioritizes MOSS-Transcribe-Diarize over non-timeline default ASR when installed", async () => {
    const spy = vi.spyOn(engineApi, "packageIsInstalled").mockImplementation(async (_root, pkg) => {
      return pkg.id === "moss_transcribe_diarize_q8_0" || pkg.id === "qwen3_asr_1_7b_q8_0" || pkg.id === "qwen3_forced_aligner_0_6b_q8_0";
    });
    try {
      const settings = {
        paths: { modelsRoot: "C:\\models" },
        modelDefaults: { asr: "qwen3_asr_1_7b_q8_0" },
      } as Settings;
      const choice = await selectLyricSyncModel(settings, true);
      expect(choice?.kind).toBe("moss");
      expect(choice?.pkg.id).toBe("moss_transcribe_diarize_q8_0");
    } finally {
      spy.mockRestore();
    }
  });

  it("detects non-Chinese lyrics accurately including Japanese Kanji+Kana, Korean, English, and mixed choruses", () => {
    expect(isNonChineseLyrics([
      { text: "Take my hand tonight" },
      { text: "Run into the neon light" },
    ])).toBe(true);

    // 含大量汉字的日语歌词必须通过假名判为非中文
    expect(isNonChineseLyrics([
      { text: "夜空の下で君を待つ" },
      { text: "星が降る静かな夜に" },
    ])).toBe(true);

    // 韩语歌词
    expect(isNonChineseLyrics([
      { text: "오늘 밤 너를 생각해" },
      { text: "별빛 아래 걸어가" },
    ])).toBe(true);

    // 纯中文与夹带极少口语英文词的中文歌不触发翻译
    expect(isNonChineseLyrics([
      { text: "窗外的风轻轻吹过" },
      { text: "街道亮起温暖灯光" },
    ])).toBe(false);
    expect(isNonChineseLyrics([
      { text: "Baby 你不要走" },
      { text: "今晚的月色很温柔" },
      { text: "OK 我会一直等你" },
    ])).toBe(false);

    // 只有无意义英文语气词时不触发翻译
    expect(isNonChineseLyrics([
      { text: "Oh yeah la la la" },
    ])).toBe(false);

    // 中文主歌 + 多行纯英文副歌触发双语翻译
    expect(isNonChineseLyrics([
      { text: "窗外的风轻轻吹过" },
      { text: "Take my hand and never let go" },
      { text: "We are dancing in the moonlight" },
    ])).toBe(true);
  });
});
