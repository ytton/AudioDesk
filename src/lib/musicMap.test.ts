import { describe, expect, it } from "vitest";
import { analyzeMusic, buildLoopMarkers, buildSectionSrt, type MusicMapResult } from "./musicMap";

const SR = 22050;
const BPM = 120;
const BEAT = 60 / BPM;
const BAR = BEAT * 4;

type Kind = "intro" | "verse" | "chorus" | "bridge" | "outro";

const PLAN: { kind: Kind; bars: number; energy: number }[] = [
  { kind: "intro", bars: 4, energy: 0.32 },
  { kind: "verse", bars: 8, energy: 0.55 },
  { kind: "chorus", bars: 8, energy: 0.92 },
  { kind: "verse", bars: 8, energy: 0.55 },
  { kind: "chorus", bars: 8, energy: 0.92 },
  { kind: "bridge", bars: 4, energy: 0.5 },
  { kind: "chorus", bars: 8, energy: 0.92 },
  { kind: "outro", bars: 4, energy: 0.32 },
];

const CHORDS: Record<Kind, number[][]> = {
  intro: [[220, 261.63, 329.63], [174.61, 220, 261.63]],
  verse: [[220, 261.63, 329.63], [196, 246.94, 293.66], [174.61, 220, 261.63], [196, 246.94, 293.66]],
  chorus: [[261.63, 329.63, 392], [196, 246.94, 329.63], [220, 261.63, 329.63], [174.61, 220, 293.66]],
  bridge: [[174.61, 220, 261.63], [146.83, 185, 220]],
  outro: [[220, 261.63, 329.63], [174.61, 220, 261.63]],
};

const MELODY: Record<Kind, number[]> = {
  intro: [440, 523.25],
  verse: [523.25, 587.33, 659.25],
  chorus: [659.25, 783.99, 880],
  bridge: [392, 466.16, 523.25],
  outro: [440, 349.23],
};

/** 固定随机数，保证每次跑出来的鼓点噪声一致 */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function renderSong(): Float32Array {
  const random = seeded(7);
  const totalBars = PLAN.reduce((sum, part) => sum + part.bars, 0);
  const out = new Float32Array(Math.ceil(totalBars * BAR * SR) + SR);
  let barIndex = 0;
  for (const part of PLAN) {
    for (let b = 0; b < part.bars; b++) {
      const chord = CHORDS[part.kind][b % CHORDS[part.kind].length];
      const startSample = Math.floor((barIndex + b) * BAR * SR);
      const barSamples = Math.floor(BAR * SR);
      for (let i = 0; i < barSamples && startSample + i < out.length; i++) {
        const t = i / SR;
        let v = 0;
        for (const f of chord) {
          v += Math.sin(2 * Math.PI * f * t) * 0.16;
          v += Math.sin(2 * Math.PI * f * 2 * t) * 0.055;
        }
        const note = MELODY[part.kind][Math.floor(t / (BAR / 2)) % MELODY[part.kind].length];
        v += Math.sin(2 * Math.PI * note * t + Math.sin(2 * Math.PI * 5 * t) * 0.4) * 0.12;
        const beatPos = (t % BEAT) / BEAT;
        const beatIndex = Math.floor(t / BEAT) % 4;
        if (beatIndex === 0 || beatIndex === 2) {
          v += Math.sin(2 * Math.PI * 55 * t) * Math.exp(-beatPos * 22) * 0.5;
        } else {
          v += (random() * 2 - 1) * Math.exp(-beatPos * 26) * 0.16;
        }
        const hat = (t % (BEAT / 2)) / (BEAT / 2);
        v += (random() * 2 - 1) * Math.exp(-hat * 45) * 0.045;
        out[startSample + i] += v * part.energy;
      }
    }
    barIndex += part.bars;
  }
  let peak = 0;
  for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  for (let i = 0; i < out.length; i++) out[i] = (out[i] / (peak || 1)) * 0.9;
  return out;
}

function boundaries(map: MusicMapResult): number[] {
  return map.sections.map((s) => Math.round(s.start * 10) / 10);
}

describe("analyzeMusic", () => {
  const map = analyzeMusic(renderSong(), SR);

  it("estimates tempo and bar length", () => {
    expect(map.bpm).not.toBeNull();
    expect(map.bpm!).toBeGreaterThan(115);
    expect(map.bpm!).toBeLessThan(125);
    expect(map.barSeconds!).toBeCloseTo(2, 0);
  });

  it("finds the section boundaries of the arrangement", () => {
    const expected = [0, 8, 24, 40, 56, 72, 80, 96];
    const found = boundaries(map);
    for (const target of expected) {
      const hit = found.some((value) => Math.abs(value - target) <= 2);
      expect(hit, `缺少 ${target}s 附近的边界，实际 ${found.join(", ")}`).toBe(true);
    }
  });

  it("labels intro / verse / chorus / bridge / outro", () => {
    const labels = map.sections.map((s) => s.label);
    expect(labels[0]).toBe("intro");
    expect(labels).toContain("verse");
    expect(labels.filter((l) => l === "chorus").length).toBeGreaterThanOrEqual(2);
    expect(labels).toContain("bridge");
    expect(labels[labels.length - 1]).toBe("outro");
  });

  it("finds repeated material as loop groups", () => {
    const sections = map.loops.filter((loop) => loop.kind === "section");
    expect(sections.length).toBeGreaterThanOrEqual(1);
    const chorus = sections.find((loop) => loop.occurrences.length >= 3);
    expect(chorus).toBeTruthy();
    expect(chorus!.occurrences[0].start).toBeGreaterThan(20);
    expect(chorus!.occurrences[0].start).toBeLessThan(26);
  });
});

describe("timeline output", () => {
  const map = analyzeMusic(renderSong(), SR);
  const clip = {
    clipStartFrame: 240,
    clipEndFrame: 240 + 104 * 24,
    sourceIn: 0,
    fps: 24,
    timelineStartFrame: 0,
  };

  it("maps sections to timeline-relative SRT", () => {
    const { srt, captions, firstFrame } = buildSectionSrt(map, clip);
    expect(captions.length).toBeGreaterThanOrEqual(6);
    expect(firstFrame).toBe(240);
    // 片段从 10s 处开始，第一段结束在 8s → 相对时间线 10s 起
    expect(srt).toMatch(/^1\n00:00:10,000 --> /);
    const verse = captions.find((c) => c.text.startsWith("副歌"));
    expect(verse).toBeTruthy();
    expect(verse!.start).toBeGreaterThan(30);
    expect(verse!.end).toBeGreaterThan(verse!.start);
    expect(verse!.text).toMatch(/小节$/);
  });

  it("skips sections outside the trimmed clip", () => {
    const trimmed = { ...clip, sourceIn: 30, clipStartFrame: 0, clipEndFrame: 20 * 24 };
    const { captions } = buildSectionSrt(map, trimmed);
    expect(captions.length).toBeGreaterThan(0);
    for (const caption of captions) {
      expect(caption.start).toBeGreaterThanOrEqual(0);
      expect(caption.end).toBeLessThanOrEqual(20.001);
    }
  });

  it("builds loop markers in absolute timeline frames", () => {
    const markers = buildLoopMarkers(map, clip);
    expect(markers.length).toBeGreaterThanOrEqual(3);
    const first = markers[0];
    expect(first.frame).toBeGreaterThanOrEqual(240);
    expect(first.duration).toBeGreaterThan(0);
    expect(first.name).toMatch(/^Loop [A-Z]/);
    expect(markers.every((m) => m.frame >= 240 && m.frame <= clip.clipEndFrame)).toBe(true);
  });
});
