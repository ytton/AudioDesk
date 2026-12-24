/**
 * 浏览器直接打开 Vite 页面（无 Tauri 宿主）时的开发预览：
 * 注入 __TAURI_INTERNALS__ 假 IPC，让 UI 在纯浏览器中可渲染、可截图调样式。
 * 仅在 window 缺少宿主对象时激活，打包到桌面端不受影响。
 */

import { deleteHistory, loadHistory, saveHistory } from "@/lib/db";
import type { AppTask, McpTunnelStatus } from "@/lib/types";

const FAKE_SETTINGS = {
  schemaVersion: 2,
  autoStart: false,
  silentStart: false,
  closeToTray: true,
  notifyOnComplete: true,
  lastPage: "home",
  lastSpeechMode: "tts",
  lastAudioTool: "asr",
  closeHintShown: true,
  preferChinaMirror: true,
  configWarning: null,
  modelDefaults: {},
  window: { x: null, y: null, width: 1280, height: 840, maximized: false },
  engine: { installRoot: "C:\\ProgramData\\AudioDesk\\engines", activeVersionDir: "C:\\ProgramData\\AudioDesk\\engines\\demo", backend: "auto", lastCheckAt: null, lastCheckTag: null, lastCheckError: null },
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

/** 按路径稳定生成一段有起伏的声音，波形、试听、播放条在浏览器里都能真的跑起来。 */
const previewAudio = new Map<string, string>();
function previewWav(path: string) {
  const cached = previewAudio.get(path);
  if (cached) return cached;
  let seed = [...path].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 7);
  const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const rate = 8000;
  const count = Math.round(rate * (4 + random() * 14));
  const bytes = new DataView(new ArrayBuffer(44 + count * 2));
  const word = (at: number, text: string) => [...text].forEach((char, index) => bytes.setUint8(at + index, char.charCodeAt(0)));
  word(0, "RIFF"); bytes.setUint32(4, 36 + count * 2, true); word(8, "WAVEfmt ");
  bytes.setUint32(16, 16, true); bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true);
  bytes.setUint32(24, rate, true); bytes.setUint32(28, rate * 2, true); bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true);
  word(36, "data"); bytes.setUint32(40, count * 2, true);
  let gain = 0;
  let target = 0.5;
  const tone = 130 + random() * 120;
  for (let i = 0; i < count; i += 1) {
    if (i % 1200 === 0) target = random() < 0.18 ? 0.02 : 0.15 + random() * 0.75;
    gain += (target - gain) * 0.002;
    bytes.setInt16(44 + i * 2, Math.sin((i / rate) * Math.PI * 2 * tone) * gain * 9000, true);
  }
  const url = URL.createObjectURL(new Blob([bytes.buffer as ArrayBuffer], { type: "audio/wav" }));
  previewAudio.set(path, url);
  return url;
}

