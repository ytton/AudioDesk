import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppTask, Settings } from "./types";

const state = vi.hoisted(() => {
  // 生成一个 20 秒 4000Hz 单声道 16-bit PCM WAV（base64），供音乐后处理流程的 MOSS 时间线测试直接解析
  const sampleRate = 4000;
  const numSamples = sampleRate * 20;
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const putStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  putStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  putStr(8, "WAVE");
  putStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  putStr(36, "data");
  view.setUint32(40, dataBytes, true);
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  const silentWavBase64 = btoa(bin);

  return {
    files: new Map<string, string>(),
    requests: [] as Record<string, unknown>[],
    separations: [] as Record<string, unknown>[],
    failSegment: -1,
    fault: false,
    commitFail: false,
    emptyAudio: false,
    silentWavBase64,
    installedFilter: null as ((pkgId: string) => boolean) | null,
    settingsOverride: null as Settings | null,
    transcribeResult: null as Record<string, unknown> | null,
    transcribeError: null as Error | null,
    transcribeCalls: [] as { model: string; path: string }[],
    chatResponse: null as string | null,
    chatError: null as Error | null,
    chatCalls: 0,
    customSheetSageAbc: null as string | null,
    customPlannedAbc: null as string | null,
  };
});
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => `asset:${path}` }));
vi.mock("./queue", () => ({ queue: { update: vi.fn(), list: () => [] } }));
vi.mock("./engineApi", async original => ({
  ...await original<typeof import("./engineApi")>(),
  packageIsInstalled: async (_root: string, pkg: { id: string }) => (state.installedFilter ? state.installedFilter(pkg.id) : true),
  ensureLoaded: vi.fn(),
  unloadAll: vi.fn(async () => {}),
  ensureEngineReady: async () => ({ healthy: true }),
}));
vi.mock("./llm", async original => {
  const real = await original<typeof import("./llm")>();
  return {
    ...real,
    chatComplete: vi.fn(async (ai, messages, signal) => {
      state.chatCalls += 1;
      if (state.chatError) throw state.chatError;
      if (state.chatResponse != null) return state.chatResponse;
      return real.chatComplete(ai, messages, signal);
    }),
  };
});
vi.mock("./native", async original => {
  const real = await original<typeof import("./native")>();
  return { ...real, native: {
    getAppInfo: async () => ({ paths: { cacheDir: "C:\\cache" } }), ensureDir: async () => {},
    getSettings: async () => state.settingsOverride ?? settings,
    pathExists: async (path: string) => state.files.has(path),
    fileSize: async (path: string) => state.files.get(path)?.length ?? null,
    wavDuration: async () => 20,
    removePath: async () => {},
    readMediaBase64: async (path: string) => state.files.get(path) ?? state.silentWavBase64,
    writeText: async (path: string, text: string) => { state.files.set(path, text); },
    readText: async (path: string) => { if (!state.files.has(path)) throw new Error(`missing ${path}`); return state.files.get(path)!; },
    writeBytes: async (path: string, value: string) => { state.files.set(path, value); },
    copyPath: async (src: string, dest: string) => { if (!state.files.has(src)) throw new Error(`missing ${src}`); state.files.set(dest, state.files.get(src)!); },
    concatWav: async (paths: string[], dest: string) => { state.files.set(dest, paths.map(p => state.files.get(p)).join("|")); },
    transcribe: vi.fn(async (model: string, path: string) => {
      state.transcribeCalls.push({ model, path });
      if (state.transcribeError) throw state.transcribeError;
      return state.transcribeResult ?? { text: "", segments: [] };
    }),
    engineBytes: async (req: { body: Record<string, unknown> }, dest: string) => {
      state.requests.push(req.body);
      if (state.fault) throw new TypeError("unexpected implementation fault");
      if (dest.endsWith(`seg_${String(state.failSegment).padStart(2, "0")}.wav`)) throw new real.AppError({ category: "operational", code: "http", message: "engine failure", operation: "speech" });
      state.files.set(dest, String(req.body.input)); return { path: dest };
    },
    engineJson: async (req: { body: Record<string, unknown> }) => {
      // 识别歌词前的人声分离单独记，不和生成请求混在一起数
      if (/roformer|demucs/.test(String(req.body.model)) && !state.emptyAudio) {
        state.separations.push(req.body);
        return { json: { named_audio_outputs: [{ id: "vocals", audio: state.silentWavBase64 }] } };
      }
      state.requests.push(req.body);
      if (req.body.model === "sheetsage2_orig") {
        const abc = state.customSheetSageAbc ?? "X:1\nT:Cover\nM:4/4\nK:C\nCDEF|";
        return { json: { artifacts: [{ id: "score", kind: "custom", payload: btoa(abc), meta: { mime_type: "text/vnd.abc" } }] } };
      }
      const opts = (req.body.options ?? {}) as Record<string, unknown>;
      if (opts.stop_after === "abc") {
        const abc = state.customPlannedAbc ?? `X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=96\nV: Vocal clef=treble name="Vocal Melody" snm="Vocal"\nV: Ins clef=treble name="Ins Melody" snm="Inst."\nK:C\n% verse\nV: Vocal\n"C"E8G8"Am7"A8G8|\nV: Ins\nZ|\n`;
        return { json: { artifacts: [{ id: "score", kind: "custom", payload: btoa(abc), meta: { mime_type: "text/vnd.abc" } }] } };
      }
      return { json: state.emptyAudio ? {} : { audio: btoa("RIFF....WAVEfmt ") } };
    },
    commitPending: async (_pending: string, _id: string, _manifest: unknown, primary: string | null, root: string) => {
      if (state.commitFail) throw new real.AppError({ category: "operational", code: "io", message: "target blocked", operation: "commit" });
      return { directory: root, manifestPath: `${root}\\task.json`, audioPath: primary ? `${root}\\${primary}` : undefined, files: [] };
    },
  } };
});

