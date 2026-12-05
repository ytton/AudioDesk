import { describe, expect, it } from "vitest";
import { sampleWaveform } from "./audioWaveform";

describe("sampleWaveform", () => {
  it("returns a stable normalized bar count", () => {
    const samples = Float32Array.from({ length: 800 }, (_, index) => index < 400 ? 0.25 : 1);
    const bars = sampleWaveform(samples, 8);
    expect(bars).toHaveLength(8);
    expect(bars.slice(0, 4)).toEqual([0.25, 0.25, 0.25, 0.25]);
    expect(bars.slice(4)).toEqual([1, 1, 1, 1]);
  });

  it("handles empty audio", () => {
    expect(sampleWaveform(new Float32Array(), 80)).toEqual([]);
  });
});
