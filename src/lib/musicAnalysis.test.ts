import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPackage, Settings } from "./types";

vi.mock("./audioPrep", () => ({ ensureMonoWav: vi.fn(async () => "C:\\cache\\source_converted.wav") }));
vi.mock("./catalog", () => ({ packageById: vi.fn() }));
vi.mock("./engineApi", () => ({
  withEngineSession: <T>(work: () => Promise<T>) => work(),
  ensureEngineReady: vi.fn(async () => ({})),
  ensureLoaded: vi.fn(async () => undefined),
  packageIsInstalled: vi.fn(async () => true),
}));
vi.mock("./native", async original => ({
  ...await original<typeof import("./native")>(),
  native: {
    transcribe: vi.fn(async () => ({ text: "[Verse]\n一句歌词" })),
    recognizeMusicStyle: vi.fn(async () => ({
      style: "Mandarin synth-pop, warm female vocal, 92 BPM",
      genre: "Mandarin synth-pop",
      caption: "Warm female vocal over analog synths and a tight electronic rhythm section.",
      bpm: 92,
      key: "A minor",
      signature: "4",
    })),
    removePath: vi.fn(async () => undefined),
  },
}));
vi.mock("./referenceTranscription", () => ({ referenceTranscriptionModel: vi.fn() }));
vi.mock("./results", () => ({ createPending: vi.fn(async () => "C:\\cache\\analysis") }));

import { ensureMonoWav } from "./audioPrep";
import { packageById } from "./catalog";
import { packageIsInstalled } from "./engineApi";
import { formatRecognizedLyrics, recognizeMusicLyricsDetailed, recognizeMusicStyle, transcriptionText } from "./musicAnalysis";
import { native } from "./native";
import { referenceTranscriptionModel } from "./referenceTranscription";

const pkg = { id: "moss_music_style_q4", display_name: "MOSS Music 曲风识别" } as ModelPackage;
const settings = { paths: { modelsRoot: "C:\\models" } } as Settings;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(packageById).mockReturnValue({ family: {} as never, pkg });
  vi.mocked(packageIsInstalled).mockResolvedValue(true);
  vi.mocked(referenceTranscriptionModel).mockResolvedValue({ family: { family: "whisper" }, pkg, installed: true } as never);
  vi.mocked(ensureMonoWav).mockResolvedValue("C:\\cache\\source_converted.wav");
  vi.mocked(native.recognizeMusicStyle).mockResolvedValue({
    style: "Mandarin synth-pop, warm female vocal, 92 BPM",
    genre: "Mandarin synth-pop",
    caption: "Warm female vocal over analog synths and a tight electronic rhythm section.",
    bpm: 92,
    key: "A minor",
    signature: "4",
  });
});