import { executeAudio, executeMusic, executeSfx, executeSpeech, replayKind } from "./jobs";
import { ensureLoaded, unloadAll } from "./engineApi";
import { retryCommit } from "./results";
import { families, supportsAudioTool } from "./catalog";

const settings = {
  paths: { modelsRoot: "C:\\models", resultsDir: "Z:\\blocked" },
  engine: { activeVersionDir: "v0.9.2" },
  ai: { baseUrl: "", apiKey: "", model: "", maxOutputTokens: 4096, reasoningLevel: "none", reasoningParam: "effort" },
} as Settings;
const signal = { cancelled: () => false };
function task(id: string, snapshot: Record<string, unknown>): AppTask { return { id, kind: "tts", title: "test", createdAt: "2026-10-18", status: "running", snapshot }; }
const kokoro = families.find(f => f.family.includes("kokoro"))!.packages[0].id;
const f5 = families.find(f => f.family === "f5_tts")!.packages[0].id;
beforeEach(() => {
  vi.clearAllMocks();
  state.files.clear();
  state.requests = [];
  state.separations = [];
  state.failSegment = -1;
  state.fault = false;
  state.commitFail = false;
  state.emptyAudio = false;
  state.installedFilter = null;
  state.settingsOverride = null;
  state.transcribeResult = null;
  state.transcribeError = null;
  state.transcribeCalls = [];
  state.chatResponse = null;
  state.chatError = null;
  state.chatCalls = 0;
  state.customSheetSageAbc = null;
  state.customPlannedAbc = null;
});

