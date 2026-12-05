import { describe, expect, it } from "vitest";
import { splitSpeechText } from "./segments";

describe("splitSpeechText", () => {
  it("keeps short text as one segment", () => {
    expect(splitSpeechText("你好。")).toEqual(["你好。"]);
  });

  it("splits long sentences and preserves successful order", () => {
    const text = `${"甲。".repeat(80)}${"乙。".repeat(80)}`;
    const parts = splitSpeechText(text, 40);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    expect(parts.every((p) => p.length <= 40)).toBe(true);
  });
});
