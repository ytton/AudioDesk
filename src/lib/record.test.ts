import { describe, expect, it } from "vitest";
import { encodePcm16Wav, resampleLinear } from "./record";

describe("resampleLinear", () => {
  it("相同采样率直接返回", () => {
    const s = new Float32Array([1, 2, 3]);
    expect(resampleLinear(s, 16000, 16000)).toBe(s);
  });

  it("降采样按倍率抽取采样点", () => {
    // 12 点正弦周期 48k→16k：取下标 0,3,6,9 → 0, 1, 0, -1
    const s = new Float32Array([0, 0.5, 0.87, 1, 0.87, 0.5, 0, -0.5, -0.87, -1, -0.87, -0.5]);
    const out = resampleLinear(s, 48000, 16000);
    expect(out.length).toBe(4);
    expect(out[0]).toBeCloseTo(0);
    expect(out[1]).toBeCloseTo(1);
    expect(out[2]).toBeCloseTo(0);
    expect(out[3]).toBeCloseTo(-1);
  });

  it("升采样线性插值补点", () => {
    const s = new Float32Array([0, 1]);
    const out = resampleLinear(s, 16000, 32000);
    expect(out.length).toBe(4);
    expect(out[0]).toBeCloseTo(0);
    expect(out[1]).toBeCloseTo(0.5);
    expect(out[2]).toBeCloseTo(1);
    expect(out[3]).toBeCloseTo(1);
  });
});

describe("encodePcm16Wav", () => {
  it("写出 44 字节头的单声道 PCM", () => {
    const bytes = encodePcm16Wav(new Float32Array([0, 1, -1]), 16000);
    expect(bytes.length).toBe(44 + 6);
    const view = new DataView(bytes.buffer);
    expect(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])).toBe("RIFF");
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(22, true)).toBe(1);
  });
});
