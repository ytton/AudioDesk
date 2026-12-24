import { afterEach, describe, expect, it, vi } from "vitest";
import { expectedSampleRate, hasAudioExt, needsWavConversion, withSampleRateRetry } from "./audioPrep";
import { AppError, native } from "./native";

describe("hasAudioExt", () => {
  it("识别常见音频扩展名", () => {
    expect(hasAudioExt("C:\\a\\song.mp3")).toBe(true);
    expect(hasAudioExt("C:\\a\\voice.WAV")).toBe(true);
    expect(hasAudioExt("C:\\a\\clip.m4a")).toBe(true);
    expect(hasAudioExt("C:\\a\\video.mp4")).toBe(true);
  });

  it("拒绝非音频与无扩展名", () => {
    expect(hasAudioExt("C:\\a\\doc.txt")).toBe(false);
    expect(hasAudioExt("C:\\a\\noext")).toBe(false);
  });

  it("支持自定义扩展名单", () => {
    expect(hasAudioExt("C:\\a\\x.flac", ["wav"])).toBe(false);
    expect(hasAudioExt("C:\\a\\x.flac", ["wav", "flac"])).toBe(true);
  });
});

describe("expectedSampleRate", () => {
  it("从引擎报错里取出模型要求的采样率", () => {
    expect(expectedSampleRate(new Error("RoFormer prepare() sample rate mismatch: expected 44100, got 48000"))).toBe(44100);
  });

  it("能从故障载荷里找", () => {
    const err = new AppError({ category: "operational", code: "engine", message: "任务失败", operation: "separate" });
    (err as unknown as { payload: unknown }).payload = { error: "sample rate mismatch: expected 16000, got 48000" };
    expect(expectedSampleRate(err)).toBe(16000);
  });

  it("无关报错返回 null", () => {
    expect(expectedSampleRate(new Error("model not found"))).toBeNull();
    expect(expectedSampleRate("")).toBeNull();
    expect(expectedSampleRate(new Error("sample rate mismatch: expected 100, got 48000"))).toBeNull();
  });
});

describe("withSampleRateRetry", () => {
  const NOT_WAV = "input is FLAC, not WAV; convert it first, e.g. `ffmpeg -i input -ac 1 -ar 44100 -c:a pcm_s16le output.wav`";

  function stubDecoder(nativeRate: number) {
    vi.stubGlobal("AudioContext", class {
      state = "running";
      rate: number;
      constructor(options?: { sampleRate?: number }) { this.rate = options?.sampleRate ?? nativeRate; }
      async decodeAudioData() {
        const data = [new Float32Array([0.5, 0.5]), new Float32Array([-0.5, -0.5])];
        return { length: 2, numberOfChannels: 2, sampleRate: this.rate, getChannelData: (c: number) => data[c] };
      }
      async close() { this.state = "closed"; }
    });
    vi.spyOn(native, "readMediaBase64").mockResolvedValue(btoa("flac"));
    return vi.spyOn(native, "writeBytes").mockResolvedValue(undefined as never);
  }

  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("识别引擎的非 WAV 报错与建议采样率", () => {
    expect(needsWavConversion(new Error(NOT_WAV))).toEqual({ rate: 44100 });
    expect(needsWavConversion(new Error("input is MP3, not WAV"))).toEqual({ rate: null });
    expect(needsWavConversion(new Error("model not found"))).toBeNull();
  });

  it("FLAC 被拒后转成双声道 WAV 重试", async () => {
    const write = stubDecoder(48000);
    const run = vi.fn(async (path: string) => { if (path.endsWith(".flac")) throw new Error(NOT_WAV); return path; });
    await expect(withSampleRateRetry("C:\\a.flac", "C:\\p", "C:\\a.flac", run)).resolves.toBe("C:\\p\\source_44100.wav");
    const wav = Uint8Array.from(atob(write.mock.calls[0][1] as string), (c) => c.charCodeAt(0));
    const view = new DataView(wav.buffer);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint32(24, true)).toBe(44100);
    expect([view.getInt16(44, true) > 0, view.getInt16(46, true) < 0]).toEqual([true, true]);
  });

  it("先格式后采样率两个问题都能依次解决", async () => {
    stubDecoder(48000);
    const run = vi.fn(async (path: string) => {
      if (path.endsWith(".mp3")) throw new Error("input is MP3, not WAV");
      if (path.includes("48000")) throw new Error("sample rate mismatch: expected 44100, got 48000");
      return path;
    });
    await expect(withSampleRateRetry("C:\\a.mp3", "C:\\p", "C:\\a.mp3", run)).resolves.toContain("44100");
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("无关报错与反复同一报错都不会死循环", async () => {
    stubDecoder(48000);
    const other = vi.fn(async () => { throw new Error("model not found"); });
    await expect(withSampleRateRetry("C:\\a.wav", "C:\\p", "C:\\a.wav", other)).rejects.toThrow("model not found");
    expect(other).toHaveBeenCalledTimes(1);
    const stuck = vi.fn(async () => { throw new Error("sample rate mismatch: expected 44100, got 1"); });
    await expect(withSampleRateRetry("C:\\a.wav", "C:\\p", "C:\\a.wav", stuck)).rejects.toThrow("mismatch");
    expect(stuck).toHaveBeenCalledTimes(2);
  });
});
