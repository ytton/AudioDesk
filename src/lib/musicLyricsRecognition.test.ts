import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "./types";

const state = vi.hoisted(() => ({
  hasSeparator: true,
  separateError: null as Error | null,
  /** 按送进识别模型的文件决定返回什么 */
  hear: (() => "") as (path: string, seconds: number) => string,
  heard: [] as { path: string; seconds: number }[],
  files: new Map<string, string>(),
  separated: 0,
  loadedFrom: [] as string[],
}));

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => path }));
vi.mock("./engineApi", async original => ({
  ...await original<typeof import("./engineApi")>(),
  packageIsInstalled: async (_root: string, pkg: { id: string }) =>
    pkg.id.startsWith("moss_transcribe") || (state.hasSeparator && pkg.id === "htdemucs_q8_0"),
  ensureLoaded: vi.fn(), unloadAll: vi.fn(async () => {}), ensureEngineReady: async () => ({ healthy: true }),
}));
vi.mock("./mediaAudio", async original => ({
  ...await original<typeof import("./mediaAudio")>(),
  // 160 秒，正中间附近留一段静音，切分点应落在里面
  loadMonoSamples: async (path: string) => {
    state.loadedFrom.push(path);
    const samples = new Float32Array(160 * 100).fill(0.5);
    samples.fill(0, 83 * 100, 85 * 100);
    return { samples, sampleRate: 100 };
  },
}));
vi.mock("./native", async original => ({
  ...await original<typeof import("./native")>(),
  native: {
    getAppInfo: async () => ({ paths: { cacheDir: "C:\\cache" } }), ensureDir: async () => {}, removePath: async () => {},
    writeBytes: async (path: string, data: string) => { state.files.set(path, data); },
    engineJson: async (req: { audioDir?: string }) => {
      state.separated += 1;
      if (state.separateError) throw state.separateError;
      return { json: { named_audio_outputs: [
        { id: "drums", audio: { file: `${req.audioDir}\\engine-0.wav` } },
        { id: "vocals", audio: { file: `${req.audioDir}\\engine-1.wav` } },
      ] } };
    },
    transcribe: async (_model: string, path: string) => {
      const bytes = atob(state.files.get(path)!).length - 44;
      const seconds = bytes / 2 / 100;
      state.heard.push({ path, seconds });
      const text = state.hear(path, seconds);
      return { text, sample_rate: 100, segments: text ? [{ start_sample: 100, end_sample: 400, text }] : [] };
    },
  },
}));

import { ensureLoaded } from "./engineApi";
import { quietestSplitSec, syncMusicLyricsWithinSession } from "./musicLyricsSync";

const settings = { paths: { modelsRoot: "C:\\models" } } as Settings;
const run = () => syncMusicLyricsWithinSession({ audioPath: "C:\\song.wav", rawLyrics: "", durationSec: 160, settings });
const whole = (seconds: number) => seconds > 150;

beforeEach(() => {
  Object.assign(state, { hasSeparator: true, separateError: null, heard: [], separated: 0, loadedFrom: [], hear: () => "唱了一句" });
  state.files.clear();
  vi.mocked(ensureLoaded).mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("歌曲歌词识别", () => {
  it("先分离人声，再把人声轨整首交给识别模型", async () => {
    const result = await run();
    expect(state.loadedFrom).toEqual([expect.stringMatching(/engine-1\.wav$/)]);
    expect(state.heard).toHaveLength(1);
    // 引擎只认 sep，写成 separate 会直接拒绝加载
    expect(vi.mocked(ensureLoaded).mock.calls.map((call) => [call[1].id, call[3]])).toEqual([
      ["htdemucs_q8_0", "sep"],
      [expect.stringMatching(/^moss_transcribe/), "asr"],
    ]);
    expect(result.lines.map((line) => line.text)).toContain("唱了一句");
  });

  it("整首识别为空时在安静处切开重试，时间仍按整首歌计算", async () => {
    state.hear = (path, seconds) => (whole(seconds) ? "" : path.includes("chunk-0.") ? "前半句" : "后半句");
    const result = await run();
    const starts = Object.fromEntries(result.lines.map((line) => [line.text, line.start]));
    expect(starts["前半句"]).toBeCloseTo(1, 0);
    expect(starts["后半句"]).toBeGreaterThan(83);
    expect(starts["后半句"]).toBeLessThan(87);
  });

  it("人声轨听不到歌词时改听原曲", async () => {
    state.hear = () => (state.loadedFrom.at(-1) === "C:\\song.wav" ? "原曲里的词" : "");
    const result = await run();
    expect(result.lines.map((line) => line.text)).toContain("原曲里的词");
  });

  it("没装分离模型或分离失败时直接识别原曲", async () => {
    state.hasSeparator = false;
    await run();
    expect(state.separated).toBe(0);
    expect(state.loadedFrom).toEqual(["C:\\song.wav"]);
    state.hasSeparator = true;
    state.separateError = new Error("显存不足");
    state.loadedFrom = [];
    await run();
    expect(state.loadedFrom).toEqual(["C:\\song.wav"]);
  });

  it("确实没有人声时给出明确提示，且不会无限重试", async () => {
    state.hear = () => "";
    await expect(run()).rejects.toThrow("未能从音频中识别出清晰人声歌词");
    expect(state.heard.length).toBeLessThan(20);
  });

  it("切分点落在最安静的位置", () => {
    const samples = new Float32Array(1000).fill(0.4);
    samples.fill(0, 620, 680);
    expect(quietestSplitSec(samples, 100, 4, 8)).toBeCloseTo(6.5, 0);
  });
});