describe("job recovery and protocol contracts", () => {
  it.each(["clone", "tts"])("uses temporary reference audio and its transcript for %s without a library entry", async mode => {
    state.files.set("C:\\cache\\reference.wav", "reference audio");
    const snapshot = { packageId: f5, text: "new speech", mode, referenceSource: "temporary",
      referenceAudio: "C:\\cache\\reference.wav", referenceText: "words from the reference",
      sharedVoice: "stale-library-choice", refText: "stale library transcript", voice: "stale builtin" };
    const result = await executeSpeech(task("temporary", snapshot), signal, settings, []);
    expect(result.resultDir).toBe(settings.paths.resultsDir);
    expect(state.requests[0]).toMatchObject({ voice_ref: "C:/cache/reference.wav", reference_text: "words from the reference" });
    expect(state.requests[0].voice).toBeUndefined();
    expect(state.files.get("C:\\cache\\reference.wav")).toBe("reference audio");
  });
  it("keeps legacy library cloning and uses the library transcript instead of inactive temporary fields", async () => {
    const result = await executeSpeech(task("library", { packageId: f5, text: "new speech", mode: "clone", sharedVoice: "saved",
      referenceAudio: "C:\\unrelated.wav", referenceText: "unrelated" }), signal, settings,
      [{ id: "saved", wavPath: "C:\\voices\\saved.wav", promptText: "saved transcript" } as import("./types").VoiceEntry]);
    expect(result.status).toBe("completed");
    expect(state.requests[0]).toMatchObject({ voice_ref: "C:/voices/saved.wav", reference_text: "saved transcript" });
  });
  it("rejects missing temporary audio and required reference text before inference", async () => {
    const snapshot = { packageId: f5, text: "new speech", mode: "clone", referenceSource: "temporary", referenceAudio: "C:\\reference.wav" };
    await expect(executeSpeech(task("missing", snapshot), signal, settings, [])).rejects.toThrow("临时参考音频不存在");
    state.files.set("C:\\reference.wav", "audio");
    await expect(executeSpeech(task("no-text", snapshot), signal, settings, [])).rejects.toThrow("当前模型需要参考文本");
    expect(state.requests).toHaveLength(0);
  });
  it("rejects a temporary reference for the Qwen CustomVoice package", async () => {
    const pkg = families.find(f => f.family === "qwen3_tts")!.packages.find(p => p.id.includes("_customvoice_"))!;
    await expect(executeSpeech(task("customvoice", { packageId: pkg.id, mode: "tts", text: "new speech", referenceSource: "temporary",
      referenceAudio: "C:\\reference.wav" }), signal, settings, [])).rejects.toThrow("不支持参考音频");
    expect(state.requests).toHaveLength(0);
  });
  it("ignores a previous library choice after switching to builtin voice", async () => {
    await executeSpeech(task("builtin", { packageId: kokoro, mode: "tts", text: "hello", referenceSource: "builtin",
      voice: "af_heart", sharedVoice: "stale-library-choice" }), signal, settings, []);
    expect(state.requests[0].voice).toBe("af_heart");
    expect(state.requests[0].voice_ref).toBeUndefined();
  });
  it("always gives Qwen CustomVoice a speaker and keeps it out of voice design", async () => {
    const qwen = families.find(f => f.family === "qwen3_tts")!;
    const custom = qwen.packages.find(p => p.id.includes("_customvoice_"))!;
    const design = qwen.packages.find(p => p.id.includes("_voicedesign_"))!;
    // 0.2.6 及更早版本留下的草稿和历史记录里音色是空的
    await executeSpeech(task("cv-empty", { packageId: custom.id, mode: "tts", text: "hello", referenceSource: "builtin", voice: "" }), signal, settings, []);
    await executeSpeech(task("cv-pick", { packageId: custom.id, mode: "tts", text: "hello", referenceSource: "builtin", voice: "dylan" }), signal, settings, []);
    await executeSpeech(task("cv-design", { packageId: design.id, mode: "design", text: "hello", instruct: "warm", voice: "vivian" }), signal, settings, []);
    expect(state.requests.map(r => [r.voice, (r.options as Record<string, unknown>).voice_id])).toEqual([["vivian", "vivian"], ["dylan", "dylan"], [undefined, undefined]]);
  });
  it("does not mark separation successful when the engine returns no audio", async () => {
    state.emptyAudio = true;
    const pkg = families.find(f => supportsAudioTool(f, "separate") && f.packages.length)!.packages[0];
    await expect(executeAudio(task("separate", { tool: "separate", packageId: pkg.id, file: "C:\\input.wav" }), signal, settings, [])).rejects.toThrow("没有返回可保存的音频");
    expect(state.files.size).toBe(0);
  });

  it("sends only HeartMuLa parameters declared by the model", async () => {
    const pkg = families.find(f => f.family === "heartmula")!.packages[0];
    await executeMusic(task("music", { packageId: pkg.id, prompt: "piano", lyrics: "hello", route: "text2music", sampler: "euler", seed: "0" }), signal, settings);
    expect(ensureLoaded).toHaveBeenCalledWith(expect.objectContaining({ family: "heartmula" }), pkg, settings.paths.modelsRoot, "gen");
    expect(state.requests[0].options).toEqual({ lyrics: "hello", seed: 0 });
  });
  it("transcribes a source score before running a YuE2 cover", async () => {
    const pkg = families.find(f => f.family === "yue2")!.packages.find(p => p.id === "yue2_main_q8_0")!;
    const result = await executeMusic(task("yue-cover", {
      packageId: pkg.id,
      mode: "cover",
      route: "cover",
      sourceAudio: "C:\\music\\source.wav",
      prompt: "Mandopop rock",
      lyrics: "[Verse 1]\n新的歌词",
      options: {},
    }), signal, settings);
    expect(result.resultDir).toBe(settings.paths.resultsDir);
    expect(state.requests).toHaveLength(2);
    expect(state.requests[0]).toMatchObject({ model: "sheetsage2_orig", audio: "C:/music/source.wav" });
    expect(ensureLoaded).toHaveBeenNthCalledWith(1, expect.objectContaining({ family: "sheetsage2" }), expect.objectContaining({ id: "sheetsage2_orig" }), settings.paths.modelsRoot, "midi");
    expect(ensureLoaded).toHaveBeenNthCalledWith(2, expect.objectContaining({ family: "yue2" }), pkg, settings.paths.modelsRoot, "gen");
    expect(state.requests[1]).toMatchObject({
      model: pkg.id,
      text: "[Verse 1]\n新的歌词",
      options: expect.objectContaining({
        style: "Mandopop rock",
        lyrics: "[Verse 1]\n新的歌词",
        abc: expect.stringContaining("T:Cover"),
        cot: "full",
      }),
    });
    expect(state.requests[1].audio).toBeUndefined();
    expect(state.files.get("C:\\cache\\.pending\\yue-cover\\cover-score.abc")).toContain("T:Cover");
  });
  it("reuses a prepared YuE2 score without running SheetSage2 again", async () => {
    const pkg = families.find(f => f.family === "yue2")!.packages.find(p => p.id === "yue2_main_q8_0")!;
    const score = "X:1\nT:Prepared\nM:4/4\nK:C\nCDEF|";
    await executeMusic(task("yue-cover-prepared", {
      packageId: pkg.id,
      mode: "cover",
      route: "cover",
      sourceAudio: "C:\\music\\source.wav",
      coverScoreSource: "C:\\music\\source.wav",
      coverScore: score,
      prompt: "Mandopop",
      lyrics: "[Verse]\n新的歌词",
      options: {},
    }), signal, settings);
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0]).toMatchObject({ model: pkg.id, options: expect.objectContaining({ abc: score }) });
    expect(state.files.get("C:\\cache\\.pending\\yue-cover-prepared\\cover-score.abc")).toBe(score);
  });
  it("supplies YuE2 with an internal neutral style when only lyrics are entered", async () => {
    const pkg = families.find(f => f.family === "yue2")!.packages.find(p => p.id === "yue2_main_q8_0")!;
    await executeMusic(task("yue-lyrics", {
      packageId: pkg.id,
      mode: "simple",
      prompt: "",
      lyrics: "[Verse]\n今天准点下班",
      options: {},
    }), signal, settings);
    expect(state.requests[0]).toMatchObject({
      text: "[Verse]\n今天准点下班",
      options: expect.objectContaining({ style: expect.stringContaining("Mandarin") }),
    });
  });

  it("supports YuE2 stopAfter='abc' score-only planning and persists score.abc", async () => {
    const pkg = families.find(f => f.family === "yue2")!.packages.find(p => p.id === "yue2_main_q8_0")!;
    const result = await executeMusic(task("yue-plan", {
      packageId: pkg.id,
      mode: "simple",
      prompt: "English, warm piano pop, 96 BPM",
      lyrics: "[Verse]\nCity lights",
      stopAfter: "abc",
      cot: "full",
      options: {},
    }), signal, settings);
    expect(result.status).toBe("completed");
    expect(result.textResult).toContain("V: Vocal");
    expect(state.requests[0].options).toMatchObject({ stop_after: "abc", cot: "full" });
    expect(state.files.get("C:\\cache\\.pending\\yue-plan\\score.abc")).toContain("V: Vocal");
  });

  it("runs two-stage Vocal→Ins transfer for YuE2 instrumental tracks when instrumentalTransfer=true", async () => {
    const pkg = families.find(f => f.family === "yue2")!.packages.find(p => p.id === "yue2_main_q8_0")!;
    const result = await executeMusic(task("yue-inst-transfer", {
      packageId: pkg.id,
      mode: "simple",
      prompt: "Instrumental, warm solo piano, lyrical, no vocals",
      lyrics: "",
      instrumental: true,
      instrumentalTransfer: true,
      options: {},
    }), signal, settings);
    expect(result.status).toBe("completed");
    expect(state.requests).toHaveLength(2);
    expect(state.requests[0].options).toMatchObject({ stop_after: "abc", cot: "full" });
    const stage2Opts = state.requests[1].options as Record<string, unknown>;
    expect(stage2Opts.stop_after).toBeUndefined();
    expect(stage2Opts.cot).toBe("full");
    expect(String(stage2Opts.abc)).toContain('"C"z16"Am7"z16|');
    expect(String(stage2Opts.abc)).toContain("E8G8A8G8|");
    expect(state.files.get("C:\\cache\\.pending\\yue-inst-transfer\\planned-score.abc")).toContain('"C"E8G8');
    expect(state.files.get("C:\\cache\\.pending\\yue-inst-transfer\\score.abc")).toContain("E8G8A8G8|");
  });

  it("strips chords and switches to cot='melody' for free-reharmonization YuE2 cover when keepHarmony=false", async () => {
    state.customSheetSageAbc = `X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=96\nV: Vocal clef=treble name="Vocal Melody" snm="Vocal"\nV: Ins clef=treble name="Ins Melody" snm="Inst."\nK:C\n% verse\nV: Vocal\n"C"E8G8"Am7"A8G8|\nV: Ins\nZ|\n`;
    const pkg = families.find(f => f.family === "yue2")!.packages.find(p => p.id === "yue2_main_q8_0")!;
    await executeMusic(task("yue-cover-melody", {
      packageId: pkg.id,
      mode: "cover",
      route: "cover",
      sourceAudio: "C:\\music\\source.wav",
      keepHarmony: false,
      prompt: "Jazz ballad, piano, upright bass, 88 BPM",
      lyrics: "[Verse]\nNew jazz lyrics",
      options: {},
    }), signal, settings);
    expect(state.requests).toHaveLength(2);
    const yueReq = state.requests[1].options as Record<string, unknown>;
    expect(yueReq.cot).toBe("melody");
    expect(String(yueReq.abc)).not.toContain('"C"');
    expect(String(yueReq.abc)).not.toContain('"Am7"');
    expect(String(yueReq.abc)).toContain("E8G8A8G8|");
  });

  it("tells the engine which YuE2 weights were chosen, since it loads Q8 by default", async () => {
    const run = async (id: string) => {
      vi.mocked(ensureLoaded).mockClear();
      const pkg = families.find(f => f.family === "yue2")!.packages.find(p => p.id === id)!;
      await executeMusic(task(`yue-${id}`, { packageId: id, mode: "simple", prompt: "folk", lyrics: "[Verse]\nla", options: {} }), signal, settings);
      return vi.mocked(ensureLoaded).mock.calls.find(call => call[1] === pkg)?.[4];
    };
    expect(await run("yue2_main_bf16")).toEqual({ "yue2.model_gguf": "yue2-3b-bf16.gguf" });
    expect(await run("yue2_main_q4_0")).toEqual({ "yue2.model_gguf": "yue2-3b-q4_0.gguf" });
    expect(await run("yue2_main_q8_0")).toBeUndefined();
  });

  it("does not pass yue2.model_gguf for standalone single-file YuE2 GGUF packages", async () => {
    const family = families.find(f => f.family === "yue2")!;
    const standalone = {
      id: "yue2_rs_ftw_4_6b_v2_q8_0",
      display_name: "YuE2 RS-FTW 4.6B v2 Q8_0",
      default: false,
      format: "gguf",
      precision: "q8_0",
      target_directory: "Yue2-3B-GGUF/rs-ftw-4.6b-v2",
      files: ["rs-ftw-4.6b-v2/yue2-rs-ftw-4.6b-v2-q8_0.gguf"],
      strip_prefix: "rs-ftw-4.6b-v2",
    };
    family.packages.push(standalone);
    try {
      vi.mocked(ensureLoaded).mockClear();
      await executeMusic(task("yue-4.6b-v2", {
        packageId: standalone.id,
        mode: "simple",
        prompt: "folk",
        lyrics: "[Verse]\nla",
        options: { guidance_scale: 2.4, lyrics_guidance_scale: 1.6 },
      }), signal, settings);
      const loadCall = vi.mocked(ensureLoaded).mock.calls.find(call => call[1] === standalone);
      expect(loadCall?.[4]).toBeUndefined();
      const opts = state.requests.at(-1)?.options as Record<string, unknown>;
      expect(opts.guidance_scale).toBe(2.4);
      expect(opts.lyrics_guidance_scale).toBe(1.6);
    } finally {
      family.packages.pop();
    }
  });

  it("passes YuE2 AR/NAR LoRA session_options to ensureLoaded", async () => {
    const pkg = families.find(f => f.family === "yue2")!.packages.find(p => p.id === "yue2_main_q8_0")!;
    await executeMusic(task("yue-lora", {
      packageId: pkg.id,
      mode: "simple",
      prompt: "sks_rock, Mandarin rock, energetic vocal, electric guitar, 128 BPM",
      lyrics: "[Verse]\n燃烧黑夜",
      arLora: "C:\\models\\LoRAs\\rock\\rock_ar.safetensors",
      arLoraScale: "0.85",
      narLora: "C:\\models\\LoRAs\\rock\\rock_nar.safetensors",
      narLoraScale: "1.1",
      options: {},
    }), signal, settings);
    expect(ensureLoaded).toHaveBeenCalledWith(
      expect.objectContaining({ family: "yue2" }),
      pkg,
      settings.paths.modelsRoot,
      "gen",
      {
        "yue2.ar_lora": "C:/models/LoRAs/rock/rock_ar.safetensors",
        "yue2.ar_lora_scale": "0.85",
        "yue2.nar_lora": "C:/models/LoRAs/rock/rock_nar.safetensors",
        "yue2.nar_lora_scale": "1.1",
      },
    );
  });

  it("runs MOSS timeline sync and auto-translates non-Chinese lyrics into bilingual LRC after music generation", async () => {
    const pkg = families.find(f => f.family === "heartmula")!.packages[0];
    state.settingsOverride = {
      ...settings,
      ai: { baseUrl: "https://api.example.com/v1", apiKey: "sk-test", model: "gpt-4o-mini", maxOutputTokens: 4096, reasoningLevel: "none", reasoningParam: "effort" },
    } as Settings;
    state.transcribeResult = {
      sample_rate: 16000,
      segments: [
        { start_sample: 2 * 16000, end_sample: 6 * 16000, text: "[S01] Take my hand tonight" },
        { start_sample: 7 * 16000, end_sample: 11 * 16000, text: "[S01] Run into the neon light" },
      ],
    };
    state.chatResponse = JSON.stringify({ translations: ["今夜牵起我的手", "奔向霓虹光芒之中"] });

    const result = await executeMusic(task("music-en", {
      packageId: pkg.id,
      title: "Neon Night",
      prompt: "synthwave",
      lyrics: "[Verse]\nTake my hand tonight\nRun into the neon light",
      route: "text2music",
    }), signal, settings);

    expect(result.status).toBe("completed");
    expect(result.warnings).toBeUndefined();
    // 音乐模型、分离模型依次卸载，再加载识别模型
    expect(unloadAll).toHaveBeenCalledTimes(2);
    expect(state.separations).toHaveLength(1);
    expect(state.transcribeCalls).toHaveLength(1);
    expect(state.transcribeCalls[0].model).toMatch(/^moss_transcribe_diarize_/);
    expect(state.chatCalls).toBe(1);
    expect(result.lyricSync?.source).toBe("aligned");
    expect(result.lyricSync?.translationModel).toBe("gpt-4o-mini");
    expect(result.lyricSync?.lines).toHaveLength(2);
    expect(result.lyricSync?.lines[0]).toMatchObject({ text: "Take my hand tonight", translation: "今夜牵起我的手", matched: true });
    expect(result.lyricSync?.lines[1]).toMatchObject({ text: "Run into the neon light", translation: "奔向霓虹光芒之中", matched: true });
    const savedLrc = state.files.get(`${settings.paths.resultsDir}\\lyrics.lrc`);
    expect(savedLrc).toContain("Take my hand tonight");
    expect(savedLrc).toContain("今夜牵起我的手");
  });

  it("runs MOSS timeline sync but skips AI translation for Chinese lyrics", async () => {
    const pkg = families.find(f => f.family === "heartmula")!.packages[0];
    state.settingsOverride = {
      ...settings,
      ai: { baseUrl: "https://api.example.com/v1", apiKey: "sk-test", model: "gpt-4o-mini", maxOutputTokens: 4096, reasoningLevel: "none", reasoningParam: "effort" },
    } as Settings;
    state.transcribeResult = {
      sample_rate: 16000,
      segments: [
        { start_sample: 2 * 16000, end_sample: 6 * 16000, text: "[S01] 窗外的风轻轻吹过" },
        { start_sample: 7 * 16000, end_sample: 11 * 16000, text: "[S01] 街道亮起温暖灯光" },
      ],
    };

    const result = await executeMusic(task("music-zh", {
      packageId: pkg.id,
      prompt: "Mandopop ballad",
      lyrics: "[Verse]\n窗外的风轻轻吹过\n街道亮起温暖灯光",
      route: "text2music",
    }), signal, settings);

    expect(result.status).toBe("completed");
    expect(result.warnings).toBeUndefined();
    expect(state.transcribeCalls).toHaveLength(1);
    expect(state.chatCalls).toBe(0);
    expect(result.lyricSync?.source).toBe("aligned");
    expect(result.lyricSync?.lines[0].translation).toBeUndefined();
  });

  it("still completes music generation with warnings when both MOSS sync and AI translation fail", async () => {
    const pkg = families.find(f => f.family === "heartmula")!.packages[0];
    state.transcribeError = new Error("MOSS 推理超时");
    // 未配置 AI 大模型 -> 翻译也会软失败

    const result = await executeMusic(task("music-soft-fail", {
      packageId: pkg.id,
      prompt: "pop",
      lyrics: "[Verse]\nTake my hand tonight\nRun into the neon light",
      route: "text2music",
    }), signal, settings);

    expect(result.status).toBe("completed");
    expect(result.resultPath).toBe(`${settings.paths.resultsDir}\\music.wav`);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings?.[0]).toContain("歌词时间线识别失败");
    expect(result.warnings?.[0]).toContain("MOSS 推理超时");
    expect(result.warnings?.[1]).toContain("中文双语翻译失败");
    // 兜底保留智能估算时间线并写出 lyrics.lrc
    expect(result.lyricSync?.source).toBe("estimated");
    expect(result.lyricSync?.lines).toHaveLength(2);
    expect(state.files.get(`${settings.paths.resultsDir}\\lyrics.lrc`)).toContain("Take my hand tonight");
  });

  it("skips MOSS timeline sync and AI translation for instrumental tracks", async () => {
    const pkg = families.find(f => f.family === "heartmula")!.packages[0];
    const result = await executeMusic(task("music-inst", {
      packageId: pkg.id,
      prompt: "ambient piano",
      lyrics: "",
      instrumental: true,
      route: "text2music",
    }), signal, settings);

    expect(result.status).toBe("completed");
    expect(result.warnings).toBeUndefined();
    expect(result.lyricSync).toBeUndefined();
    expect(unloadAll).not.toHaveBeenCalled();
    expect(state.transcribeCalls).toHaveLength(0);
    expect(state.chatCalls).toBe(0);
  });
  it("reuses successful segment indexes and regenerates only failed segments", async () => {
    state.failSegment = 2;
    const snapshot = { packageId: kokoro, text: "a".repeat(500), mode: "tts" };
    const first = await executeSpeech(task("first", snapshot), signal, settings, []);
    expect(first.status).toBe("failed");
    expect(state.files.get(`${first.pendingDir}\\seg_03.wav`)).toBe("a".repeat(60));
    state.requests = []; state.failSegment = -1;
    const retried = await executeSpeech(task("retry", { ...snapshot, resumeDir: first.pendingDir }), signal, settings, []);
    expect(retried.status).toBe("completed");
    expect(state.requests).toHaveLength(1);
    expect(state.files.get(`${retried.pendingDir}\\speech.wav`)).toBe(["a".repeat(220), "a".repeat(220), "a".repeat(60)].join("|"));
  });
  it("propagates unexpected program faults instead of marking just a segment failed", async () => {
    state.fault = true;
    await expect(executeSpeech(task("fault", { packageId: kokoro, text: "hello" }), signal, settings, [])).rejects.toThrow(TypeError);
  });
  it("keeps a complete pending result when final saving fails and restores to the chosen directory", async () => {
    state.commitFail = true;
    let pending = "";
    try { await executeSpeech(task("recover", { packageId: kokoro, text: "hello" }), signal, settings, []); }
    catch (err) { pending = (err as import("./native").AppError).payload.details!; }
    expect(pending).toBe("C:\\cache\\.pending\\recover");
    expect(state.files.get(`${pending}\\speech.wav`)).toBe("hello");
    state.commitFail = false;
    const result = await retryCommit({ ...task("recover", {}), pendingDir: pending }, "C:\\writable");
    expect(result.resultDir).toBe("C:\\writable"); expect(result.status).toBe("completed");
  });
});

