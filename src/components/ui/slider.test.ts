import { describe, expect, it } from "vitest";
import { parseSliderInput } from "./slider";

describe("parseSliderInput", () => {
  it("按小数位取整并限制在范围内", () => {
    expect(parseSliderInput("0.856", 0, 2, 2)).toBe(0.86);
    expect(parseSliderInput("9", 0, 2, 2)).toBe(2);
    expect(parseSliderInput("-1", 0, 2, 2)).toBe(0);
  });
  it("接受中文输入法下的小数点", () => {
    expect(parseSliderInput("1。25", 0, 2, 2)).toBe(1.25);
  });
  it("空值与非数字不改动", () => {
    expect(parseSliderInput(null, 0, 2, 2)).toBeNull();
    expect(parseSliderInput("  ", 0, 2, 2)).toBeNull();
    expect(parseSliderInput("abc", 0, 2, 2)).toBeNull();
  });
});
