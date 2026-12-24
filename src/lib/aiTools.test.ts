import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppTask } from "./types";

const state = vi.hoisted(() => ({
  voices: [] as {
    id: string;
    displayName: string;
    wavPath: string;
    promptText: string;
    tags: string[];
    durationSec: number | null;
    updatedAt: string;
    owned: boolean;
    takes?: { language?: string; tone: string; wavPath: string; promptText: string; primary: boolean; durationSec: number | null }[];
  }[],
  files: new Map<string, number>(),
  enqueued: [] as { kind: string; title: string; snapshot: Record<string, unknown> }[],
  tasks: [] as AppTask[],
  installed: new Set<string>(),
  exported: [] as { id: string; dest: string }[],
  textFiles: new Map<string, string>(),
  modelDefaults: {} as Record<string, string>,
  engineInstallRoot: "C:\\engines",
  activeVersionDir: "C:\\engines\\v0.9.2",
  engineBackend: "cuda",
  probeVersion: "v0.9.2",
  latestTag: "v0.9.2",
  serviceRunning: true,
  ai: {
    baseUrl: "",
    apiKey: "",
    model: "",
    providerMode: "auto" as const,
    localModelId: "qwen2_5_3b_q4_k_m",
    localBackend: "auto",
    localIdleUnloadSec: 45,
  },
  localLlmInstalled: false,
}));

vi.mock("./queue", () => ({
  queue: {
    enqueue: vi.fn((kind: string, title: string, snapshot: Record<string, unknown>) => {
      const entry = { kind, title, snapshot };
      state.enqueued.push(entry);
      return { id: `task-${state.enqueued.length}`, kind, title, status: "queued", createdAt: new Date().toISOString(), snapshot } as AppTask;
    }),
    list: () => state.tasks,
    update: vi.fn(),
  },
  notifyIfHidden: vi.fn(async () => {}),
}));

vi.mock("./engineApi", () => ({
  collectInstalledIds: async () => new Set(state.installed),
  unloadAll: vi.fn(async () => {}),
}));