const HOUR = 3_600_000;
function previewTasks(): AppTask[] {
  const dir = "C:\\Users\\demo\\Music\\AudioDesk";
  const at = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
  const audio = (id: string, name = "audio.wav") => ({ resultDir: `${dir}\\${id}`, resultPath: `${dir}\\${id}\\${name}`, tracks: [{ name, path: `${dir}\\${id}\\${name}`, url: "" }] });
  return [
    { id: "demo_tts1", kind: "tts", title: "文字配音", status: "completed", createdAt: at(0.4), elapsedMs: 4200, snapshot: { text: "清晨的第一缕光落在窗台上，新的一天开始了。", mode: "tts", sharedVoice: "narrator_female", sharedTake: "平静", language: "zh" }, ...audio("demo_tts1"), favorite: true },
    { id: "demo_music1", kind: "music", title: "音乐创作", status: "completed", createdAt: at(1.2), elapsedMs: 94000, snapshot: { title: "晚风经过旧站台", prompt: "中文流行，温暖治愈，女声，木吉他，90 BPM", lyrics: "[Verse]\n晚风经过旧站台\n你说过会回来\n长椅上落了一层灰\n我替它擦了又擦开\n\n[Pre-Chorus]\n时刻表换过几个版本\n没有一班写着你的名字\n\n[Chorus]\n就让列车慢一点开\n让灯火多亮一会儿\n我把想说的话折成车票\n等你在下一站拆开来看\n\n[Verse 2]\n广播又念错了站名\n旁边的人都笑起来\n\n[Outro]\n晚风经过旧站台", mode: "simple" }, warnings: ["歌词时间线识别失败（不影响音乐结果）：精准歌词对齐推荐使用 MOSS-Transcribe-Diarize（原生带时间线），请先安装该模型或其他转录模型。", "中文双语翻译失败（不影响音乐结果）：还没有可用的文本大模型：请到 设置 → AI 助手 点击「一键安装本地模型」（零费用），或填写外部 API。"], ...audio("demo_music1", "music.wav") },
    { id: "demo_asr1", kind: "asr", title: "转录 采访片段_A01.wav", status: "completed", createdAt: at(2.5), elapsedMs: 8800, snapshot: { tool: "asr", file: "E:\\Media\\采访片段_A01.wav" }, resultDir: `${dir}\\demo_asr1`, textResult: "我们当时最想解决的，其实是声音不够自然的问题。后来发现，停顿比音色更重要。" },
    { id: "demo_sfx1", kind: "sfx", title: "音效创作", status: "completed", createdAt: at(3), elapsedMs: 6100, snapshot: { prompt: "Heavy rain on a tin roof with distant thunder" }, ...audio("demo_sfx1", "sfx.wav") },
    { id: "demo_tts2", kind: "tts", title: "角色配音 · 旁白男声", status: "failed", error: "引擎返回 500：显存不足，请选择更低的量化规格", createdAt: at(4), elapsedMs: 2100, snapshot: { text: "欢迎收听本期节目，今天我们聊聊声音是怎么被制造出来的。", mode: "tts" } },
    { id: "demo_sep1", kind: "separate", title: "分离 旁白配音.wav", status: "completed", createdAt: at(26), elapsedMs: 22000, snapshot: { tool: "separate", file: "E:\\Media\\旁白配音.wav" }, resultDir: `${dir}\\demo_sep1`, resultPath: `${dir}\\demo_sep1\\vocals.wav`, tracks: ["vocals.wav", "instrumental.wav"].map((name) => ({ name, path: `${dir}\\demo_sep1\\${name}`, url: "" })) },
    { id: "demo_design1", kind: "design", title: "声音设计", status: "completed", createdAt: at(28), elapsedMs: 5300, snapshot: { text: "你好，我是你刚刚设计出来的声音。", instruct: "清冷御姐", mode: "design" }, ...audio("demo_design1") },
    { id: "demo_dl1", kind: "download", title: "下载 Kokoro 82M · Q8", status: "completed", createdAt: at(75), elapsedMs: 65000, snapshot: { id: "kokoro", packageId: "kokoro" }, downloadMessage: "下载完成", downloadPercent: 100 },
    { id: "demo_music2", kind: "music", title: "音乐创作", status: "completed", createdAt: at(80), elapsedMs: 120000, snapshot: { title: "雨夜慢拍", prompt: "Lo-fi hip hop，深夜雨声", instrumental: true, mode: "simple" }, ...audio("demo_music2", "music.wav") },
  ];
}