describe("multi-take voice library", () => {
  const heroWav = "C:\\voices\\hero.wav";
  const angryWav = "C:\\voices\\takes\\hero\\02.wav";
  const oldWav = "C:\\voices\\old.wav";
  const voiceWithTakes = {
    id: "hero", wavPath: heroWav, promptText: "平静段落的转录",
    takes: [
      { tone: "平静", wavPath: heroWav, promptText: "平静段落的转录", primary: true, durationSec: 8 },
      { tone: "生气", wavPath: angryWav, promptText: "愤怒段落的转录", primary: false, durationSec: 6 },
    ],
  } as unknown as import("./types").VoiceEntry;

  it("uses the audio and transcript of the selected tone", async () => {
    const result = await executeSpeech(
      task("tone", { packageId: f5, text: "new speech", mode: "clone", sharedVoice: "hero", sharedTake: "生气" }),
      signal, settings, [voiceWithTakes],
    );
    expect(result.status).toBe("completed");
    expect(state.requests[0]).toMatchObject({ voice_ref: "C:/voices/takes/hero/02.wav", reference_text: "愤怒段落的转录" });
  });

  it("falls back to the primary take when no tone is chosen", async () => {
    await executeSpeech(
      task("tone-default", { packageId: f5, text: "new speech", mode: "clone", sharedVoice: "hero" }),
      signal, settings, [voiceWithTakes],
    );
    expect(state.requests[0]).toMatchObject({ voice_ref: "C:/voices/hero.wav", reference_text: "平静段落的转录" });
  });

  it("falls back to the entry itself for legacy voices without takes", async () => {
    await executeSpeech(
      task("legacy", { packageId: f5, text: "new speech", mode: "clone", sharedVoice: "old", sharedTake: "生气" }),
      signal, settings, [{ id: "old", wavPath: oldWav, promptText: "老音色转录" } as import("./types").VoiceEntry],
    );
    expect(state.requests[0]).toMatchObject({ voice_ref: "C:/voices/old.wav", reference_text: "老音色转录" });
  });

  it("picks the matching language + tone take on a multilingual character voice card", async () => {
    const multilingualRole = {
      id: "qianyu",
      wavPath: "C:\\voices\\qianyu.wav",
      promptText: "你好，我是千语。",
      takes: [
        { language: "zh", tone: "平静", wavPath: "C:\\voices\\qianyu.wav", promptText: "你好，我是千语。", primary: true, durationSec: 6 },
        { language: "ja", tone: "平静", wavPath: "C:\\voices\\takes\\qianyu\\02.wav", promptText: "こんにちは、千語です。", primary: false, durationSec: 5 },
        { language: "ja", tone: "温柔", wavPath: "C:\\voices\\takes\\qianyu\\03.wav", promptText: "大丈夫だよ。", primary: false, durationSec: 4 },
      ],
    } as unknown as import("./types").VoiceEntry;

    await executeSpeech(
      task("multi-ja-soft", {
        packageId: f5,
        text: "おやすみ",
        mode: "clone",
        sharedVoice: "qianyu",
        sharedLanguage: "ja",
        sharedTake: "温柔",
      }),
      signal,
      settings,
      [multilingualRole],
    );
    expect(state.requests[0]).toMatchObject({
      voice_ref: "C:/voices/takes/qianyu/03.wav",
      reference_text: "大丈夫だよ。",
    });
  });
});