vi.mock("./native", () => ({
  AppError: class AppError extends Error {
    constructor(input: string | { message: string }) {
      super(typeof input === "string" ? input : input.message);
    }
  },
  onEvent: vi.fn(async () => () => {}),
  native: {
    getAppInfo: async () => ({ paths: { cacheDir: "C:\\cache" } }),
    ensureDir: async () => {},
    removePath: async () => {},
    getSettings: async () => ({
      paths: { modelsRoot: "C:\\models", resultsDir: "C:\\results", voiceDir: "C:\\voices" },
      engine: { installRoot: state.engineInstallRoot, activeVersionDir: state.activeVersionDir, backend: state.engineBackend },
      modelDefaults: { ...state.modelDefaults },
      ai: { ...state.ai },
    }),
    saveSettings: vi.fn(async (next: { modelDefaults?: Record<string, string>; ai?: typeof state.ai }) => {
      state.modelDefaults = { ...(next.modelDefaults ?? {}) };
      if (next.ai) state.ai = { ...state.ai, ...next.ai };
      return next;
    }),
    localLlmStatus: vi.fn(async () => ({
      ready: state.localLlmInstalled,
      runtimeInstalled: state.localLlmInstalled,
      runtimeDir: "C:\\engines\\_llama_server",
      serverExe: state.localLlmInstalled ? "C:\\engines\\_llama_server\\llama-server.exe" : "",
      runtimeVersion: state.localLlmInstalled ? "b13331" : "",
      running: false,
      healthy: false,
      port: null,
      pid: null,
      activeModelId: state.ai.localModelId,
      activeModelPath: state.localLlmInstalled ? "C:\\models\\_local_llm\\qwen2.5-3b-instruct-q4_k_m.gguf" : "",
      backend: "cuda",
      presets: [
        {
          id: "qwen2_5_3b_q4_k_m",
          name: "Qwen2.5 3B Instruct (Q4_K_M)",
          repo: "Qwen/Qwen2.5-3B-Instruct-GGUF",
          filename: "qwen2.5-3b-instruct-q4_k_m.gguf",
          sizeBytes: 2_104_932_768,
          recommended: true,
          note: "推荐",
          tags: ["推荐"],
          installed: state.localLlmInstalled,
          localPath: "C:\\models\\_local_llm\\qwen2.5-3b-instruct-q4_k_m.gguf",
          downloadUrl: "https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf",
        },
      ],
      lastError: null,
    })),
    installLocalLlmRuntime: vi.fn(async () => "b13331"),
    downloadLocalLlmModel: vi.fn(async () => "C:\\models\\_local_llm\\qwen2.5-3b-instruct-q4_k_m.gguf"),
    cancelLocalLlmDownload: vi.fn(async () => {}),
    stopLocalLlm: vi.fn(async () => {}),
    serviceStatus: async () => ({
      lifecycle: state.serviceRunning ? "ready" : "stopped",
      healthy: state.serviceRunning,
      pid: state.serviceRunning ? 4321 : null,
      host: "127.0.0.1",
      port: 18080,
      backend: "cuda",
      version: state.probeVersion,
      loadedModels: state.serviceRunning ? 1 : 0,
      lastError: null,
    }),
    hardware: async () => ({
      os: "windows",
      arch: "x86_64",
      cpu: "Mock CPU",
      cpuCores: 16,
      memoryBytes: 32 * 1024 ** 3,
      gpus: [{ name: "NVIDIA RTX", vendor: "NVIDIA", vramBytes: 16 * 1024 ** 3 }],
      recommendedBackend: "cuda",
      recommendedAssetHint: "cuda",
      cudaDriver: "12.4",
    }),
    probe: vi.fn(async (dir: string) => ({
      path: dir,
      serverExe: `${dir}\\audiocpp_server.exe`,
      version: state.probeVersion,
      hasUiManagement: true,
      hasModelManagerCli: true,
      hasModelSpecs: true,
      helpExcerpt: "",
    })),
    listLocalEngines: vi.fn(async () => [
      {
        path: state.activeVersionDir,
        serverExe: `${state.activeVersionDir}\\audiocpp_server.exe`,
        version: state.probeVersion,
        hasUiManagement: true,
        hasModelManagerCli: true,
        hasModelSpecs: true,
        helpExcerpt: "",
      },
    ]),
    checkUpdate: vi.fn(async () => ({
      tag: state.latestTag,
      name: `audio.cpp ${state.latestTag}`,
      publishedAt: "2026-12-01T00:00:00Z",
      prerelease: false,
      assets: [
        { name: `audiocpp-windows-x64-cuda-${state.latestTag}.zip`, url: `https://example.com/${state.latestTag}/cuda.zip`, size: 120_000_000, platform: "windows", arch: "x64", variant: "cuda" },
      ],
    })),
    listReleases: vi.fn(async () => [
      {
        tag: state.latestTag,
        name: `audio.cpp ${state.latestTag}`,
        publishedAt: "2026-12-01T00:00:00Z",
        prerelease: false,
        assets: [
          { name: `audiocpp-windows-x64-cuda-${state.latestTag}.zip`, url: `https://example.com/${state.latestTag}/cuda.zip`, size: 120_000_000, platform: "windows", arch: "x64", variant: "cuda" },
        ],
      },
    ]),
    recommendAsset: vi.fn(async (release: { assets: { variant: string; name: string; url: string; size: number }[] }, backend: string) =>
      release.assets.find((a) => a.variant === backend) ?? release.assets[0] ?? null),
    downloadEngine: vi.fn(async (_url: string, dest: string) => ({
      path: dest,
      serverExe: `${dest}\\audiocpp_server.exe`,
      version: state.latestTag,
      hasUiManagement: true,
      hasModelManagerCli: true,
      hasModelSpecs: true,
      helpExcerpt: "",
    })),
    cancelEngineDownload: vi.fn(async () => {}),
    activateEngine: vi.fn(async (dir: string) => {
      state.activeVersionDir = dir;
      return {
        path: dir,
        serverExe: `${dir}\\audiocpp_server.exe`,
        version: state.probeVersion,
        hasUiManagement: true,
        hasModelManagerCli: true,
        hasModelSpecs: true,
        helpExcerpt: "",
      };
    }),
    deleteEngine: vi.fn(async () => {}),
    startService: vi.fn(async () => {
      state.serviceRunning = true;
      return { lifecycle: "ready", healthy: true, pid: 5432, host: "127.0.0.1", port: 18080, backend: "cuda", version: state.probeVersion, loadedModels: 0, lastError: null };
    }),
    stopService: vi.fn(async () => {
      state.serviceRunning = false;
      return { lifecycle: "stopped", healthy: false, pid: null, host: "127.0.0.1", port: 18080, backend: "cuda", version: state.probeVersion, loadedModels: 0, lastError: null };
    }),
    restartService: vi.fn(async () => {
      state.serviceRunning = true;
      return { lifecycle: "ready", healthy: true, pid: 6543, host: "127.0.0.1", port: 18080, backend: "cuda", version: state.probeVersion, loadedModels: 0, lastError: null };
    }),
    listVoices: async () => ({ voices: state.voices, warning: null }),
    fileSize: async (path: string) => state.files.get(path) ?? (state.textFiles.has(path) ? state.textFiles.get(path)!.length : null),
    readText: async (path: string) => {
      if (!state.textFiles.has(path)) throw new Error(`missing ${path}`);
      return state.textFiles.get(path)!;
    },
    writeText: async (path: string, text: string) => {
      state.textFiles.set(path, text);
    },
    importVoice: vi.fn(async (source: string, prompt: string, id?: string, _overwrite?: boolean, language?: string, tone?: string) => {
      const entry = {
        id: id || "imported_voice",
        displayName: id || "imported_voice",
        wavPath: source,
        promptText: prompt,
        tags: [] as string[],
        durationSec: 4.5,
        updatedAt: "",
        owned: true,
        takes: [{ language: language || "", tone: tone || "平静", wavPath: source, promptText: prompt, primary: true, durationSec: 4.5 }],
      };
      state.voices = [...state.voices.filter((v) => v.id !== entry.id), entry];
      return entry;
    }),
    updateVoiceMeta: vi.fn(async (id: string, displayName: string, tags: string[]) => {
      state.voices = state.voices.map((v) => (v.id === id ? { ...v, displayName, tags } : v));
    }),
    updateVoicePrompt: vi.fn(async (id: string, prompt: string) => {
      state.voices = state.voices.map((v) => (v.id === id ? { ...v, promptText: prompt } : v));
    }),
    deleteVoice: vi.fn(async (id: string) => {
      state.voices = state.voices.filter((v) => v.id !== id);
    }),
    promoteVoiceTake: vi.fn(async () => {}),
    removeVoiceTake: vi.fn(async () => {}),
    updateVoiceTake: vi.fn(
      async (id: string, tone: string, promptText?: string, newTone?: string, language?: string, newLanguage?: string) => {
        state.voices = state.voices.map((v) => {
          if (v.id !== id) return v;
          const takes = (v.takes ?? []).map((t) => {
            const langMatch = language === undefined || (t.language || "") === language;
            if (t.tone !== tone || !langMatch) return t;
            return {
              ...t,
              ...(promptText !== undefined ? { promptText } : {}),
              ...(newTone !== undefined ? { tone: newTone } : {}),
              ...(newLanguage !== undefined ? { language: newLanguage } : {}),
            };
          });
          return { ...v, takes };
        });
      },
    ),
    exportVoicePackage: vi.fn(async (id: string, dest: string) => {
      state.exported.push({ id, dest });
    }),
    listLoras: vi.fn(async () => ({
      dir: "C:\\models\\LoRAs",
      items: [
        {
          id: "rock/rock_ar.safetensors",
          name: "摇滚 (AR)",
          fileName: "rock_ar.safetensors",
          path: "C:\\models\\LoRAs\\rock\\rock_ar.safetensors",
          role: "ar",
          family: "yue2",
          sizeBytes: 10240,
          updatedAt: "",
          pairGroup: "rock",
          trigger: "sks_rock",
        },
      ],
      pairs: [
        {
          group: "rock",
          name: "摇滚",
          trigger: "sks_rock",
          arPath: "C:\\models\\LoRAs\\rock\\rock_ar.safetensors",
          narPath: "C:\\models\\LoRAs\\rock\\rock_nar.safetensors",
          updatedAt: "",
        },
      ],
    })),
    importVoicePackage: vi.fn(async (_source: string, id?: string) => {
      const voiceId = id || "pkg_voice";
      state.voices.push({
        id: voiceId,
        displayName: "音色包角色",
        wavPath: `C:\\voices\\${voiceId}.wav`,
        promptText: "你好",
        tags: ["女声"],
        durationSec: 5,
        updatedAt: "",
        owned: true,
        takes: [{ language: "zh", tone: "平静", wavPath: `C:\\voices\\${voiceId}.wav`, promptText: "你好", primary: true, durationSec: 5 }],
      });
      return { id: voiceId, displayName: "音色包角色", takeCount: 1 };
    }),
    saveVoiceCard: vi.fn(async (input: { id?: string | null; displayName: string; tags: string[]; takes: { language?: string; source: string; tone: string; promptText: string }[] }) => {
      const targetId = input.id || "role_card";
      const existing = state.voices.find((v) => v.id === targetId);
      const addedTakes = input.takes.map((t, idx) => ({
        language: t.language || "",
        tone: t.tone,
        wavPath: t.source,
        promptText: t.promptText,
        primary: !existing && idx === 0,
        durationSec: 5,
      }));
      const entry = existing
        ? { ...existing, takes: [...(existing.takes ?? []), ...addedTakes] }
        : {
            id: targetId,
            displayName: input.displayName || targetId,
            wavPath: addedTakes[0]?.wavPath || "",
            promptText: addedTakes[0]?.promptText || "",
            tags: input.tags,
            durationSec: 5,
            updatedAt: "",
            owned: true,
            takes: addedTakes,
          };
      state.voices = [...state.voices.filter((v) => v.id !== entry.id), entry];
      return entry;
    }),
  },
}));

