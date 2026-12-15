/**
 * 浏览器直接打开 Vite 页面（无 Tauri 宿主）时的开发预览：
 * 注入 __TAURI_INTERNALS__ 假 IPC，让 UI 在纯浏览器中可渲染、可截图调样式。
 * 仅在 window 缺少宿主对象时激活，打包到桌面端不受影响。
 */

import type { McpTunnelStatus } from "@/lib/types";

const FAKE_SETTINGS = {
  schemaVersion: 2,
  autoStart: false,
  silentStart: false,
  closeToTray: true,
  notifyOnComplete: true,
  lastPage: "davinci",
  lastSpeechMode: "tts",
  lastAudioTool: "asr",
  closeHintShown: true,
  preferChinaMirror: true,
  configWarning: null,
  modelDefaults: {},
  window: { x: null, y: null, width: 1180, height: 812, maximized: false },
  engine: { installRoot: "C:\\ProgramData\\AudioDesk\\engines", activeVersionDir: "", backend: "auto", lastCheckAt: null, lastCheckTag: null, lastCheckError: null },
  paths: { modelsRoot: "E:\\audio.cpp\\models", resultsDir: "C:\\Users\\demo\\Music\\AudioDesk", voiceDir: "C:\\Users\\demo\\AppData\\Local\\AudioDesk\\voices" },
  runtime: { autoStartService: true, idleUnload: "immediate", port: 18080, host: "127.0.0.1", device: 0, threads: 4, maxLoadedModels: 1, lazyLoad: true },
  ai: { baseUrl: "", apiKey: "", model: "", maxContextTokens: 32768, maxOutputTokens: 4096, vision: false, thinkingDisplay: "collapsed", reasoningLevel: "none", reasoningParam: "effort" },
  mcp: { enabled: false, port: 9340, host: "127.0.0.1", accessToken: "" },
};

const FAKE_TIMELINE = {
  ok: true,
  name: "Timeline 1",
  projectName: "演示工程",
  fps: 24,
  startFrame: 0,
  endFrame: 2400,
  audioTracks: [
    {
      index: 1,
      name: "音频 1",
      clips: [
        { name: "采访片段_A01.wav", path: "E:\\Media\\interview_A01.wav", start: 0, clipEnd: 1248, leftOffset: 24 },
        { name: "环境音.mp3", path: "E:\\Media\\ambience.mp3", start: 600, clipEnd: 1800, leftOffset: 0 },
      ],
    },
    { index: 2, name: "音频 2", clips: [{ name: "旁白配音.wav", path: "E:\\Media\\narration.wav", start: 96, clipEnd: 960, leftOffset: 0 }] },
  ],
};

/** 预览环境的音色库：可变数组，保存音色卡后界面能立刻反映出来。 */
let previewVoices: {
  id: string; displayName: string; wavPath: string; promptText: string; tags: string[];
  durationSec: number; updatedAt: string; owned: boolean;
  takes: { tone: string; wavPath: string; promptText: string; primary: boolean; durationSec: number }[];
}[] = [
          {
            id: "hero_man", displayName: "旁白男声", wavPath: "C:\\voices\\hero_man.wav",
            promptText: "我回来了", tags: ["男声", "旁白"], durationSec: 8.4,
            updatedAt: "2025-10-24T14:53:00+08:00", owned: true,
            takes: [
              { tone: "平静", wavPath: "C:\\voices\\hero_man.wav", promptText: "我回来了", primary: true, durationSec: 8.4 },
              { tone: "生气", wavPath: "C:\\voices\\takes\\hero_man\\02.wav", promptText: "滚开", primary: false, durationSec: 6.1 },
              { tone: "温柔", wavPath: "C:\\voices\\takes\\hero_man\\03.wav", promptText: "别怕", primary: false, durationSec: 5.3 },
            ],
          },
          {
            id: "narrator_female", displayName: "纪录片女声", wavPath: "C:\\voices\\narrator_female.wav",
            promptText: "在辽阔的草原上", tags: ["女声"], durationSec: 10.2,
            updatedAt: "2025-10-23T10:12:00+08:00", owned: true,
            takes: [{ tone: "平静", wavPath: "C:\\voices\\narrator_female.wav", promptText: "在辽阔的草原上", primary: true, durationSec: 10.2 }],
          },
];

