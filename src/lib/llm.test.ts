import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiSettings, LocalLlmEndpoint, LocalLlmStatus, Settings } from "./types";

const state = vi.hoisted(() => ({
  localStatus: {
    ready: false,
    runtimeInstalled: false,
    runtimeDir: "C:\\engines\\_llama_server",
    serverExe: "",
    runtimeVersion: "",
    running: false,
    healthy: false,
    port: null,
    pid: null,
    activeModelId: "qwen2_5_3b_q4_k_m",
    activeModelPath: "",
    backend: "cuda",
    presets: [],
    lastError: null,
  } as LocalLlmStatus,
  endpoint: {
    baseUrl: "http://127.0.0.1:18090/v1",
    apiKey: "",
    model: "qwen2_5_3b_q4_k_m",
    port: 18090,
    pid: 9999,
    backend: "cuda",
  } as LocalLlmEndpoint,
}));

vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  native: {
    localLlmStatus: vi.fn(async () => state.localStatus),
    ensureLocalLlmRunning: vi.fn(async () => state.endpoint),
  },
}));

import { aiChatReady, aiExternalReady, isLocalBaseUrl, resolveEffectiveAi } from "./llm";

const baseSettings = (ai: Partial<AiSettings> = {}): Settings => ({
  schemaVersion: 2,
  autoStart: false,
  silentStart: false,
  closeToTray: true,
  notifyOnComplete: true,
  preferChinaMirror: true,
  lastPage: "speech",
  lastSpeechMode: "tts",
  lastAudioTool: "asr",
  closeHintShown: true,
  modelDefaults: {},
  window: { x: null, y: null, width: 1180, height: 812, maximized: false },
  engine: { installRoot: "", activeVersionDir: "", backend: "auto", lastCheckAt: null, lastCheckTag: null, lastCheckError: null },
  paths: { modelsRoot: "C:\\models", resultsDir: "C:\\results", voiceDir: "C:\\voices" },
  runtime: { autoStartService: true, idleUnload: "immediate", port: 18080, host: "127.0.0.1", device: 0, threads: 4, maxLoadedModels: 1, lazyLoad: true },
  mcp: { enabled: true, port: 8788, host: "127.0.0.1", accessToken: "" },
  ai: {
    baseUrl: "",
    apiKey: "",
    model: "",
    maxContextTokens: 32768,
    maxOutputTokens: 4096,
    vision: false,
    toolsEnabled: true,
    thinkingDisplay: "collapsed",
    reasoningLevel: "none",
    reasoningParam: "effort",
    ...ai,
  },
});

beforeEach(() => {
  state.localStatus = { ...state.localStatus, ready: false, runtimeInstalled: false };
});

describe("llm helpers", () => {
  it("recognizes localhost endpoints without requiring an API key", () => {
    expect(isLocalBaseUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLocalBaseUrl("http://localhost:1234/v1")).toBe(true);
    expect(isLocalBaseUrl("https://api.openai.com/v1")).toBe(false);

    expect(aiExternalReady(baseSettings({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", model: "qwen2.5:3b" }).ai)).toBe(true);
    expect(aiExternalReady(baseSettings({ baseUrl: "https://api.openai.com/v1", apiKey: "", model: "gpt-4o" }).ai)).toBe(false);
    expect(aiExternalReady(baseSettings({ baseUrl: "https://api.openai.com/v1", apiKey: "sk-123", model: "gpt-4o" }).ai)).toBe(true);
  });

  it("routes automatically to the built-in local llama-server when external AI is absent or providerMode=local", async () => {
    state.localStatus.ready = true;
    expect(aiChatReady(baseSettings().ai, true)).toBe(true);
    const autoResolved = await resolveEffectiveAi(baseSettings());
    expect(autoResolved.baseUrl).toBe("http://127.0.0.1:18090/v1");
    expect(autoResolved.model).toBe("qwen2_5_3b_q4_k_m");
    expect(autoResolved.reasoningLevel).toBe("none");

    const forcedLocal = await resolveEffectiveAi(
      baseSettings({ baseUrl: "https://api.openai.com/v1", apiKey: "sk-123", model: "gpt-4o", providerMode: "local" }),
    );
    expect(forcedLocal.baseUrl).toBe("http://127.0.0.1:18090/v1");

    const keptExternal = await resolveEffectiveAi(
      baseSettings({ baseUrl: "https://api.openai.com/v1", apiKey: "sk-123", model: "gpt-4o", providerMode: "auto" }),
    );
    expect(keptExternal.baseUrl).toBe("https://api.openai.com/v1");
    expect(keptExternal.model).toBe("gpt-4o");
  });

  it("throws ai_not_configured when neither external nor built-in local model is ready", async () => {
    await expect(resolveEffectiveAi(baseSettings())).rejects.toThrow("本地模型");
  });
});