import { aiToolDescriptors, executeAiTool, openAiTools } from "./aiTools";
import { modelsForOperation } from "./modelDefaults";

const ttsHit = modelsForOperation("tts")[0];
const ttsPkg = ttsHit.packages[0];
const clonePkg = modelsForOperation("clone").find((family) => family.family === "index_tts2")!.packages[0];
const yue2Hit = modelsForOperation("music").find((family) => family.family === "yue2")!;
const yue2Pkg = yue2Hit.packages.find((pkg) => pkg.id === "yue2_main_q8_0")!;

beforeEach(() => {
  state.voices = [];
  state.files.clear();
  state.enqueued = [];
  state.tasks = [];
  state.installed = new Set<string>();
  state.modelDefaults = {};
  state.engineInstallRoot = "C:\\engines";
  state.activeVersionDir = "C:\\engines\\v0.9.2";
  state.engineBackend = "cuda";
  state.probeVersion = "v0.9.2";
  state.latestTag = "v0.9.2";
  state.serviceRunning = true;
  state.ai = {
    baseUrl: "",
    apiKey: "",
    model: "",
    providerMode: "auto",
    localModelId: "qwen2_5_3b_q4_k_m",
    localBackend: "auto",
    localIdleUnloadSec: 45,
  };
  state.localLlmInstalled = false;
});

describe("aiToolDescriptors", () => {
  it("名称唯一且 schema 合法", () => {
    const list = aiToolDescriptors();
    expect(new Set(list.map((t) => t.name)).size).toBe(list.length);
    for (const tool of list) {
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.description).toBe("string");
      for (const field of tool.inputSchema.required) {
        expect(tool.inputSchema.properties[field]).toBeDefined();
      }
    }
  });

  it("OpenAI tools 格式映射", () => {
    const tools = openAiTools() as { type: string; function: { name: string; parameters: unknown } }[];
    expect(tools.length).toBeGreaterThan(5);
    expect(tools[0].type).toBe("function");
    expect(tools[0].function.parameters).toEqual(aiToolDescriptors()[0].inputSchema);
  });
});