let previewTunnel: McpTunnelStatus = { phase: "stopped", url: null, error: null, downloadedBytes: 0, totalBytes: null };
const previewListeners = new Map<number, { event: string; handler: number }>();
let nextListener = 1;

function emitPreviewEvent(event: string, payload: unknown) {
  const w = window as unknown as Record<string, unknown>;
  for (const [id, listener] of previewListeners) {
    if (listener.event === event) {
      const callback = w[`_${listener.handler}`];
      if (typeof callback === "function") callback({ event, id, payload });
    }
  }
}

function mockInvoke(cmd: string, args?: Record<string, unknown>): unknown {
  switch (cmd) {
    case "get_settings":
      return FAKE_SETTINGS;
    case "import_voice":
      return { id: "mock_new", displayName: "新音色", wavPath: "C:\voices\mock_new.wav", promptText: (args as { prompt?: string })?.prompt ?? "",
        tags: [], durationSec: 6, updatedAt: new Date().toISOString(), owned: true, takes: [] };
    case "add_voice_take":
      return { tone: (args as { tone?: string })?.tone ?? "平静", wavPath: "C:\voices\mock.wav",
        promptText: (args as { promptText?: string })?.promptText ?? "", primary: false, durationSec: 5 };
    case "update_voice_meta":
    case "update_voice_prompt":
      return null;
    case "save_settings": {
      const settings = (args as { settings: typeof FAKE_SETTINGS }).settings;
      const mcpChanged = JSON.stringify(FAKE_SETTINGS.mcp) !== JSON.stringify(settings.mcp);
      Object.assign(FAKE_SETTINGS, settings);
      if (mcpChanged) {
        previewTunnel = { phase: "stopped", url: null, error: null, downloadedBytes: 0, totalBytes: null };
        emitPreviewEvent("mcp-tunnel-status", previewTunnel);
        emitPreviewEvent("mcp-status", { running: settings.mcp.enabled, port: settings.mcp.port, host: settings.mcp.host, error: null });
      }
      return settings;
    }
    case "mcp_status":
      return { running: FAKE_SETTINGS.mcp.enabled, port: FAKE_SETTINGS.mcp.port, host: FAKE_SETTINGS.mcp.host, error: null, lanIp: "192.168.1.100" };
    case "mcp_tunnel_status":
      return previewTunnel;
    case "mcp_tunnel_start":
      if (!FAKE_SETTINGS.mcp.enabled) throw new Error("请先开启 MCP 服务");
      previewTunnel = { phase: "starting", url: null, error: null, downloadedBytes: 0, totalBytes: null };
      emitPreviewEvent("mcp-tunnel-status", previewTunnel);
      window.setTimeout(() => {
        if (previewTunnel.phase !== "starting") return;
        previewTunnel = { ...previewTunnel, phase: "running", url: `https://preview-example.trycloudflare.com/mcp/${crypto.randomUUID().replaceAll("-", "")}` };
        emitPreviewEvent("mcp-tunnel-status", previewTunnel);
      }, 1200);
      return previewTunnel;
    case "mcp_tunnel_stop":
      previewTunnel = { phase: "stopped", url: null, error: null, downloadedBytes: 0, totalBytes: null };
      emitPreviewEvent("mcp-tunnel-status", previewTunnel);
      return previewTunnel;
    case "get_service_status":
      return { lifecycle: "stopped", healthy: false, pid: null, port: 18080, host: "127.0.0.1", backend: "", loadedModels: 0, uiManagement: false, owned: false, version: "", lastError: null, logPath: "" };
    case "resolve_ping":
      return { ok: true, version: "21.0.4.5", scriptVersion: 4, scriptCurrent: 4 };
    case "resolve_call":
      return (args as { func?: string })?.func === "GetTimelineInfo" ? FAKE_TIMELINE : { ok: true };
    case "file_size": {
      // 预览里只让音频"存在"，模型目录一律按未安装处理，这样下载/导入入口才看得见
      const path = String((args as { path?: string })?.path ?? "");
      return /\.(wav|mp3|flac)$/i.test(path) ? 123456 : null;
    }
    // 预览环境固定返回一个占位音频，好让「选择音频 → 试听 / 自动转录」整条链路可点。
    case "pick_file":
      return "E:\\Media\\sample-voice.wav";
    // 「导入本地模型」在浏览器里用一个假目录跑通：文件名对应模型目录里真实存在的包
    case "pick_folder":
      return "E:\\Downloads\\Kokoro-82M-GGUF";
    case "pick_files":
      return ["E:\\Downloads\\Kokoro-82M-GGUF\\kokoro-82m-q8_0.gguf"];
    case "scan_dir_tree":
      return [
        { path: "E:\\Downloads\\Kokoro-82M-GGUF\\kokoro-82m-q8_0.gguf", rel: "kokoro-82m-q8_0.gguf", name: "kokoro-82m-q8_0.gguf", size: 92_400_000 },
        { path: "E:\\Downloads\\Kokoro-82M-GGUF\\kokoro-82m-bf16.gguf", rel: "kokoro-82m-bf16.gguf", name: "kokoro-82m-bf16.gguf", size: 168_200_000 },
        // 对不上 catalog 的微调模型：预览里用来展示「登记成新的本地模型」
        { path: "E:\\Downloads\\Kokoro-82M-GGUF\\my-kokoro-finetune-f16.gguf", rel: "my-kokoro-finetune-f16.gguf", name: "my-kokoro-finetune-f16.gguf", size: 204_800_000 },
      ];
    case "import_model_files": {
      const files = (args as { files?: { dest: string }[] })?.files ?? [];
      return { copied: files.length, bytes: 92_400_000 };
    }
    // 「导入微调模型」在浏览器里假装认出了家族，好让识别卡片有内容
    case "inspect_gguf":
      return { family: "bs_roformer", precision: "f16", sourceFormat: ".safetensors", name: "my-finetune", tensors: 675, version: 3, specVersion: 1 };
    case "path_exists":
      return false;
    case "read_text":
      return "";
    case "save_voice_card": {
      // 预览环境里把新建/补充都落到内存，好让界面上的音色库立刻能反映结果
      const input = args as {
        id?: string | null;
        displayName?: string;
        tags?: string[];
        takes?: { source: string; tone: string; promptText: string }[];
      };
      const takes = (input.takes ?? []).map((take, index) => ({
        tone: take.tone,
        wavPath: take.source,
        promptText: take.promptText,
        primary: index === 0,
        durationSec: 6.5,
      }));
      const existing = input.id ? previewVoices.find((voice) => voice.id === input.id) : undefined;
      if (existing) {
        // 补充语气：保留代表段，只追加新语气
        const added = takes.filter((take) => !existing.takes.some((t) => t.tone === take.tone));
        existing.takes = [...existing.takes, ...added.map((take) => ({ ...take, primary: false }))];
        return { ...existing, takes: [...existing.takes] };
      }
      const id = `voice_${Math.random().toString(16).slice(2, 10)}`;
      const created = {
        id,
        displayName: input.displayName || id,
        wavPath: takes[0]?.wavPath ?? "",
        promptText: takes[0]?.promptText ?? "",
        tags: input.tags ?? [],
        durationSec: 6.5,
        updatedAt: new Date().toISOString(),
        owned: true,
        takes,
      };
      previewVoices = [created, ...previewVoices];
      return created;
    }
    case "list_voices":
      return { warning: null, voices: previewVoices };
    case "autostart_status":
      return { enabled: false, command: "" };
    case "get_engine_logs":
      return [];
    case "diagnostics_enabled":
      return false;
    case "get_app_info":
      return { name: "AudioDesk", version: "0.1.0", paths: { engines_root: "C:\\ProgramData\\AudioDesk\\engines", models_root: "E:\\audio.cpp\\models", results_dir: "C:\\Users\\demo\\Music\\AudioDesk", voices_dir: "C:\\Users\\demo\\AppData\\Local\\AudioDesk\\voices", downloads_dir: "C:\\Users\\demo\\AppData\\Local\\AudioDesk\\downloads", config_file: "C:\\Users\\demo\\AppData\\Local\\AudioDesk\\config.json" } };
    case "hardware_info":
      return { recommendedBackend: "cuda", gpus: [{ name: "NVIDIA GeForce RTX 4090 (预览)", vramBytes: 24576 * 1024 * 1024 }], cudaDriver: "570.00 (预览)", cpuModel: "Demo CPU", logicalCores: 16, ramBytes: 64 * 1024 * 1024 * 1024 };
    case "resource_sample":
      return { appRssBytes: 128 * 1024 * 1024, engineRssBytes: null, enginePid: null, gpuMemoryUsedBytes: null, gpuName: null, gpuMemoryScope: null, gpuProcessBytes: null, gpuNote: null };
    case "probe_engine":
      return { path: "C:\\ProgramData\\AudioDesk\\engines\\demo", server_exe: "audiocpp_server.exe", version: "v0.9.2 (预览)", hasUiManagement: true, hasModelManagerCli: false, hasModelSpecs: true, helpExcerpt: "" };
    case "list_local_engines":
      return [];
    case "start_service":
    case "stop_service":
    case "restart_service":
      return { lifecycle: "stopped", healthy: false, pid: null, port: 18080, host: "127.0.0.1", backend: "", loadedModels: 0, uiManagement: false, owned: false, version: "", lastError: null, logPath: "" };
    default:
      if (cmd.startsWith("plugin:event|")) return handleEventPlugin(cmd, args);
      // 浏览器预览下没法弹系统文件框，直接返回一条假路径，方便截图验证后续界面
      if (cmd.startsWith("plugin:dialog|open")) return "E:\Media\ref_take.wav";
      if (cmd.startsWith("plugin:dialog|save")) return "E:\Media\out.wav";
      return null;
  }
}

