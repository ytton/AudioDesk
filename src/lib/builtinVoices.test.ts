import { describe, expect, it } from "vitest";
import { builtinVoiceLabel, resolveBuiltinVoice, withBuiltinVoices } from "./builtinVoices";
import { families, familyById, supportsSpeech } from "./catalog";
import { familyFromSpec } from "./engineCatalog";

describe("内置音色", () => {
  it("能配音的模型只要声明了 voice_id 可选值，就都有音色可选", () => {
    const declared = families.filter((family) => supportsSpeech(family, "tts") && family.options.request.some((o) => o.name === "voice_id" && o.values?.length));
    expect(declared.map((f) => f.family)).toEqual(expect.arrayContaining(["qwen3_tts", "supertonic", "neutts", "magpie_tts", "voxtral_tts", "kokoro_tts"]));
    for (const family of declared) {
      expect(family.builtin_voices.length, family.family).toBeGreaterThan(1);
      expect(family.builtin_voices, family.family).toContain(family.default_voice);
    }
  });

  it("Qwen3 CustomVoice 列出 9 个音色，每个都有说明，且都是引擎认识的值", () => {
    const qwen = familyById("qwen3_tts")!;
    const allowed = qwen.options.request.find((o) => o.name === "voice_id")!.values!;
    expect([...qwen.builtin_voices].sort()).toEqual([...allowed].sort());
    expect(qwen.builtin_voices).toHaveLength(9);
    expect(qwen.default_voice).toBe("vivian");
    for (const id of qwen.builtin_voices) expect(builtinVoiceLabel("qwen3_tts", id)).toContain(" · ");
  });

  it("默认音色沿用引擎声明的默认值，已有清单的模型不动", () => {
    expect(familyById("supertonic")!.default_voice).toBe("M1");
    expect(familyById("neutts")!.default_voice).toBe("emily");
    expect(familyById("kokoro_tts")!.default_voice).toBe("af_heart");
    const kokoro = familyById("kokoro_tts")!;
    expect(withBuiltinVoices(kokoro)).toBe(kokoro);
  });

  it("引擎更新带来的新模型同样补齐", () => {
    const family = familyFromSpec({
      family: "fresh_tts", tasks: ["tts"], package_defaults: { download: { kind: "huggingface_snapshot", repo: "a/b", revision: "main" } },
      packages: [{ id: "fresh_q8", format: "gguf", precision: "q8_0", target_directory: "X", files: ["x.gguf"] } as never],
      options: { request: [{ name: "voice_id", type: "enum", default: "b", values: ["a", "b"] } as never] },
    })!;
    expect(family).toMatchObject({ builtin_voices: ["a", "b"], default_voice: "b" });
  });

  it("没选过或选的是别的模型的音色时回到默认，名字不区分大小写", () => {
    const qwen = familyById("qwen3_tts")!;
    expect(resolveBuiltinVoice(qwen, "")).toBe("vivian");
    expect(resolveBuiltinVoice(qwen, "af_heart")).toBe("vivian");
    expect(resolveBuiltinVoice(qwen, "Uncle_Fu")).toBe("uncle_fu");
    expect(resolveBuiltinVoice(familyById("index_tts2"), "af_heart")).toBe("");
    expect(resolveBuiltinVoice(null, "x")).toBe("");
  });
});