describe("executeAiTool", () => {
  it("未知工具返回错误", async () => {
    const r = await executeAiTool("nope", {});
    expect(r.ok).toBe(false);
    expect(r.error).toContain("未知工具");
  });

  it("submit_tts 缺少 text 报错", async () => {
    const r = await executeAiTool("submit_tts", {});
    expect(r.ok).toBe(false);
  });

  it("submit_tts 无已安装模型时提示下载", async () => {
    const r = await executeAiTool("submit_tts", { text: "你好" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("尚未下载");
  });

  it("submit_tts 成功进入队列并返回任务 id", async () => {
    state.installed.add(ttsPkg.id);
    const r = await executeAiTool("submit_tts", { text: "欢迎收听" });
    expect(r.ok).toBe(true);
    expect((r.value as { taskId: string }).taskId).toBe("task-1");
    expect(state.enqueued[0].kind).toBe("tts");
    expect(state.enqueued[0].snapshot.text).toBe("欢迎收听");
    expect(state.enqueued[0].snapshot.packageId).toBe(ttsPkg.id);
  });

  it("submit_tts 指定不存在的内置音色报错并列出可用音色", async () => {
    state.installed.add(ttsPkg.id);
    const r = await executeAiTool("submit_tts", { text: "hi", voice: "不存在" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("不支持音色");
  });

  it("submit_tts 能用 Qwen3 CustomVoice 的内置音色，list_models 会列出它们", async () => {
    const pkg = modelsForOperation("tts").flatMap((f) => f.packages).find((p) => p.id === "qwen3_tts_1_7b_customvoice_q8_0")!;
    state.installed.add(pkg.id);
    const listed = await executeAiTool("list_models", { operation: "tts" });
    const qwen = (listed.value as { family: string; defaultVoice?: string; builtinVoices?: { id: string; label: string }[] }[]).find((f) => f.family === "qwen3_tts")!;
    expect(qwen.defaultVoice).toBe("vivian");
    expect(qwen.builtinVoices).toHaveLength(9);
    expect((await executeAiTool("submit_tts", { text: "你好", model: pkg.id })).ok).toBe(true);
    expect((await executeAiTool("submit_tts", { text: "你好", model: pkg.id, voice: "Uncle_Fu" })).ok).toBe(true);
    expect(state.enqueued.map((t) => t.snapshot.voice)).toEqual(["vivian", "uncle_fu"]);
  });

  it("submit_tts 传 voiceId 时用音色库里的声音克隆", async () => {
    state.installed.add(clonePkg.id);
    state.voices = [{ id: "narrator", displayName: "旁白", wavPath: "C:\\voices\\narrator.wav", promptText: "你好", tags: [], durationSec: 5, updatedAt: "", owned: true }];
    const r = await executeAiTool("submit_tts", { text: "换个人来念", voiceId: "narrator", voiceTone: "温柔", language: "zh" });
    expect(r.ok).toBe(true);
    expect(state.enqueued[0].kind).toBe("tts");
    expect(state.enqueued[0].snapshot).toMatchObject({ mode: "tts", referenceSource: "library", sharedVoice: "narrator", sharedTake: "温柔", language: "zh", voice: "" });
    const bad = await executeAiTool("submit_tts", { text: "hi", voiceId: "没有这个" });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("不存在");
  });

  it("submit_tts 传 referenceAudio 时直接照录音克隆，并拒绝同时指定多种声音", async () => {
    state.installed.add(clonePkg.id);
    state.files.set("C:\\ref.wav", 1000);
    const r = await executeAiTool("submit_tts", { text: "换个人来念", referenceAudio: "C:\\ref.wav", referenceText: "参考台词" });
    expect(r.ok).toBe(true);
    expect(state.enqueued[0].snapshot).toMatchObject({ referenceSource: "temporary", referenceAudio: "C:\\ref.wav", referenceText: "参考台词", sharedVoice: "" });
    const missing = await executeAiTool("submit_tts", { text: "hi", referenceAudio: "C:\\none.wav", referenceText: "x" });
    expect(missing.ok).toBe(false);
    const both = await executeAiTool("submit_tts", { text: "hi", referenceAudio: "C:\\ref.wav", voiceId: "narrator" });
    expect(both.ok).toBe(false);
    expect(both.error).toContain("三选一");
  });

  it("submit_audio_align 用强制对齐模型时必须给出文本", async () => {
    const aligner = modelsForOperation("align").find((family) => family.family === "qwen3_forced_aligner")!;
    state.installed.add(aligner.packages[0].id);
    state.files.set("C:\\talk.wav", 1000);
    const missing = await executeAiTool("submit_audio_align", { filePath: "C:\\talk.wav", model: aligner.packages[0].id });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("knownText");
    const r = await executeAiTool("submit_audio_align", { filePath: "C:\\talk.wav", knownText: "你好", model: aligner.packages[0].id });
    expect(r.ok).toBe(true);
    expect(state.enqueued[0]).toMatchObject({ kind: "align", snapshot: { tool: "align", knownText: "你好" } });
  });

  it("README 写的 MCP 工具数量与实际一致", async () => {
    const { readFileSync } = await import("node:fs");
    const names = aiToolDescriptors().map((tool) => tool.name);
    const readme = readFileSync("README.md", "utf8");
    expect(readme).toContain(`全部 ${names.length} 个 MCP 工具`);
    for (const name of names) expect(readme).toContain(`\`${name}\``);
  });

  it("已移除无法在功能区生成历史中展示的 submit_clone 工具", async () => {
    const names = aiToolDescriptors().map((tool) => tool.name);
    expect(names).not.toContain("submit_clone");
    const r = await executeAiTool("submit_clone", { text: "hi", voiceId: "narrator" });
    expect(r.ok).toBe(false);
  });

  it("返回 YuE2 风格、结构与时长控制指南", async () => {
    const r = await executeAiTool("get_music_generation_guide", {
      model: "yue2",
      targetDurationSec: 70,
      styleGoal: "cute kawaii pop",
      language: "Mandarin",
    });
    expect(r.ok).toBe(true);
    const value = r.value as {
      supportsExactDurationSeconds: boolean;
      styleExample: string;
      durationControl: { suggestedEffectiveLyricLines: { min: number; max: number } };
    };
    expect(value.supportsExactDurationSeconds).toBe(false);
    expect(value.styleExample).toContain("cute kawaii pop");
    expect(value.durationControl.suggestedEffectiveLyricLines).toEqual({ min: 12, max: 16 });
  });

  it("submit_music 可显式选择 YuE2 并返回有效的时长提示", async () => {
    state.installed.add(yue2Pkg.id);
    const lyrics = `[Intro]\n醒来啦\n\n[Verse]\n第一行\n第二行\n第三行\n第四行\n\n[Pre-Chorus]\n第五行\n第六行\n\n[Chorus]\n第七行\n第八行\n第九行\n第十行\n\n[Bridge]\n第十一行\n第十二行\n\n[Outro]\n第十三行`;
    const r = await executeAiTool("submit_music", {
      model: "yue2",
      title: "可爱测试",
      prompt: "Mandarin, cute kawaii pop, cheerful, female vocal, glockenspiel, 128 BPM, polished production",
      lyrics,
      durationSec: 70,
      lengthPreset: "about_one_minute",
      seed: 42,
    });
    expect(r.ok).toBe(true);
    expect(state.enqueued[0].snapshot.family).toBe("yue2");
    expect(state.enqueued[0].snapshot.packageId).toBe(yue2Pkg.id);
    expect(state.enqueued[0].snapshot.seed).toBe("42");
    expect(state.enqueued[0].snapshot.duration).toBeUndefined();
    expect(state.enqueued[0].snapshot.requestedDurationSec).toBe(70);
    const value = r.value as { effectiveModel: string; durationControl: string; warnings: string[] };
    expect(value.effectiveModel).toBe("yue2");
    expect(value.durationControl).toBe("lyrics_structure");
    expect(value.warnings.join(" ")).toContain("不支持精确 durationSec");
  });

  it("音频工具先校验文件存在", async () => {
    const r = await executeAiTool("submit_transcription", { filePath: "C:\\missing.wav" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("不存在");
  });

  it("增强无模型时回退内置归一化入队", async () => {
    state.files.set("C:\\a.wav", 1024);
    const r = await executeAiTool("submit_audio_enhance", { filePath: "C:\\a.wav" });
    expect(r.ok).toBe(true);
    expect(state.enqueued[0].kind).toBe("enhance");
    expect(state.enqueued[0].snapshot.builtin).toBe(true);
  });

  it("get_task 查询队列中的任务", async () => {
    state.tasks.push({ id: "t9", kind: "asr", title: "转录", status: "completed", createdAt: "", snapshot: {}, textResult: "你好世界" });
    const r = await executeAiTool("get_task", { taskId: "t9" });
    expect(r.ok).toBe(true);
    expect((r.value as { textResult: string }).textResult).toBe("你好世界");
  });

  it("list_models 默认包含 design（声音设计）模型", async () => {
    const r = await executeAiTool("list_models", {});
    expect(r.ok).toBe(true);
    const list = r.value as { operation: string }[];
    expect(list.some((item) => item.operation === "design")).toBe(true);
  });

  it("add_voice 可添加带语种与标签的角色音色并通过 list_voices 查回", async () => {
    state.files.set("C:\\clips\\qianyu.wav", 4096);
    const addRes = await executeAiTool("add_voice", {
      filePath: "C:\\clips\\qianyu.wav",
      id: "qianyu",
      displayName: "陈千语",
      promptText: "你好，我是千语。",
      language: "中文",
      tone: "平静",
      tags: ["女声", "主角"],
    });
    expect(addRes.ok).toBe(true);
    const listed = await executeAiTool("list_voices", {});
    expect(listed.ok).toBe(true);
    const voices = listed.value as { id: string; name: string; languages: string[]; takes: { language: string; tone: string }[] }[];
    expect(voices).toHaveLength(1);
    expect(voices[0]).toMatchObject({ id: "qianyu", name: "陈千语", languages: ["zh"] });
    expect(voices[0].takes[0]).toMatchObject({ language: "zh", tone: "平静" });
  });

  it("save_voice_card 支持同一角色多国语种配音，且可通过 list_voices 查回各语种段", async () => {
    state.files.set("C:\\clips\\zh.wav", 4096);
    state.files.set("C:\\clips\\ja.wav", 4096);
    const created = await executeAiTool("save_voice_card", {
      displayName: "陈千语",
      tags: ["角色"],
      takes: [
        { filePath: "C:\\clips\\zh.wav", language: "zh", tone: "平静", promptText: "你好，我是千语。" },
        { filePath: "C:\\clips\\ja.wav", language: "ja", tone: "平静", promptText: "こんにちは、千語です。" },
      ],
    });
    expect(created.ok).toBe(true);
    const card = created.value as { id: string; languages: string[]; takes: unknown[] };
    expect(card.languages).toEqual(["zh", "ja"]);
    expect(card.takes).toHaveLength(2);
  });

  it("submit_voice_design 支持文字描述设计声音并配置自动入库", async () => {
    const designHit = modelsForOperation("design")[0];
    state.installed.add(designHit.packages[0].id);
    const r = await executeAiTool("submit_voice_design", {
      text: "你好，这是全新的角色声音。",
      voiceDescription: "清澈温暖的年轻女性声音，带一点笑意",
      language: "zh",
      saveAsVoice: { displayName: "新设计角色", language: "zh", tone: "平静", tags: ["设计音色"] },
    });
    expect(r.ok).toBe(true);
    expect(state.enqueued[0].kind).toBe("design");
    expect(state.enqueued[0].snapshot).toMatchObject({
      mode: "design",
      instruct: "清澈温暖的年轻女性声音，带一点笑意",
      text: "你好，这是全新的角色声音。",
    });
    expect((r.value as { willAutoSaveVoice: boolean }).willAutoSaveVoice).toBe(true);
  });

  it("update_voice（含 updateTake 原地编辑）、export_voice_card 与 delete_voice 正常维护音色库", async () => {
    state.exported.length = 0;
    state.files.set("C:\\clips\\a.wav", 1024);
    state.files.set("C:\\clips\\b.wav", 1024);
    await executeAiTool("save_voice_card", {
      displayName: "旧名",
      takes: [
        { filePath: "C:\\clips\\a.wav", language: "zh", tone: "平静", promptText: "你好" },
        { filePath: "C:\\clips\\b.wav", language: "ja", tone: "平静", promptText: "こんにちは" },
      ],
    });
    const upd = await executeAiTool("update_voice", {
      voiceId: "role_card",
      displayName: "新英雄",
      tags: ["男声"],
      updateTake: {
        language: "ja",
        tone: "平静",
        newTone: "温柔",
        promptText: "こんばんは",
      },
    });
    expect(upd.ok).toBe(true);
    expect((upd.value as { name: string; tags: string[] })).toMatchObject({ name: "新英雄", tags: ["男声"] });
    const jaTake = (upd.value as { takes: { language: string; tone: string; promptText: string }[] }).takes.find(
      (t) => t.language === "ja",
    );
    expect(jaTake).toMatchObject({ language: "ja", tone: "温柔", promptText: "こんばんは" });

    const expDefault = await executeAiTool("export_voice_card", { voiceId: "role_card" });
    expect(expDefault.ok).toBe(true);
    expect(expDefault.value).toMatchObject({
      voiceId: "role_card",
      displayName: "新英雄",
      outputPath: "C:\\results\\voices\\新英雄.adv",
      takeCount: 2,
    });

    const expCustom = await executeAiTool("export_voice_card", {
      voiceId: "role_card",
      outputPath: "D:\\share\\hero_pack",
    });
    expect(expCustom.ok).toBe(true);
    expect((expCustom.value as { outputPath: string }).outputPath).toBe("D:\\share\\hero_pack.adv");
    expect(state.exported).toEqual([
      { id: "role_card", dest: "C:\\results\\voices\\新英雄.adv" },
      { id: "role_card", dest: "D:\\share\\hero_pack.adv" },
    ]);

    const del = await executeAiTool("delete_voice", { voiceId: "role_card" });
    expect(del.ok).toBe(true);
    expect(state.voices).toHaveLength(0);
  });

  it("edit_music_score 支持 inspect / strip_chords / instrumentalize / compare / compile_events 全流程", async () => {
    const sampleAbc = `X:1
T:
M:4/4
L:1/32
Q:1/4=96
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:G
% verse
V: Vocal
"Gmaj7"B8d8"Am7"c8A8|
V: Ins
Z|
`;
    const inspected = await executeAiTool("edit_music_score", { action: "inspect", abc: sampleAbc });
    expect(inspected.ok).toBe(true);
    expect((inspected.value as { valid: boolean; report: { bpm: number; uniqueChords: string[] } })).toMatchObject({
      valid: true,
      report: { bpm: 96, uniqueChords: ["Gmaj7", "Am7"] },
    });

    const stripped = await executeAiTool("edit_music_score", {
      action: "strip_chords",
      abc: sampleAbc,
      savePath: "C:\\scores\\cover.abc",
    });
    expect(stripped.ok).toBe(true);
    const strippedAbc = (stripped.value as { abc: string; savedPath: string }).abc;
    expect(strippedAbc).not.toContain('"Gmaj7"');
    expect(state.textFiles.get("C:\\scores\\cover.abc")).toBe(strippedAbc);

    const compared = await executeAiTool("edit_music_score", {
      action: "compare",
      abc: sampleAbc,
      afterAbc: strippedAbc,
    });
    expect(compared.ok).toBe(true);
    expect((compared.value as { match: boolean }).match).toBe(true);

    const inst = await executeAiTool("edit_music_score", { action: "instrumentalize", abc: sampleAbc });
    expect(inst.ok).toBe(true);
    expect((inst.value as { transfer: { vocalNotesBefore: number; vocalNotesAfter: number; outputInsNotes: number } }).transfer).toMatchObject({
      vocalNotesBefore: 4,
      vocalNotesAfter: 0,
      outputInsNotes: 4,
    });

    const compiled = await executeAiTool("edit_music_score", {
      action: "compile_events",
      events: {
        bpm: 88,
        key: "C",
        bars: [{ meter: "4/4", key: "C", section: "intro" }],
        notes: [
          [0, 2, 60],
          [2, 2, 64],
        ],
        chords: [[0, "Cmaj7"]],
      },
    });
    expect(compiled.ok).toBe(true);
    expect((compiled.value as { abc: string }).abc).toContain('"Cmaj7"z32|');
  });

  it("submit_music 支持 YuE2 纯音乐两阶段移轨、stopAfter=abc 规划及自定义 ABC 校验，transcribe_music_score 支持 SheetSage2 转谱", async () => {
    state.installed.add("yue2_main_q8_0");
    state.installed.add("sheetsage2_orig");
    state.files.set("C:\\music\\orig.wav", 4096);

    const instRes = await executeAiTool("submit_music", {
      model: "yue2",
      prompt: "Instrumental, warm solo piano, lyrical, gentle, 88 BPM, major key, clean studio mix",
      instrumental: true,
      steps: 32,
    });
    expect(instRes.ok).toBe(true);
    expect((instRes.value as { instrumentalTransfer: boolean }).instrumentalTransfer).toBe(true);
    expect(state.enqueued[state.enqueued.length - 1].snapshot).toMatchObject({
      instrumental: true,
      instrumentalTransfer: true,
      steps: "32",
    });

    const badAbc = await executeAiTool("submit_music", {
      model: "yue2",
      prompt: "Jazz, piano, upright bass, 88 BPM, clean mix",
      abc: "X:1\nT:BadTitle\nM:4/4\nK:C\nCDEF|",
    });
    expect(badAbc.ok).toBe(false);
    expect(badAbc.error).toContain("原生方言");

    const planRes = await executeAiTool("submit_music", {
      model: "yue2",
      prompt: "English, warm piano pop, expressive female vocal, piano, bass, 92 BPM",
      lyrics: "[Verse]\nCity lights in the rain",
      stopAfter: "abc",
    });
    expect(planRes.ok).toBe(true);
    expect((planRes.value as { stopAfter: string }).stopAfter).toBe("abc");

    const trRes = await executeAiTool("transcribe_music_score", {
      filePath: "C:\\music\\orig.wav",
      stripChords: true,
    });
    expect(trRes.ok).toBe(true);
    expect(state.enqueued[state.enqueued.length - 1].snapshot).toMatchObject({
      tool: "score_transcribe",
      stripChords: true,
    });

    const loraList = await executeAiTool("list_loras", {});
    expect(loraList.ok).toBe(true);
    expect((loraList.value as { pairs: { name: string }[] }).pairs[0].name).toBe("摇滚");

    state.files.set("C:\\models\\LoRAs\\rock\\rock_ar.safetensors", 2048);
    state.files.set("C:\\models\\LoRAs\\rock\\rock_nar.safetensors", 2048);
    const loraMusic = await executeAiTool("submit_music", {
      model: "yue2",
      prompt: "sks_rock, Mandarin rock, energetic vocal, electric guitar, 128 BPM",
      lyrics: "[Verse]\n点亮夜空",
      arLora: "C:\\models\\LoRAs\\rock\\rock_ar.safetensors",
      arLoraScale: 0.9,
      narLora: "C:\\models\\LoRAs\\rock\\rock_nar.safetensors",
      narLoraScale: 1.0,
    });
    expect(loraMusic.ok).toBe(true);
    expect(state.enqueued[state.enqueued.length - 1].snapshot).toMatchObject({
      arLora: "C:\\models\\LoRAs\\rock\\rock_ar.safetensors",
      arLoraScale: "0.9",
      narLora: "C:\\models\\LoRAs\\rock\\rock_nar.safetensors",
      narLoraScale: "1",
    });

    state.installed.add("stable_audio_3_small_sfx_q8_0");
    const sfxRes = await executeAiTool("submit_sfx", {
      title: "打雷音效",
      prompt: "Loud thunderclap with heavy rain",
      durationSec: 6,
      seed: 12,
    });
    expect(sfxRes.ok).toBe(true);
    expect(sfxRes.value).toMatchObject({
      effectiveModel: "stable_audio",
      effectivePackage: "stable_audio_3_small_sfx_q8_0",
    });
    expect(state.enqueued[state.enqueued.length - 1]).toMatchObject({
      kind: "sfx",
      snapshot: expect.objectContaining({
        packageId: "stable_audio_3_small_sfx_q8_0",
        prompt: "Loud thunderclap with heavy rain",
        duration: "6",
        seed: "12",
      }),
    });
  });

  it("download_model 支持按 packageId/family 入队下载，已安装时直接返回 completed，并在 get_task 暴露下载进度", async () => {
    const queued = await executeAiTool("download_model", { model: "stable_audio_3_small_sfx_q8_0" });
    expect(queued.ok).toBe(true);
    expect(queued.value).toMatchObject({
      alreadyInstalled: false,
      packageId: "stable_audio_3_small_sfx_q8_0",
      family: "stable_audio",
      status: "queued",
    });
    expect(state.enqueued[state.enqueued.length - 1]).toMatchObject({
      kind: "download",
      snapshot: expect.objectContaining({ packageId: "stable_audio_3_small_sfx_q8_0" }),
    });

    const byFamily = await executeAiTool("download_model", { model: "controlfoley" });
    expect(byFamily.ok).toBe(true);
    expect(byFamily.value).toMatchObject({
      alreadyInstalled: false,
      family: "controlfoley",
      packageId: "controlfoley_large_44k_q8_0",
    });

    state.installed.add("stable_audio_3_small_sfx_q8_0");
    const already = await executeAiTool("download_model", { model: "stable_audio_3_small_sfx_q8_0" });
    expect(already.ok).toBe(true);
    expect(already.value).toMatchObject({
      alreadyInstalled: true,
      status: "completed",
      packageId: "stable_audio_3_small_sfx_q8_0",
    });

    state.tasks.push({
      id: "dl-1",
      kind: "download",
      title: "下载 Stable Audio 3 Small SFX",
      status: "running",
      createdAt: "",
      snapshot: {},
      downloadMessage: "正在下载 stable-audio-3-small-sfx-q8_0.gguf",
      downloadPercent: 42.5,
    });
    const polled = await executeAiTool("get_task", { taskId: "dl-1" });
    expect(polled.ok).toBe(true);
    expect(polled.value).toMatchObject({
      downloadMessage: "正在下载 stable-audio-3-small-sfx-q8_0.gguf",
      downloadPercent: 42.5,
    });
  });

  it("get_engine_status 支持查看本地引擎详情并在 checkUpdate=true 时检查 GitHub 更新", async () => {
    state.latestTag = "v0.9.5";
    const res = await executeAiTool("get_engine_status", { checkUpdate: true });
    expect(res.ok).toBe(true);
    expect(res.value).toMatchObject({
      installed: true,
      activeVersionDir: "C:\\engines\\v0.9.2",
      hardware: { recommendedBackend: "cuda" },
      localEngines: [
        expect.objectContaining({ path: "C:\\engines\\v0.9.2", active: true }),
      ],
      latestRelease: {
        tag: "v0.9.5",
        backend: "cuda",
        upToDate: false,
        recommendedAsset: expect.objectContaining({
          url: "https://example.com/v0.9.5/cuda.zip",
          variant: "cuda",
        }),
      },
    });
  });

  it("update_engine 同版本默认跳过下载，发现新版时入队，存在活跃任务时拒绝并发更新", async () => {
    const upToDate = await executeAiTool("update_engine", {});
    expect(upToDate.ok).toBe(true);
    expect(upToDate.value).toMatchObject({ upToDate: true, status: "completed", tag: "v0.9.2" });

    state.latestTag = "v0.9.5";
    const queued = await executeAiTool("update_engine", {});
    expect(queued.ok).toBe(true);
    expect(queued.value).toMatchObject({
      upToDate: false,
      tag: "v0.9.5",
      backend: "cuda",
      destDir: "C:\\engines\\v0.9.5-cuda",
      status: "queued",
    });
    expect(state.enqueued[state.enqueued.length - 1]).toMatchObject({
      kind: "engine",
      snapshot: {
        url: "https://example.com/v0.9.5/cuda.zip",
        dest: "C:\\engines\\v0.9.5-cuda",
      },
    });

    state.tasks.push({
      id: "busy-tts",
      kind: "tts",
      title: "正在生成语音",
      status: "running",
      createdAt: "",
      snapshot: {},
    });
    const blocked = await executeAiTool("update_engine", {});
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("正在进行");
  });

  it("update_engine 当 settings.engine.backend 为 auto 时按 hardware.recommendedBackend 选择 CUDA 资产而不是回落成 CPU", async () => {
    state.engineBackend = "auto";
    state.latestTag = "v0.9.8";
    const queued = await executeAiTool("update_engine", {});
    expect(queued.ok).toBe(true);
    expect(queued.value).toMatchObject({
      upToDate: false,
      tag: "v0.9.8",
      backend: "cuda",
      asset: expect.objectContaining({ variant: "cuda" }),
    });
  });

  it("manage_engine 支持启停服务、释放显存、切换与删除引擎目录，并在有活跃任务时禁止切换", async () => {
    const stopped = await executeAiTool("manage_engine", { action: "stop_service" });
    expect(stopped.ok).toBe(true);
    expect(stopped.value).toMatchObject({ action: "stop_service", service: { healthy: false } });

    const started = await executeAiTool("manage_engine", { action: "start_service" });
    expect(started.ok).toBe(true);
    expect(started.value).toMatchObject({ action: "start_service", service: { healthy: true } });

    const restarted = await executeAiTool("manage_engine", { action: "restart_service" });
    expect(restarted.ok).toBe(true);
    expect(restarted.value).toMatchObject({ action: "restart_service", service: { healthy: true } });

    const unloaded = await executeAiTool("manage_engine", { action: "unload_models" });
    expect(unloaded.ok).toBe(true);
    expect(unloaded.value).toMatchObject({ action: "unload_models", unloaded: true });

    const switched = await executeAiTool("manage_engine", { action: "switch_version", dir: "C:\\engines\\v0.9.5" });
    expect(switched.ok).toBe(true);
    expect(switched.value).toMatchObject({ action: "switch_version", activeVersionDir: "C:\\engines\\v0.9.5" });

    state.tasks.push({ id: "running-1", kind: "music", title: "生成中", status: "running", createdAt: "", snapshot: {} });
    const blocked = await executeAiTool("manage_engine", { action: "switch_version", dir: "C:\\engines\\v0.9.2" });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("再切换引擎");
  });

  it("get_default_models 与 set_default_model 支持读取、按 packageId/family 设置及恢复自动选择", async () => {
    const setExact = await executeAiTool("set_default_model", {
      operation: "sfx",
      model: "stable_audio_3_small_sfx_q8_0",
    });
    expect(setExact.ok).toBe(true);
    expect(setExact.value).toMatchObject({
      operation: "sfx",
      defaultPackageId: "stable_audio_3_small_sfx_q8_0",
      mode: "pinned",
      installed: false,
    });
    expect(state.modelDefaults.sfx).toBe("stable_audio_3_small_sfx_q8_0");

    state.installed.add(yue2Pkg.id);
    const setFamily = await executeAiTool("set_default_model", {
      operation: "music",
      model: "yue2",
    });
    expect(setFamily.ok).toBe(true);
    expect(setFamily.value).toMatchObject({
      operation: "music",
      family: "yue2",
      defaultPackageId: yue2Pkg.id,
      mode: "pinned",
      installed: true,
    });

    const fetched = await executeAiTool("get_default_models", { operation: "sfx" });
    expect(fetched.ok).toBe(true);
    expect(fetched.value).toEqual([
      expect.objectContaining({
        operation: "sfx",
        defaultPackageId: "stable_audio_3_small_sfx_q8_0",
        mode: "pinned",
        configuredInstalled: false,
      }),
    ]);

    const invalid = await executeAiTool("set_default_model", { operation: "sfx", model: "nonexistent_pkg" });
    expect(invalid.ok).toBe(false);

    const reset = await executeAiTool("set_default_model", { operation: "sfx", reset: true });
    expect(reset.ok).toBe(true);
    expect(reset.value).toMatchObject({ operation: "sfx", defaultPackageId: null, mode: "auto" });
    expect(state.modelDefaults.sfx).toBe("");
  });

  it("get_local_llm_status 与 setup_local_llm 支持查看、入队安装与切换免费本地模型", async () => {
    const before = await executeAiTool("get_local_llm_status", {});
    expect(before.ok).toBe(true);
    expect(before.value).toMatchObject({
      ready: false,
      providerMode: "auto",
      localModelId: "qwen2_5_3b_q4_k_m",
    });

    const install = await executeAiTool("setup_local_llm", { action: "install" });
    expect(install.ok).toBe(true);
    expect(install.value).toMatchObject({
      alreadyInstalled: false,
      model: "qwen2_5_3b_q4_k_m",
      status: "queued",
    });

    state.localLlmInstalled = true;
    const ready = await executeAiTool("setup_local_llm", { action: "install", providerMode: "local" });
    expect(ready.ok).toBe(true);
    expect(ready.value).toMatchObject({ alreadyInstalled: true, status: "completed" });
    expect(state.ai.providerMode).toBe("local");

    const released = await executeAiTool("setup_local_llm", { action: "release" });
    expect(released.ok).toBe(true);
    expect(released.value).toMatchObject({ action: "release", released: true });
  });
});
