/**
 * 模型速度 / 质量参考评级（1-5）。
 * 依据参数规模（名称解析，缺失时按体积与量化反推）、量化等级与命名习惯（turbo/large 等）推导，
 * 是帮助用户快速比较的相对参考，非实测数据。
 */

export interface ModelRatings {
  speed: number;
  quality: number;
}

/** 从名称里解析参数规模，统一换算为 B（十亿参数），如 "0.1B"、"7B"、"82M"、ID 里的 "1_7b" */
export function parseParamsB(name: string): number | null {
  const m = name.match(/(\d+(?:[._]\d+)?)\s*([BM])(?![A-Za-z])/i);
  if (!m) return null;
  const v = parseFloat(m[1].replace("_", "."));
  if (!Number.isFinite(v)) return null;
  return m[2].toUpperCase() === "B" ? v : v / 1000;
}

/** 名称里的型号习惯词对速度/质量的调节 */
function nameHints(name: string): { speed: number; quality: number } {
  const n = name.toLowerCase();
  let speed = 0;
  let quality = 0;
  if (/turbo|flash|fast/.test(n)) {
    speed += 0.7;
    quality -= 0.2;
  }
  if (/nano|mini\b/.test(n)) {
    speed += 0.4;
    quality -= 0.3;
  }
  if (/small/.test(n)) {
    speed += 0.25;
    quality -= 0.15;
  }
  if (/large|pro\b|max/.test(n)) {
    quality += 0.3;
    speed -= 0.3;
  }
  return { speed, quality };
}

/** 量化对质量的折损系数：越激进的量化折损越大 */
function quantQualityPenalty(precision: string): number {
  const p = precision.toLowerCase();
  if (p.includes("f32") || p.includes("float32")) return 0;
  if (p.includes("f16") || p.includes("bf16") || p.includes("fp16")) return 0;
  if (p.startsWith("q8")) return 0.3;
  if (p.startsWith("q6")) return 0.5;
  if (p.startsWith("q5")) return 0.7;
  if (p.startsWith("q4")) return 1;
  if (p.startsWith("q3")) return 1.3;
  if (p.startsWith("q2") || p.includes("int4")) return 1.6;
  return 0.3;
}

/** 名称解析不到参数量时，按包体积与量化估算参数规模（B） */
export function estimateParamsFromSize(sizeBytes: number, precision: string): number | null {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return null;
  const p = precision.toLowerCase();
  let bytesPerParam = 1.1; // q8
  if (p.includes("f32")) bytesPerParam = 4.2;
  else if (p.includes("f16") || p.includes("bf16") || p.includes("fp16")) bytesPerParam = 2.1;
  else if (p.startsWith("q6")) bytesPerParam = 0.9;
  else if (p.startsWith("q5")) bytesPerParam = 0.78;
  else if (p.startsWith("q4")) bytesPerParam = 0.65;
  else if (p.startsWith("q3")) bytesPerParam = 0.55;
  else if (p.startsWith("q2")) bytesPerParam = 0.5;
  return sizeBytes / (bytesPerParam * 1e9);
}

function paramsQualityScore(params: number): number {
  if (params >= 8) return 5;
  if (params >= 3) return 4.6;
  if (params >= 1.5) return 4.2;
  if (params >= 0.7) return 3.6;
  if (params >= 0.3) return 3;
  return 2.5;
}

function paramsSpeedScore(params: number): number {
  if (params >= 8) return 1.6;
  if (params >= 3) return 2.2;
  if (params >= 1.5) return 2.8;
  if (params >= 0.7) return 3.4;
  if (params >= 0.3) return 4.2;
  return 4.8;
}

function clampRating(v: number): number {
  return Math.max(1, Math.min(5, Math.round(v)));
}

export function modelRatings(pkg: {
  display_name?: string;
  id: string;
  precision?: string;
  sizeBytes?: number;
}): ModelRatings {
  const name = `${pkg.display_name ?? ""} ${pkg.id}`;
  let params = parseParamsB(name);
  if (params == null) params = estimateParamsFromSize(pkg.sizeBytes ?? 0, pkg.precision ?? "");
  params = params ?? 1;
  const hints = nameHints(name);
  const penalty = quantQualityPenalty(pkg.precision ?? "");
  return {
    quality: clampRating(paramsQualityScore(params) - penalty + hints.quality),
    speed: clampRating(paramsSpeedScore(params) + penalty * 0.4 + hints.speed),
  };
}
