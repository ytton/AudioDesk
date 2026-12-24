import { describe, expect, it } from "vitest";
import { categoryLabel, families, packageById, supportsAudioTool, supportsMusic, supportsSfx, supportsSpeech, taskLabel } from "./catalog";
import MODEL_SIZES from "@/data/model-sizes.json";
import { parsePrompt, renderPrompt } from "./voicesParse";

describe("catalog", () => {
  it("includes kokoro q8 package", () => {
    const hit = packageById("kokoro_82m_q8_0");
    expect(hit).toBeTruthy();
    expect(hit?.family.family).toBe("kokoro_tts");
    expect(supportsSpeech(hit!.family, "tts")).toBe(true);
  });

  it("ACE Music v1 Flash 可用于音乐创作，且不暴露只出半成品的参数", () => {
    const hit = packageById("ace_music_v1_flash_q8_0")!;
    expect(supportsMusic(hit.family)).toBe(true);
    expect(hit.family.recommended_package).toBe(hit.pkg.id);
    const names = hit.family.options.request.map((param) => param.name);
    expect(names).toEqual(expect.arrayContaining(["lyrics", "duration_sec", "seed"]));
    expect(names).not.toContain("stop_after");
    for (const pkg of hit.family.packages) expect(MODEL_SIZES.packages).toHaveProperty(pkg.id);
  });

  it("maps every catalog category and task to a Chinese label", () => {
    for (const f of families) {
      if (f.category) expect(categoryLabel(f.category)).not.toBe(f.category);
      for (const t of f.tasks) expect(taskLabel(t)).not.toBe(t);
    }
  });

  it("does not treat every s2s family as voice conversion", () => {
    const fake = {
      ...packageById("kokoro_82m_q8_0")!.family,
      tasks: ["s2s"],
    };
    expect(supportsAudioTool(fake, "vc")).toBe(false);
  });

  it("does not mistake ASR instructions for a voice design capability", () => {
    expect(supportsSpeech(families.find(f => f.family === "audio_flamingo")!, "design")).toBe(false);
    expect(supportsSpeech(families.find(f => f.family === "moss_voicegen")!, "design")).toBe(true);
  });

  it("does not expose sound-effect-only models in music creation", () => {
    expect(supportsMusic(families.find(f => f.family === "liveavatar")!)).toBe(false);
  });

  it("identifies SFX models while excluding avatar video models", () => {
    expect(supportsSfx(families.find(f => f.family === "stable_audio")!)).toBe(true);
    expect(supportsSfx(families.find(f => f.family === "controlfoley")!)).toBe(true);
    expect(supportsSfx(families.find(f => f.family === "midashenglm_gen")!)).toBe(true);
    expect(supportsSfx(families.find(f => f.family === "liveavatar")!)).toBe(false);
  });
});

describe("prompt_text", () => {
  it("roundtrips id|text lines", () => {
    const raw = "demo_01_man|hello\ndemo_02_woman|你好\n";
    const map = parsePrompt(raw);
    expect(map.get("demo_01_man")).toBe("hello");
    expect(parsePrompt(renderPrompt(map)).get("demo_02_woman")).toBe("你好");
  });
});
