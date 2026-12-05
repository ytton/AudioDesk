import { describe, expect, it } from "vitest";
import { estimateParamsFromSize, modelRatings, parseParamsB } from "./modelRating";

describe("parseParamsB", () => {
  it("解析 B/M 两种单位", () => {
    expect(parseParamsB("Audio8-ASR-0.1B Q8_0 GGUF")).toBeCloseTo(0.1);
    expect(parseParamsB("Qwen3 7B")).toBe(7);
    expect(parseParamsB("Kokoro 82M v1.0")).toBeCloseTo(0.082);
    expect(parseParamsB("No Size Here")).toBeNull();
  });

  it("支持 ID 里的下划线小数写法", () => {
    expect(parseParamsB("qwen3_asr_1_7b_q8_0")).toBeCloseTo(1.7);
    expect(parseParamsB("model_0_5b_f16")).toBeCloseTo(0.5);
  });
});

describe("estimateParamsFromSize", () => {
  it("按量化档位的字节密度反推参数量", () => {
    // 1.1 GB 的 q8 包 ≈ 1B 参数
    expect(estimateParamsFromSize(1.1e9, "q8_0")!).toBeCloseTo(1, 0);
    // 同体积 q4 包参数更多
    expect(estimateParamsFromSize(1.1e9, "q4_k")!).toBeGreaterThan(estimateParamsFromSize(1.1e9, "q8_0")!);
    expect(estimateParamsFromSize(0, "q8_0")).toBeNull();
  });
});

describe("modelRatings", () => {
  it("参数越大质量越高、速度越低", () => {
    const small = modelRatings({ id: "model_0.5b_q8_0", precision: "q8_0" });
    const large = modelRatings({ id: "model_7b_q8_0", precision: "q8_0" });
    expect(large.quality).toBeGreaterThan(small.quality);
    expect(large.speed).toBeLessThan(small.speed);
  });

  it("同参数下量化越激进质量越低、速度越快", () => {
    const f32 = modelRatings({ id: "model_1b_f32", precision: "f32" });
    const q4 = modelRatings({ id: "model_1b_q4_k", precision: "q4_k" });
    expect(f32.quality).toBeGreaterThan(q4.quality);
    expect(f32.speed).toBeLessThan(q4.speed);
  });

  it("命名习惯词调节评级", () => {
    const base = modelRatings({ id: "model_1b_q8_0", precision: "q8_0" });
    const turbo = modelRatings({ id: "model_1b_turbo_q8_0", precision: "q8_0" });
    const large = modelRatings({ id: "model_1b_large_q8_0", precision: "q8_0" });
    expect(turbo.speed).toBeGreaterThanOrEqual(base.speed);
    expect(large.quality).toBeGreaterThanOrEqual(base.quality);
    expect(large.speed).toBeLessThanOrEqual(base.speed);
  });

  it("名称无参数量时可用体积反推", () => {
    const tiny = modelRatings({ id: "mystery_model", precision: "q8_0", sizeBytes: 1.2e8 }); // ~0.1B
    const big = modelRatings({ id: "mystery_model", precision: "q8_0", sizeBytes: 5e9 }); // ~4.5B
    expect(big.quality).toBeGreaterThan(tiny.quality);
    expect(big.speed).toBeLessThan(tiny.speed);
  });

  it("评级始终在 1-5 范围内", () => {
    for (const id of ["a_0.05b_q2", "b_70b_f32", "c_q8_0", "d_3b_q4", "e_large_max_turbo"]) {
      const r = modelRatings({ id, precision: id.split("_").at(-1) });
      expect(r.speed).toBeGreaterThanOrEqual(1);
      expect(r.speed).toBeLessThanOrEqual(5);
      expect(r.quality).toBeGreaterThanOrEqual(1);
      expect(r.quality).toBeLessThanOrEqual(5);
    }
  });
});
