import { describe, expect, it } from "vitest";
import {
  buildMusicWindows,
  buildStructureMessages,
  formatWindows,
  parseStructure,
} from "./musicSemantics";

function windowsFixture() {
  const rate = 100;
  const duration = 20;
  const vocals = new Float32Array(rate * duration);
  const instrumental = new Float32Array(rate * duration);
  for (let i = 0; i < vocals.length; i++) {
    const loudVocal = i < rate * 8;
    vocals[i] = loudVocal ? 0.8 : 0.02;
    instrumental[i] = loudVocal ? 0.1 : 0.5;
  }
  return buildMusicWindows({
    duration,
    vocals,
    instrumental,
    sampleRate: rate,
    windowSeconds: 4,
    asrSegments: [
      { start_sample: 100 * 1, end_sample: 100 * 3, text: "第一句" },
      { start_sample: 100 * 9, end_sample: 100 * 11, text: "第二句" },
    ],
    asrSampleRate: 100,
  });
}

describe("buildMusicWindows", () => {
  it("measures vocal ratio and lyrics per window", () => {
    const windows = windowsFixture();
    expect(windows).toHaveLength(5);
    expect(windows[0].vocalPresence).toBeGreaterThan(0.9);
    expect(windows[0].vocalActive).toBe(true);
    expect(windows[0].lyrics).toContain("第一句");
    expect(windows[1].lyrics).toBe("");
    const tail = windows[4];
    expect(tail.vocalPresence).toBeLessThan(0.1);
    expect(tail.vocalActive).toBe(false);
    expect(tail.musicDb).toBeGreaterThan(windows[0].musicDb);
  });

  it("formats a compact table for the prompt", () => {
    const text = formatWindows(windowsFixture());
    expect(text.split("\n")).toHaveLength(5);
    expect(text).toContain("0.0-4.0s 人声在场");
    expect(text).toContain("歌词「第一句」");
    expect(text).toContain("无歌词");
  });
});

describe("buildStructureMessages", () => {
  it("includes duration, tempo, label rules and the data table", () => {
    const messages = buildStructureMessages({
      duration: 207.2,
      bpm: 107.7,
      barSeconds: 2.23,
      windows: windowsFixture(),
    });
    expect(messages).toHaveLength(2);
    const user = messages[1].content;
    expect(user).toContain("207.2");
    expect(user).toContain("108 BPM");
    expect(user).toContain("前奏");
    expect(user).toContain('"sections"');
    expect(user).toContain("歌词「第一句」");
  });
});

describe("parseStructure", () => {
  const windows = windowsFixture();
  const opts = { duration: 60, barSeconds: 2, windows };

  it("normalises coverage, gaps and numbering", () => {
    const text = JSON.stringify({
      sections: [
        { start: 5, end: 10, label: "前奏" },
        { start: 10, end: 25, label: "主歌" },
        { start: 25, end: 40, label: "chorus" },
        { start: 45, end: 55, label: "chorus" },
      ],
      loops: [{ name: "A", occurrences: [{ start: 25, end: 40 }, { start: 45, end: 55 }] }],
    });
    const result = parseStructure(text, opts);
    expect(result.sections[0].start).toBe(0);
    expect(result.sections[0].label).toBe("intro");
    expect(result.sections[1].start).toBe(10);
    expect(result.sections[2].label).toBe("chorus");
    expect(result.sections[2].number).toBe(1);
    expect(result.sections[3].number).toBe(2);
    expect(result.sections[result.sections.length - 1].end).toBe(60);
    // 25~40 与 45~55 之间的空档被前一段补齐
    expect(result.sections[2].end).toBe(45);
    expect(result.loops).toHaveLength(1);
    expect(result.loops[0].occurrences).toHaveLength(2);
    expect(result.loops[0].bars).toBe(8);
  });

  it("derives a chorus loop when the model omits loops", () => {
    const text = JSON.stringify({
      sections: [
        { start: 0, end: 10, label: "intro" },
        { start: 10, end: 30, label: "verse" },
        { start: 30, end: 45, label: "chorus" },
        { start: 45, end: 60, label: "chorus" },
      ],
    });
    const result = parseStructure(text, opts);
    expect(result.loops).toHaveLength(1);
    expect(result.loops[0].name).toBe("Loop A");
    expect(result.loops[0].occurrences).toHaveLength(2);
    expect(result.loops[0].kind).toBe("section");
  });

  it("accepts fenced JSON and rejects garbage", () => {
    const fenced = "```json\n" + JSON.stringify({
      sections: [{ start: 0, end: 60, label: "verse" }],
    }) + "\n```";
    expect(parseStructure(fenced, opts).sections).toHaveLength(1);
    expect(() => parseStructure("我觉得这首歌很好听", opts)).toThrow();
    expect(() => parseStructure('{"sections":[]}', opts)).toThrow();
  });
});