describe("music analysis response parsing", () => {
  it("reads ordinary transcription responses", () => {
    expect(transcriptionText({ text: "  [Verse]\n一句歌词  " })).toBe("[Verse]\n一句歌词");
  });

  it("reads chat-shaped audio answers", () => {
    expect(transcriptionText({ choices: [{ message: { content: "Mandarin pop, 92 BPM" } }] })).toBe("Mandarin pop, 92 BPM");
  });

  it("returns an empty string for an unusable response", () => {
    expect(transcriptionText({ ok: true })).toBe("");
  });

  it("formats plain recognized lyrics as an intro and numbered verse", () => {
    expect(formatRecognizedLyrics({
      text: "不小心睡过头了。闹钟还躺在梦里！让咖啡来拯救我？挤上地铁继续打气。",
    })).toBe([
      "[Intro]",
      "",
      "[Verse 1]",
      "不小心睡过头了",
      "闹钟还躺在梦里",
      "让咖啡来拯救我",
      "挤上地铁继续打气",
    ].join("\n"));
  });

  it("normalizes existing section labels and spacing without changing the lyrics", () => {
    expect(formatRecognizedLyrics({
      text: "[主歌]\n不小心睡过头了\n\n[副歌] 现在能准点下班也算是个奇迹",
    })).toBe("[Verse 1]\n不小心睡过头了\n\n[Chorus]\n现在能准点下班也算是个奇迹");
  });

  it("keeps the requested music-generation lyric layout", () => {
    const lyrics = [
      "[Intro]",
      "",
      "[Verse 1]",
      "不小心睡过头了",
      "闹钟还躺在梦里",
      "让咖啡来拯救我",
      "挤上地铁继续打气",
      "我并非不想努力",
      "只是想要准点回去",
      "有工资入我卡里",
      "月底到账就是我的底气",
      "",
      "[Chorus]",
      "现在能准点下班也算是个奇迹",
    ].join("\n");
    expect(formatRecognizedLyrics({ text: lyrics })).toBe(lyrics);
  });

  it("formats segment-only ASR responses", () => {
    expect(formatRecognizedLyrics({
      sample_rate: 16000,
      segments: [{ start_sample: 0, end_sample: 32000, text: "只有分段也能识别" }],
    })).toBe("[Intro]\n\n[Verse 1]\n只有分段也能识别");
  });

  it("keeps per-line singing times for score matching", async () => {
    vi.mocked(native.transcribe).mockResolvedValueOnce({
      sample_rate: 10,
      segments: [{ start_sample: 20, end_sample: 60, text: "第一句\n第二句" }],
    });
    const result = await recognizeMusicLyricsDetailed("D:\\music\\song.mp3", settings);
    expect(result.lineTimings).toEqual([
      { text: "第一句", start: 2 },
      { text: "第二句", start: 4 },
    ]);
  });

  it("uses long timestamp gaps to create separate numbered verses", () => {
    expect(formatRecognizedLyrics({
      sample_rate: 10,
      text: "第一句 第二句 第三句",
      segments: [
        { start_sample: 20, end_sample: 40, text: "第一句" },
        { start_sample: 42, end_sample: 60, text: "第二句" },
        { start_sample: 85, end_sample: 100, text: "第三句" },
      ],
    })).toBe("[Intro]\n\n[Verse 1]\n第一句\n第二句\n\n[Verse 2]\n第三句");
  });

  const sung = (rows: [string, number][]) => {
    let at = 0;
    const segments = rows.map(([text, gap]) => {
      const start = at + gap * 10;
      at = start + 60;
      return { start_sample: start, end_sample: at, text };
    });
    return formatRecognizedLyrics({ sample_rate: 10, segments })
      .split("\n\n").slice(1).map((block) => { const [label, ...lines] = block.split("\n"); return `${label}${lines.length}`; });
  };

  it("慢歌每句之间都停几秒时，不把每一句拆成一段", () => {
    expect(sung([
      ["树叶落在窗前", 0], ["溪水流过山间", 2.8], ["月光照着旧城", 2.8], ["微风吹过屋檐", 2.9],
      ["渡过深渊不再回头", 2.8], ["一路纤纤细数思念", 2.9], ["白雪落满长街", 4.1], ["轻轻唤醒春天", 2.8],
      ["渡过深渊不再回头", 2.8], ["一路纤纤细数思念", 2.7],
    ])).toEqual(["[Verse 1]4", "[Chorus]2", "[Verse 2]2", "[Chorus]2"]);
  });

  it("停顿明显长于平常时分段，孤零零的一句并入相邻段落", () => {
    expect(sung([
      ["第一段的开头", 0], ["早晨出门上班", 0.4], ["中午吃碗热面", 0.3], ["傍晚看看晚霞", 0.4],
      ["间奏之后的句子", 15], ["时间慢慢流淌", 3.3], ["夜里点一盏灯", 0.4], ["安静地写封信", 0.3],
    ])).toEqual(["[Verse 1]4", "[Verse 2]4"]);
  });

  it("只有开头两句重复的副歌按四句补齐", () => {
    expect(sung([
      ["闹钟没响她先来", 0], ["掀开被子催起床", 1], ["群里发来养生报", 1], ["不回消息就警告", 1],
      ["世上只有妈妈好", 1], ["有妈的孩子像块宝", 0.4], ["冰箱塞满炖肉", 0.8], ["嘴上嫌我睡懒觉", 0],
      ["降温三度催穿衣", 0.5], ["秋裤毛衣套个牢", 0.5],
      ["世上只有妈妈好", 0.8], ["有妈的孩子像块宝", 0.4], ["走进温暖怀抱", 0.8], ["烦恼全都清零", 0],
      ["唠叨都是暗号", 0.4], ["老妈真的搞笑", 0.4],
    ])).toEqual(["[Verse 1]4", "[Chorus]4", "[Verse 2]2", "[Chorus]4", "[Outro]2"]);
  });

  it("recognizes repeated lyric blocks as choruses", () => {
    expect(formatRecognizedLyrics({
      sample_rate: 10,
      text: "主歌甲 主歌乙 一起回家 今晚出发 主歌丙 主歌丁 一起回家 今晚出发",
      segments: [
        { start_sample: 0, end_sample: 20, text: "主歌甲\n主歌乙" },
        { start_sample: 40, end_sample: 60, text: "一起回家\n今晚出发" },
        { start_sample: 80, end_sample: 100, text: "主歌丙\n主歌丁" },
        { start_sample: 120, end_sample: 140, text: "一起回家\n今晚出发" },
      ],
    })).toBe([
      "[Intro]",
      "",
      "[Verse 1]",
      "主歌甲",
      "主歌乙",
      "",
      "[Chorus]",
      "一起回家",
      "今晚出发",
      "",
      "[Verse 2]",
      "主歌丙",
      "主歌丁",
      "",
      "[Chorus]",
      "一起回家",
      "今晚出发",
    ].join("\n"));
  });

  it("finds a repeated chorus even when ASR returns one continuous segment", () => {
    expect(formatRecognizedLyrics({
      text: ["清晨醒来", "穿过街道", "一起回家", "今晚出发", "夜色降临", "灯火亮起", "一起回家", "今晚出发"].join("\n"),
    })).toContain("[Chorus]\n一起回家\n今晚出发");
  });

  it("does not invent a chorus when no lyric block repeats", () => {
    const result = formatRecognizedLyrics({ text: "第一句。第二句。第三句。第四句。" });
    expect(result).toBe("[Intro]\n\n[Verse 1]\n第一句\n第二句\n第三句\n第四句");
    expect(result).not.toContain("[Chorus]");
  });

  it("converts style audio to 16 kHz before calling the dedicated MOSS captioner", async () => {
    await expect(recognizeMusicStyle("D:\\music\\song.flac", settings)).resolves.toMatchObject({
      genre: "Mandarin synth-pop",
      bpm: 92,
    });
    expect(ensureMonoWav).toHaveBeenCalledWith("D:\\music\\song.flac", "C:\\cache\\analysis", 16000);
    expect(native.recognizeMusicStyle).toHaveBeenCalledWith(settings.paths.modelsRoot, "C:\\cache\\source_converted.wav");
    expect(native.transcribe).not.toHaveBeenCalled();
  });
});
