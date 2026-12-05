import { describe, expect, it } from "vitest";
import { emotionParams, hasEmotionControl } from "@/components/EmotionControl";
import { families } from "./catalog";

const spec = (name: string, type = "string") => ({ name, type } as never);

describe("emotion control capability detection", () => {
  it("picks out every emotion-related option", () => {
    const names = emotionParams([
      spec("emotion_text"), spec("emotion_alpha"), spec("use_emotion_text"),
      spec("style"), spec("instruct"), spec("seed"), spec("speed"),
    ]).map((p) => p.name);
    expect(names).toEqual(["emotion_text", "emotion_alpha", "use_emotion_text", "style", "instruct"]);
  });

  it("treats a lone alpha slider as no real control", () => {
    // emotion_alpha 只是强度系数，没有 emotion_text/vector 时单独出现没有意义
    expect(hasEmotionControl([spec("emotion_alpha")])).toBe(false);
    expect(hasEmotionControl([spec("emotion_alpha"), spec("emotion_text")])).toBe(true);
  });

  it("ignores boolean-only options", () => {
    expect(hasEmotionControl([spec("use_emotion_text", "bool")])).toBe(false);
  });

  it("detects the capability from the shipped catalog", () => {
    const withControl = families.filter((f) => hasEmotionControl(f.options?.request ?? []));
    // 目录里确实存在支持语气控制的模型，否则第一步等于没做
    expect(withControl.length).toBeGreaterThan(5);
    expect(withControl.map((f) => f.family)).toContain("index_tts2");
  });
});
