import { describe, expect, it } from "vitest";
import { MODEL_OPERATIONS, modelsForOperation, operationPackage, orderedModelPackages, resolvePageModel } from "./modelDefaults";

const asr = modelsForOperation("asr");
const qwen = "qwen3_asr_1_7b_q8_0";
const qwenF16 = "qwen3_asr_1_7b_f16";
const citrinet = "citrinet_asr_q8_0";
const blank = { familyId: "", packageId: "", modelDefault: "" };

describe("operation model defaults", () => {
  it("filters Qwen Base, CustomVoice and VoiceDesign packages by operation", () => {
    for (const [operation, pattern] of [["clone", "_base_"], ["tts", "_customvoice_"], ["design", "_voicedesign_"]] as const) {
      const qwen = modelsForOperation(operation).find(family => family.family === "qwen3_tts")!;
      expect(qwen.packages.length).toBeGreaterThan(0);
      expect(qwen.packages.every(pkg => pkg.id.includes(pattern))).toBe(true);
    }
    expect(operationPackage(modelsForOperation("clone"), "qwen3_tts_1_7b_customvoice_q8_0")).toBeUndefined();
    expect(operationPackage(asr, "kokoro_82m_q8_0")).toBeUndefined();
  });

  it("provides model choices for every configured operation", () => {
    for (const operation of MODEL_OPERATIONS) expect(modelsForOperation(operation.id).length, operation.id).toBeGreaterThan(0);
  });

  it("applies a newly changed default and keeps its exact quantization", () => {
    const selection = { familyId: "citrinet_asr", packageId: citrinet, modelDefault: "" };
    const result = resolvePageModel(asr, new Set([citrinet]), selection, qwenF16);
    expect(result).toMatchObject({ family: { family: "qwen3_asr" }, pkg: { id: qwenF16 }, changed: true });
  });

  it("retains manual or history selection after the current default has been applied", () => {
    const selection = { familyId: "citrinet_asr", packageId: citrinet, modelDefault: qwen };
    expect(resolvePageModel(asr, new Set([qwen]), selection, qwen)).toMatchObject({ pkg: { id: citrinet }, changed: false });
  });

  it("updates a manual selection when the configured default changes again", () => {
    const selection = { familyId: "citrinet_asr", packageId: citrinet, modelDefault: qwen };
    expect(resolvePageModel(asr, new Set([citrinet]), selection, qwenF16)).toMatchObject({ pkg: { id: qwenF16 }, changed: true });
  });

  it("automatically chooses an installed package for a fresh page", () => {
    expect(resolvePageModel(asr, new Set([qwenF16]), blank, "").pkg?.id).toBe(qwenF16);
  });

  it("clearing a default restores automatic installed-model selection", () => {
    const selection = { familyId: "citrinet_asr", packageId: citrinet, modelDefault: citrinet };
    expect(resolvePageModel(asr, new Set([qwenF16]), selection, "")).toMatchObject({ pkg: { id: qwenF16 }, changed: true });
  });

  it("preserves old drafts without a modelDefault field after hydration supplies its empty default", () => {
    const selection = { ...blank, familyId: "qwen3_asr", packageId: qwenF16 };
    expect(resolvePageModel(asr, new Set([citrinet]), selection, "")).toMatchObject({ pkg: { id: qwenF16 }, changed: false });
  });

  it("does not create duplicate candidates and rejects stale recent package IDs", () => {
    const packages = orderedModelPackages(asr, qwenF16);
    expect(packages[0].pkg.id).toBe(qwenF16);
    expect(new Set(packages.map(hit => hit.pkg.id)).size).toBe(asr.flatMap(family => family.packages).length);
    expect(orderedModelPackages(asr, "missing")).toEqual(orderedModelPackages(asr));
    expect(resolvePageModel([], new Set(), blank, "")).toEqual({ family: undefined, pkg: undefined, changed: false });
  });

  it("prioritizes Stable Audio 3 Small SFX for sfx operation and excludes music-only small packages", () => {
    const sfx = modelsForOperation("sfx");
    expect(sfx[0].family).toBe("stable_audio");
    expect(sfx[0].recommended_package).toBe("stable_audio_3_small_sfx_q8_0");
    expect(sfx[0].packages.some(pkg => pkg.id.includes("_small_music_"))).toBe(false);
    expect(sfx[0].packages.some(pkg => pkg.id === "stable_audio_3_small_sfx_q8_0")).toBe(true);
    expect(sfx.some(family => family.family === "controlfoley")).toBe(true);
  });

  it("never offers component packages such as a VAE as a selectable model", () => {
    const yue2 = modelsForOperation("music").find(family => family.family === "yue2")!;
    expect(yue2.packages.map(pkg => pkg.id)).toEqual(["yue2_main_q8_0", "yue2_main_bf16", "yue2_main_q4_0"]);
    for (const { id } of MODEL_OPERATIONS) {
      for (const family of modelsForOperation(id)) expect(family.packages.filter(pkg => /_vae_/.test(pkg.id))).toEqual([]);
    }
    // 旧草稿里存着 VAE 时退回真正的主模型
    const selection = { ...blank, familyId: "yue2", packageId: "yue2_vae_f16" };
    expect(resolvePageModel(modelsForOperation("music"), new Set(["yue2_main_q8_0", "yue2_vae_f16"]), selection, "").pkg?.id).toBe("yue2_main_q8_0");
  });
});