describe("emotion control pass-through", () => {
  const indexTts = families.find(f => f.family === "index_tts2")?.packages[0].id;

  it("forwards emotion_text and emotion_alpha for models that declare them", async () => {
    if (!indexTts) return;
    await executeSpeech(
      task("emotion", { packageId: indexTts, text: "new speech", mode: "tts", emotionText: "生气", emotionAlpha: "0.8", useEmotionText: true }),
      signal, settings, [],
    );
    const options = state.requests[0].options as Record<string, unknown>;
    expect(options.emotion_text).toBe("生气");
    // requestOptions 会把数值型选项转成 number
    expect(options.emotion_alpha).toBe(0.8);
    expect(options.use_emotion_text).toBe(true);
  });

  it("drops emotion options for models that never declared them", async () => {
    await executeSpeech(
      task("no-emotion", { packageId: kokoro, text: "hello", emotionText: "生气", emotionAlpha: "0.8" }),
      signal, settings, [],
    );
    const options = state.requests[0].options as Record<string, unknown>;
    expect(options.emotion_text).toBeUndefined();
    expect(options.emotion_alpha).toBeUndefined();
  });

  it("splits {{cue}} multi-emotion dialogue per segment, switches matching character takes, and preserves native tags", async () => {
    if (!indexTts) return;
    const role = {
      id: "etela",
      wavPath: "C:\\voices\\etela.wav",
      promptText: "平常说话的参考",
      takes: [
        { language: "zh", tone: "平静", wavPath: "C:\\voices\\etela.wav", promptText: "平常说话的参考", primary: true, durationSec: 5 },
        { language: "zh", tone: "低语", wavPath: "C:\\voices\\takes\\etela\\02.wav", promptText: "低语参考音频", primary: false, durationSec: 4 },
      ],
    } as unknown as import("./types").VoiceEntry;

    const result = await executeSpeech(
      task("multi-cue", {
        packageId: indexTts,
        mode: "clone",
        sharedVoice: "etela",
        sharedLanguage: "zh",
        text: "{{慵懒语气}} 嗨，大家好 [laugh]，{{惊讶}} 啊！管理员！{{低语}} 你好呀~",
      }),
      signal,
      settings,
      [role],
    );

    expect(result.status).toBe("completed");
    expect(state.requests).toHaveLength(3);
    // 段 1：无“慵懒”真实录音，保持默认代表段 + emotion_text 驱动，且原生 [laugh] 原样保留
    expect(state.requests[0]).toMatchObject({
      input: "嗨，大家好 [laugh]，",
      voice_ref: "C:/voices/etela.wav",
      options: expect.objectContaining({ emotion_text: "慵懒语气", use_emotion_text: true }),
    });
    // 段 2：惊讶情绪驱动
    expect(state.requests[1]).toMatchObject({
      input: "啊！管理员！",
      voice_ref: "C:/voices/etela.wav",
      options: expect.objectContaining({ emotion_text: "惊讶", use_emotion_text: true }),
    });
    // 段 3：自动命中角色卡里录好的“低语”真实样本 take
    expect(state.requests[2]).toMatchObject({
      input: "你好呀~",
      voice_ref: "C:/voices/takes/etela/02.wav",
      reference_text: "低语参考音频",
      options: expect.objectContaining({ emotion_text: "低语", use_emotion_text: true }),
    });
  });
});

