import { describe, expect, it, vi } from "vitest";
import * as llm from "./llm";
import {
  buildSpeechTranslateMessages,
  cleanTranslatedScript,
  resolveTranslateTarget,
  translateSpeechScript,
} from "./speechTranslate";
import type { Settings } from "./types";

describe("speechTranslate", () => {
  it("resolves language aliases cleanly", () => {
    expect(resolveTranslateTarget("ja").label).toBe("日语");
    expect(resolveTranslateTarget("en-us").code).toBe("en");
    expect(resolveTranslateTarget("韩语").code).toBe("ko");
    expect(resolveTranslateTarget("粤语").code).toBe("yue");
  });

  it("cleans fenced code blocks, prefixes, and wrapping quotes from model output", () => {
    expect(cleanTranslatedScript("```text\nうん〜、おやすみ〜\n```")).toBe("うん〜、おやすみ〜");
    expect(cleanTranslatedScript("译文：「うん〜、おやすみ〜」")).toBe("うん〜、おやすみ〜");
    expect(cleanTranslatedScript('"Good night~"')).toBe("Good night~");
    expect(cleanTranslatedScript("第一句。\n第二句！")).toBe("第一句。\n第二句！");
  });

  it("includes character tone and voice description context in prompt", () => {
    const msgs = buildSpeechTranslateMessages({
      text: "嗯~，晚安~",
      targetLanguage: "ja",
      tone: "低语",
    });
    expect(msgs[0].content).toContain("日语");
    expect(msgs[0].content).toContain("{{...}}");
    expect(msgs[1].content).toContain("低语");
    expect(msgs[1].content).toContain("嗯~，晚安~");
  });

  it("rejects when AI is not configured and translates cleanly when configured", async () => {
    const unconfigured = {
      ai: { baseUrl: "", apiKey: "", model: "", maxOutputTokens: 4096, reasoningLevel: "none", reasoningParam: "effort" },
    } as Settings;
    await expect(
      translateSpeechScript({ text: "晚安", targetLanguage: "ja", settings: unconfigured }),
    ).rejects.toThrow("设置 → AI");

    const spy = vi.spyOn(llm, "chatComplete").mockResolvedValueOnce("「うん〜、おやすみ〜」");
    try {
      const configured = {
        ai: { baseUrl: "https://api.example.com/v1", apiKey: "sk-test", model: "gpt-4o-mini", maxOutputTokens: 4096, reasoningLevel: "none", reasoningParam: "effort" },
      } as Settings;
      const res = await translateSpeechScript({
        text: "嗯~，晚安~",
        targetLanguage: "ja",
        tone: "低语",
        settings: configured,
      });
      expect(res.text).toBe("うん〜、おやすみ〜");
      expect(res.target.code).toBe("ja");
      expect(res.model).toBe("gpt-4o-mini");
    } finally {
      spy.mockRestore();
    }
  });
});
