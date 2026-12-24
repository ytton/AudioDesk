import { describe, expect, it } from "vitest";
import { optionsWidth } from "./select";

describe("optionsWidth", () => {
  it("fits long names and their badge, not just the narrow trigger", () => {
    const short = optionsWidth([{ label: "AuK" }]);
    const long = optionsWidth([{ label: "AuK" }, { label: "sanoTTS heart-nano 294k FP32 GGUF", badge: { label: "未安装" } }]);
    expect(short).toBe(240);
    expect(long).toBeGreaterThan(330);
  });
  it("never grows past the cap", () => {
    expect(optionsWidth([{ label: "名".repeat(80) }])).toBe(440);
  });
});