describe("音色卡试听的音频与转录词配对", () => {
  it("uses the exact take carried in the snapshot", async () => {
    const audio = "C:\\voices\\takes\\hero\\02.wav";
    state.files.set(audio, "angry take audio");
    const result = await executeSpeech(task("card-take", { packageId: f5, text: "new speech", mode: "clone",
      cardTake: { source: audio, tone: "生气", promptText: "滚开" } }), signal, settings, []);
    expect(result.status).toBe("completed");
    // 关键不变量：音频和转录词必须来自同一段 take，不能混用音色卡的全局文本。
    expect(state.requests[0]).toMatchObject({ voice_ref: audio.split("\\").join("/"), reference_text: "滚开" });
  });

  it("rejects a take whose audio is missing", async () => {
    await expect(executeSpeech(task("card-take-missing", { packageId: f5, text: "new speech", mode: "clone",
      cardTake: { source: "C:\\nope.wav", tone: "平静", promptText: "文本" } }), signal, settings, []))
      .rejects.toThrow("音频不存在或为空");
  });
});

describe("sfx execution", () => {
  it("runs Stable Audio 3 Small SFX via gen task and forwards duration and seed", async () => {
    const result = await executeSfx(
      {
        id: "sfx-door",
        kind: "sfx",
        title: "木门推开",
        createdAt: "2026-12-08",
        status: "running",
        snapshot: {
          packageId: "stable_audio_3_small_sfx_q8_0",
          prompt: "Wooden door creaking open slowly",
          duration: "4",
          seed: "0",
        },
      },
      signal,
      settings,
    );
    expect(result.status).toBe("completed");
    expect(ensureLoaded).toHaveBeenCalledWith(
      expect.objectContaining({ family: "stable_audio" }),
      expect.objectContaining({ id: "stable_audio_3_small_sfx_q8_0" }),
      settings.paths.modelsRoot,
      "gen",
    );
    expect(state.requests[0]).toMatchObject({
      model: "stable_audio_3_small_sfx_q8_0",
      text: "Wooden door creaking open slowly",
      options: expect.objectContaining({ duration_sec: 4, seed: 0 }),
    });
    expect(replayKind({ id: "sfx-door", kind: "sfx", title: "木门推开", createdAt: "2026-12-08", status: "completed", snapshot: {} })).toBe("sfx");
  });

  it("supports ControlFoley video-conditioned generation without requiring text", async () => {
    const result = await executeSfx(
      {
        id: "sfx-foley",
        kind: "sfx",
        title: "视频拟音",
        createdAt: "2026-12-08",
        status: "running",
        snapshot: {
          packageId: "controlfoley_large_44k_q8_0",
          prompt: "",
          videoFile: "C:\\clips\\door.mp4",
          duration: "6",
        },
      },
      signal,
      settings,
    );
    expect(result.status).toBe("completed");
    expect(state.requests[0]).toMatchObject({
      model: "controlfoley_large_44k_q8_0",
      options: expect.objectContaining({ video_file: "C:/clips/door.mp4", duration_sec: 6 }),
    });
  });
});