/** 首次打开放一组示例作品；加 ?empty 查看全新安装的样子。 */
const previewReady = async () => {
  const history = await loadHistory();
  if (new URLSearchParams(location.search).has("empty")) {
    // 只清掉示例作品，下次不带 ?empty 打开会重新放回
    for (const task of history) if (task.id.startsWith("demo_")) await deleteHistory(task.id);
    return;
  }
  if (history.some((task) => task.id.startsWith("demo_"))) return;
  for (const task of previewTasks()) await saveHistory(task);
};
let previewSeeding: Promise<void> | null = null;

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
    case "list_loras":
      {
      const dir = "E:\\audio.cpp\\loras";
      const file = (role: "ar" | "nar") => ({ id: `demo/${role}`, name: `demo step120 (${role.toUpperCase()})`, fileName: `demo_${role}.safetensors`, path: `${dir}\\demo_${role}.safetensors`, role, family: "yue2", sizeBytes: 106_000_000, updatedAt: new Date().toISOString(), pairGroup: "demo", trigger: "demo_voice" });
      return { dir, items: [file("ar"), file("nar")], pairs: [{ group: "demo", name: "demo step120", trigger: "demo_voice", arPath: file("ar").path, narPath: file("nar").path }] };
    }
    case "lora_train_env_status":
      return { packId: "yue2-train", packDir: "E:\\audio.cpp\\models\\yue2-train", packReady: false, missingFiles: ["trainer.safetensors"], trainerExeReady: false, runsDir: "E:\\audio.cpp\\runs", runs: [] };
    case "lora_train_status":
      return { status: "idle", runId: null, runName: null, runDir: null, trigger: "", stage: "", stageIndex: 0, stageTotal: 0, subStage: null, currentStep: 0, totalSteps: 0, startedAt: null, finishedAt: null, error: null, steps: [], checkpoints: [], logs: [] };
    case "lora_train_scan_dataset":
      return ["晚风经过旧站台", "雨夜慢拍", "海边的练习曲", "清晨六点"].map((stem, index) => ({
        fileName: `${stem}.flac`, stem, audioPath: `E:\\Media\\songs\\${stem}.flac`, sizeBytes: 28e6, durationSec: 184 + index * 21,
        style: index < 2 ? "Mandarin, indie pop, warm female vocal, acoustic guitar, soft piano, 96 BPM" : "",
        genre: index < 2 ? "indie pop" : "", bpm: index < 2 ? "96" : "", key: "", signature: "4/4",
        lyrics: index === 0 ? "[Verse]\n第一段示例歌词\n第二行示例歌词\n\n[Chorus]\n副歌示例歌词" : "", instrumental: index === 2, hasSidecar: index < 2, hasLrc: index === 1,
      }));
    case "local_llm_status":
      return { ready: false, runtimeInstalled: false, runtimeDir: "", serverExe: "", runtimeVersion: "", running: false, healthy: false, port: null, pid: null, activeModelId: "", activeModelPath: "", backend: "", presets: [
        { id: "qwen2_5_3b_q4_k_m", name: "Qwen2.5 3B Instruct (Q4_K_M)", repo: "", filename: "", sizeBytes: 2_104_932_768, recommended: true, note: "综合推荐：支持中英日韩多语歌词批量翻译、台词翻译与 AI 对话。", tags: [], installed: false, localPath: "E:\\audio.cpp\\models\\_local_llm\\qwen2.5-3b-instruct-q4_k_m.gguf", downloadUrl: "" },
        { id: "hy_mt1_5_1_8b_q4_k_m", name: "混元翻译 HY-MT1.5 1.8B (Q4_K_M)", repo: "", filename: "", sizeBytes: 1_133_080_512, recommended: false, note: "腾讯混元专精翻译轻量版。", tags: [], installed: true, localPath: "E:\\audio.cpp\\models\\_local_llm\\HY-MT1.5-1.8B-Q4_K_M.gguf", downloadUrl: "" },
      ], lastError: null };
    case "get_service_status":
      return { lifecycle: "stopped", healthy: false, pid: null, port: 18080, host: "127.0.0.1", backend: "", loadedModels: 0, uiManagement: false, owned: false, version: "", lastError: null, logPath: "" };
    case "resolve_ping":
      return { ok: true, version: "21.0.4.5", scriptVersion: 4, scriptCurrent: 4 };
    case "resolve_call":
      return (args as { func?: string })?.func === "GetTimelineInfo" ? FAKE_TIMELINE : { ok: true };
    case "file_size": {
      // 预览里只让音频"存在"，模型目录一律按未安装处理，这样下载/导入入口才看得见
      const path = String((args as { path?: string })?.path ?? "");
      return /\.(wav|mp3|flac)$/i.test(path) || /kokoro/i.test(path) ? 123456 : null;
    }
    // 预览环境固定返回一个占位音频，好让「选择音频 → 试听 / 自动转录」整条链路可点。
    case "pick_file":
      return "E:\\Media\\sample-voice.wav";
    // 「导入本地模型」在浏览器里用一个假目录跑通：文件名对应模型目录里真实存在的包
    case "pick_folder":
      return /数据集/.test(String((args as { title?: string })?.title)) ? "E:\\Media\\songs" : "E:\\Downloads\\Kokoro-82M-GGUF";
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
    // 加 ?update 查看有新版时的样子
    case "check_app_update":
      return new URLSearchParams(location.search).has("update")
        ? { version: "0.3.0", currentVersion: "0.2.1", publishedAt: new Date().toISOString(), downloaded: false, notes: "### 新功能\n- 软件内更新：有新版时在侧栏提示，一键下载并安装。\n\n### 修复\n- 修复若干界面问题。" }
        : null;
    case "download_app_update":
      return new Promise((resolve) => window.setTimeout(resolve, 2500));
    case "get_app_info":
      return { name: "AudioDesk", version: "0.1.0", paths: { engines_root: "C:\\ProgramData\\AudioDesk\\engines", models_root: "E:\\audio.cpp\\models", results_dir: "C:\\Users\\demo\\Music\\AudioDesk", voices_dir: "C:\\Users\\demo\\AppData\\Local\\AudioDesk\\voices", downloads_dir: "C:\\Users\\demo\\AppData\\Local\\AudioDesk\\downloads", config_file: "C:\\Users\\demo\\AppData\\Local\\AudioDesk\\config.json" } };
    case "hardware_info":
      return { arch: "x86_64", os: "Windows 11", cpu: "Demo CPU", cpuCores: 16, memoryBytes: 64 * 1024 ** 3, recommendedBackend: "cuda", recommendedAssetHint: "cuda", gpus: [{ name: "NVIDIA GeForce RTX 4090", vendor: "NVIDIA", dedicatedBytes: 24 * 1024 ** 3, nvidia: true }], cudaDriver: "570.00" };
    case "resource_sample":
      return { appRssBytes: 128 * 1024 * 1024, engineRssBytes: null, enginePid: null, gpuMemoryUsedBytes: null, gpuName: null, gpuMemoryScope: null, gpuProcessBytes: null, gpuNote: null };
    case "probe_engine":
      return { path: "C:\\ProgramData\\AudioDesk\\engines\\demo", serverExe: "audiocpp_server.exe", version: "v0.9.2 (预览)", hasUiManagement: true, hasModelManagerCli: false, hasModelSpecs: true, helpExcerpt: "" };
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
        if (cmd === "get_settings") {
          previewSeeding ??= previewReady().catch(() => undefined);
          return previewSeeding.then(() => {
            const settings = structuredClone(FAKE_SETTINGS);
            if (new URLSearchParams(location.search).has("empty")) settings.engine.activeVersionDir = "";
            return settings;
          });
        }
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
    // @tauri-apps/api 的 convertFileSrc 依赖这个钩子；浏览器预览下按路径返回一段合成音频。
    convertFileSrc: previewWav,
  };
  // @tauri-apps/api 的 event.unlisten 会读这个全局对象，缺省时会在浏览器预览里抛错
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  console.info("[dev-preview] Tauri IPC mock 已启用（浏览器预览模式）");
}
