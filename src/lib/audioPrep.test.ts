import { describe, expect, it } from "vitest";
import { expectedSampleRate, hasAudioExt } from "./audioPrep";
import { AppError } from "./native";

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