/** 浏览器预览中的 IPC 事件，只修改内存，不启动原生服务或隧道。 */
function handleEventPlugin(cmd: string, args?: Record<string, unknown>): unknown {
  if (cmd === "plugin:event|listen") {
    const id = nextListener++;
    previewListeners.set(id, { event: String(args?.event), handler: Number(args?.handler) });
    return id;
  }
  if (cmd === "plugin:event|unlisten") previewListeners.delete(Number(args?.eventId));
  return null;
}

export function setupDevPreview() {
  const w = window as unknown as Record<string, unknown>;
  if (w.__TAURI_INTERNALS__) return;
  const logCalls = new URLSearchParams(location.search).has("__trace");
  w.__TAURI_INTERNALS__ = {
    invoke: (cmd: string, args?: Record<string, unknown>) => {
      try {
        const value = mockInvoke(cmd, args);
        if (logCalls) console.info("[dev-preview]", cmd, "->", JSON.stringify(value)?.slice(0, 100));
        return Promise.resolve(value);
      } catch (err) {
        console.error("[dev-preview] invoke 抛错:", cmd, err);
        return Promise.reject(err);
      }
    },
    transformCallback: (cb: (payload: unknown) => void) => {
      const id = Math.floor(Math.random() * 1e6);
      w[`_${id}`] = cb;
      return id;
    },
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" }, currentWebviewLabel: "main" },
    // @tauri-apps/api 的 convertFileSrc 依赖这个钩子；浏览器预览下把路径转成 blob 无关的占位 URL。
    convertFileSrc: (path: string) => `http://127.0.0.1:0/${encodeURIComponent(path)}`,
  };
  // @tauri-apps/api 的 event.unlisten 会读这个全局对象，缺省时会在浏览器预览里抛错
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  console.info("[dev-preview] Tauri IPC mock 已启用（浏览器预览模式）");
}
