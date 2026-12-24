import { getCurrentWindow } from "@tauri-apps/api/window";
import { CircleArrowUp, Bot, FolderOpen, Keyboard, Moon, PanelLeft, Play, Power, Square, Zap } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AIChatPanel } from "@/components/AIChatPanel";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { CommandPalette, type Command } from "@/components/shell/CommandPalette";
import { ShortcutsDialog } from "@/components/shell/ShortcutsDialog";
import { Sidebar } from "@/components/shell/Sidebar";
import { TransportBar } from "@/components/shell/TransportBar";
import { Titlebar } from "@/components/Titlebar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { summarizeWarnings } from "@/lib/taskWarnings";
import { VOICES_CHANGED_EVENT } from "@/lib/aiTools";
import { AppActionsContext, type AppActions, type SendPayload } from "@/lib/appActions";
import { packageById } from "@/lib/catalog";
import { loadHistory, saveHistory } from "@/lib/db";
import { unloadAll } from "@/lib/engineApi";
import { enqueueEngineInstall, SETTINGS_CHANGED_EVENT } from "@/lib/engineInstall";
import { beginOperation, reportFault } from "@/lib/faults";
import { executeAudio, executeMusic, executeSfx, executeSpeech, replayKind } from "@/lib/jobs";
import { AUDIO_TOOLS, kindMeta } from "@/lib/kinds";
import { isPlayableWork, workTitle, workTracks } from "@/lib/library";
import { useMcpBridge } from "@/lib/mcpBridge";
import { enqueueModelDownload } from "@/lib/modelDownloads";
import { ensureCompanionsForModel } from "@/lib/musicCompanions";
import { AppError, isCancelled, isFault, native, onEvent } from "@/lib/native";
import { NAV_ITEMS, navItem, normalizePage, pageForDigit, SETTINGS_ITEM, shortcutOf } from "@/lib/nav";
import { appUpdate, listenUpdateProgress, startAutoCheck } from "@/lib/appUpdate";
import { AppUpdateDialog } from "@/components/AppUpdateDialog";
import { notify } from "@/lib/notify";
import { resumableDir, sweepPending } from "@/lib/pendingCleanup";
import { player } from "@/lib/player";
import { queue } from "@/lib/queue";
import type { SendTarget } from "@/lib/sendTo";
import { SETTINGS_SECTIONS, type SettingsSectionId } from "@/lib/settingsSections";
import { isTaskActive } from "@/lib/taskResults";
import { setAppearance, toggleTheme, useAppearance } from "@/lib/theme";
import type {
  AppTask,
  AudioTool,
  EngineProbe,
  HardwareInfo,
  LoraTrainSnapshot,
  PageId,
  ResourceSample,
  ReusePayload,
  ServiceStatus,
  Settings,
  SpeechMode,
  SyncedLyricsData,
  VoiceEntry,
} from "@/lib/types";
import { newCardTake, normalizeVoiceLanguage } from "@/lib/voiceCard";
import { syncEngineCatalog, useCatalogVersion } from "@/lib/engineCatalog";
import type { MusicLoraSeed } from "@/pages/LoraPage";
import type { VoiceLabSeed } from "@/pages/VoiceLabPage";

const loaders = {
  home: () => import("@/pages/HomePage"),
  library: () => import("@/pages/LibraryPage"),
  speech: () => import("@/pages/SpeechPage"),
  music: () => import("@/pages/MusicPage"),
  sfx: () => import("@/pages/SfxPage"),
  audio: () => import("@/pages/AudioPage"),
  voices: () => import("@/pages/VoicesPage"),
  voicelab: () => import("@/pages/VoiceLabPage"),
  lora: () => import("@/pages/LoraPage"),
  davinci: () => import("@/pages/ResolvePage"),
  models: () => import("@/pages/ModelsPage"),
  settings: () => import("@/pages/SettingsPage"),
};
const HomePage = lazy(() => loaders.home().then((m) => ({ default: m.HomePage })));
const LibraryPage = lazy(() => loaders.library().then((m) => ({ default: m.LibraryPage })));
const SpeechPage = lazy(() => loaders.speech().then((m) => ({ default: m.SpeechPage })));
const MusicPage = lazy(() => loaders.music().then((m) => ({ default: m.MusicPage })));
const SfxPage = lazy(() => loaders.sfx().then((m) => ({ default: m.SfxPage })));
const AudioPage = lazy(() => loaders.audio().then((m) => ({ default: m.AudioPage })));
const VoicesPage = lazy(() => loaders.voices().then((m) => ({ default: m.VoicesPage })));
const VoiceLabPage = lazy(() => loaders.voicelab().then((m) => ({ default: m.VoiceLabPage })));
const LoraPage = lazy(() => loaders.lora().then((m) => ({ default: m.LoraPage })));
const ResolvePage = lazy(() => loaders.davinci().then((m) => ({ default: m.ResolvePage })));
const ModelsPage = lazy(() => loaders.models().then((m) => ({ default: m.ModelsPage })));
const SettingsPage = lazy(() => loaders.settings().then((m) => ({ default: m.SettingsPage })));

/** 首屏只解析当前页，其余页面等空闲了再预取，切换时就不会有空白。 */
function preloadPages() {
  void (async () => {
    for (const load of Object.values(loaders)) await load();
  })().catch(() => undefined);
}

/** 音色卡制作已独立成页，旧配置里的 clone 模式回退到文字配音。 */
function normalizeSpeechMode(mode: string | undefined | null): SpeechMode {
  return mode === "design" ? "design" : "tts";
}

function show_main_if_hidden() {
  void getCurrentWindow()
    .show()
    .then(() => getCurrentWindow().setFocus());
}

export default function App() {
  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  // 装了新引擎或切换版本后，模型列表跟着更新
  useCatalogVersion();
  const activeEngine = settings?.engine.activeVersionDir;
  useEffect(() => {
    if (activeEngine != null) void syncEngineCatalog();
  }, [activeEngine]);
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [probe, setProbe] = useState<EngineProbe | null>(null);
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [sample, setSample] = useState<ResourceSample | null>(null);
  const [page, setPage] = useState<PageId>("home");
  const prevPageRef = useRef<PageId>("home");
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>("general");
  const [speechMode, setSpeechMode] = useState<SpeechMode>("tts");
  const [voiceLabSeed, setVoiceLabSeed] = useState<VoiceLabSeed | null>(null);
  const [musicLoraSeed, setMusicLoraSeed] = useState<MusicLoraSeed | null>(null);
  const [loraTrainingRunning, setLoraTrainingRunning] = useState(false);
  const [audioTool, setAudioTool] = useState<AudioTool>("asr");
  const [voices, setVoices] = useState<VoiceEntry[]>([]);
  const [tasks, setTasks] = useState<AppTask[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [progress, setProgress] = useState("");
  const [engineDownloading, setEngineDownloading] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const { compactNav } = useAppearance();
  const [exitPrompt, setExitPrompt] = useState(false);
  const [exitWhenIdle, setExitWhenIdle] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState(false);
  const [selectedVoiceId, setSelectedVoiceId] = useState("");
  const [reuse, setReuse] = useState<ReusePayload | null>(null);
  const [missingModelId, setMissingModelId] = useState("");
  const [modelFocus, setModelFocus] = useState("");
  const missingModel = packageById(missingModelId);
  const crashedRef = useRef<string | null>(null);

  // 对外 MCP 服务的事件桥接：外部 agent 的工具请求从这里进入前端任务系统
  useMcpBridge();

  const persist = useCallback(async (next: Settings, recover = false) => {
    try {
      const saved = await native.saveSettings(next, recover);
      setSettings(saved);
      return saved;
    } catch (err) {
      try {
        setSettings(await native.getSettings());
      } catch {
        /* keep current */
      }
      throw err;
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    const st = await native.serviceStatus();
    // 每 4 秒轮询一次，内容没变就保留旧引用，页面不必跟着重渲染
    setStatus((prev) => (prev && JSON.stringify(prev) === JSON.stringify(st) ? prev : st));
    if (st.lifecycle === "crashed" && st.owned) {
      const key = st.lastError || "crashed";
      if (crashedRef.current !== key) {
        crashedRef.current = key;
        reportFault({
          message: "所属引擎服务异常退出",
          details: st.lastError ?? undefined,
          source: "native",
          code: "service_crash",
        });
      }
    } else if (st.lifecycle !== "crashed") {
      crashedRef.current = null;
    }
    return st;
  }, []);

  const refreshVoices = useCallback(async () => {
    try {
      const list = await native.listVoices();
      setVoices(list.voices);
      if (list.warning) notify(list.warning);
    } catch (err) {
      if (err instanceof AppError) notify(err.message);
    }
  }, []);

  useEffect(() => {
    return queue.subscribe(setTasks);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === " " && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && !e.repeat) {
        // 焦点在按钮、输入框等控件上时，空格归控件自己用
        const target = e.target instanceof Element ? e.target : null;
        if (!player.getState().track || target?.closest("button, a, input, textarea, select, summary, [role], [contenteditable='true']")) return;
        e.preventDefault();
        player.toggle();
        return;
      }
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.altKey) {
        if (!diagnostics) return;
        if (e.key === "1") {
          e.preventDefault();
          beginOperation();
          sessionStorage.setItem("audiodesk.injectRenderError", "1");
          window.dispatchEvent(new Event("audiodesk-inject-render"));
        } else if (e.key === "2") {
          e.preventDefault();
          beginOperation();
          void Promise.reject(new Error("受控异步程序错误"));
        } else if (e.key === "3") {
          e.preventDefault();
          beginOperation();
          void native.reportNativeFault("受控原生内部故障", "inject_native_fault");
        } else if (e.key === "4") {
          e.preventDefault();
          beginOperation();
          sessionStorage.setItem("audiodesk.injectStorageError", "1");
          window.dispatchEvent(new Event("audiodesk-inject-storage"));
        } else if (e.key === "0") {
          e.preventDefault();
          sessionStorage.removeItem("audiodesk.injectRenderError");
          sessionStorage.removeItem("audiodesk.injectStorageError");
        }
        return;
      }
      const key = e.key.toLowerCase();
      if (e.shiftKey) {
        if (key === "q") {
          e.preventDefault();
          void tryExit(false);
        }
        return;
      }
      const next = pageForDigit(e.key);
      if (next) setPage(next);
      else if (key === ",") setPage("settings");
      else if (key === "k") setPaletteOpen((open) => !open);
      else if (key === "b") setAppearance({ compactNav: !compactNav });
      else if (key === "j") setAiOpen((open) => !open);
      else if (key === "/") setShortcutsOpen((open) => !open);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [diagnostics, compactNav]);

  useEffect(() => {
    let disposed = false;
    const unsubs: Array<() => void> = [];
    // 监听是异步注册的：若在注册完成前就卸载（严格模式、热更新），要立刻退订，否则事件会被处理两次
    const keep = (registration: Promise<() => void>) => {
      void registration.then((off) => {
        if (disposed) off();
        else unsubs.push(off);
      }).catch(() => undefined);
    };
    const onReleaseWarning = (event: Event) => notify((event as CustomEvent<string>).detail);
    window.addEventListener("model-release-warning", onReleaseWarning);
    void (async () => {
      try {
        const [s, hw, diag] = await Promise.all([
          native.getSettings(),
          native.hardware(),
          native.diagnosticsEnabled().catch(() => false),
        ]);
        setSettings(s);
        setHardware(hw);
        setDiagnostics(diag);
        // 引擎还没装好时先看工作台，那里有安装步骤；之后回到上次离开的页面
        setPage(s.engine.activeVersionDir ? normalizePage(s.lastPage) : "home");
        setSpeechMode(normalizeSpeechMode(s.lastSpeechMode));
        setAudioTool(s.lastAudioTool || "asr");
        if (s.closeToTray && !s.closeHintShown) {
          notify("关闭窗口会隐藏到托盘。从托盘选择退出才会停止本软件启动的服务。");
          void persist({ ...s, closeHintShown: true });
        }
        try {
          const history = await loadHistory();
          queue.restore(history);
          // 只写回被改动的（上次退出时中断的任务），不必每次启动重写整份历史
          const before = new Set(history);
          await Promise.all(queue.list().filter((task) => !before.has(task)).map(saveHistory));
          // 要看全部记录，只看最近的会把更早的失败任务误当成没人要的
          void loadHistory(Infinity).then(sweepPending).catch((err) => console.warn("清理暂存目录失败", err));
        } catch (err) {
          reportFault({
            message: err instanceof Error ? err.message : "历史记录储存不可用，当前会话不会持久化任务",
            stack: err instanceof Error ? err.stack : undefined,
            code: "indexeddb",
          });
        }
        await refreshVoices();
        if (s.engine.activeVersionDir) {
          try {
            setProbe(await native.probe(s.engine.activeVersionDir));
          } catch {
            /* not yet valid */
          }
        }
        const st = await refreshStatus();
        if (s.runtime.autoStartService && s.engine.activeVersionDir && !st.healthy && st.lifecycle !== "starting") {
          void native.startService().then(setStatus).catch(handleOp);
        }
        setReady(true);
        window.setTimeout(preloadPages, 1200);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setBootError(message);
        reportFault({ message: `初始化失败：${message}`, stack: err instanceof Error ? err.stack : undefined });
      }
    })();
    keep(onEvent<string>("engine-log", (line) => setLogs((prev) => [...prev.slice(-400), line])));
    keep(onEvent<{ stage: string; downloaded: number; total: number; message: string }>("engine-progress", (p) => {
      setProgress(`${p.message} ${p.total ? Math.round((p.downloaded / p.total) * 100) : ""}`.trim());
      setEngineDownloading(p.stage !== "ready");
    }));
    keep(onEvent<string>("navigate", (p) => setPage(normalizePage(p))));
    void native.loraTrainStatus().then((snap) => setLoraTrainingRunning(snap.status === "running")).catch(() => undefined);
    keep(onEvent<LoraTrainSnapshot>("lora-train-update", (snap) => setLoraTrainingRunning(snap.status === "running")));
    keep(onEvent<null>("toggle-ai", () => setAiOpen((open) => !open)));
    keep(onEvent<string>("tray-action", (action) => {
      if (action === "start") void native.startService().then(setStatus).catch(handleOp);
      if (action === "stop") void native.stopService().then(setStatus).catch(handleOp);
      if (action === "unload") void unloadAll().catch(handleOp);
      if (action === "exit") void tryExit(false);
    }));
    keep(onEvent<{ message: string; details?: string; code?: string }>("native-fault", (p) => {
      reportFault({ message: p.message, details: p.details, source: "native", code: p.code });
    }));
    // 独立音乐播放器子窗口回传同步歌词/翻译与缺失模型下载请求
    keep(onEvent<{ id?: string; lyricSync?: SyncedLyricsData; warnings?: string[] }>("music-task-updated", (p) => {
      if (!p?.id) return;
      const patch: Partial<AppTask> = {};
      if (p.lyricSync) patch.lyricSync = p.lyricSync;
      if (Array.isArray(p.warnings)) patch.warnings = p.warnings.length ? p.warnings : undefined;
      if (Object.keys(patch).length) queue.update(p.id, patch);
    }));
    keep(onEvent<{ packageId?: string }>("music-player-need-model", (p) => {
      if (!p?.packageId) return;
      show_main_if_hidden();
      setMissingModelId(p.packageId);
    }));
    keep(listenUpdateProgress());
    void native.takeAppUpdatedFrom().then(async (from) => {
      if (from) notify(`已从 ${from} 更新到 ${(await native.getAppInfo()).version}`);
    }).catch(() => undefined);
    const win = getCurrentWindow();
    const savePos = async () => {
      if (await win.isMinimized()) return;
      const size = await win.innerSize();
      const pos = await win.outerPosition();
      const maximized = await win.isMaximized();
      const factor = await win.scaleFactor();
      const width = Math.round(size.width / factor);
      const height = Math.round(size.height / factor);
      const x = Math.round(pos.x / factor);
      const y = Math.round(pos.y / factor);
      if (width < 400 || height < 300 || x <= -10000 || y <= -10000) return;
      await native.saveWindowState({ x, y, width, height, maximized });
    };
    keep(win.onResized(() => void savePos()));
    keep(win.onMoved(() => void savePos()));
    const onVoicesChanged = () => {
      void refreshVoices();
    };
    const onSettingsChanged = () => {
      void native.getSettings().then(async (latest) => {
        setSettings(latest);
        setProbe(latest.engine.activeVersionDir ? await native.probe(latest.engine.activeVersionDir).catch(() => null) : null);
        await refreshStatus();
      }).catch(() => undefined);
    };
    window.addEventListener(VOICES_CHANGED_EVENT, onVoicesChanged);
    window.addEventListener(SETTINGS_CHANGED_EVENT, onSettingsChanged);
    const timer = window.setInterval(() => void refreshStatus().catch(() => undefined), 4000);
    return () => {
      disposed = true;
      window.removeEventListener("model-release-warning", onReleaseWarning);
      window.removeEventListener(VOICES_CHANGED_EVENT, onVoicesChanged);
      window.removeEventListener(SETTINGS_CHANGED_EVENT, onSettingsChanged);
      unsubs.forEach((u) => u());
      window.clearInterval(timer);
    };
  }, [refreshStatus, refreshVoices]);

  useEffect(() => {
    if (page !== "settings") {
      prevPageRef.current = page;
    }
  }, [page]);

  useEffect(() => {
    if (!settings || !ready) return;
    if (settings.lastPage !== page || settings.lastSpeechMode !== speechMode || settings.lastAudioTool !== audioTool) {
      void native.getSettings().then((latest) =>
        persist({ ...latest, lastPage: page, lastSpeechMode: speechMode, lastAudioTool: audioTool }),
      );
    }
  }, [page, speechMode, audioTool, ready, settings, persist]);

  function handleOp(err: unknown) {
    if (isCancelled(err)) return;
    if (isFault(err)) {
      const e = err as AppError;
      reportFault({ message: e.message, details: e.payload.details ?? undefined, source: "native" });
      return;
    }
    notify(err instanceof Error ? err.message : String(err));
  }

  async function startService() {
    try {
      notify("正在启动引擎服务…");
      const st = await native.startService();
      setStatus(st);
      notify(st.healthy ? "服务已就绪" : "服务已启动");
      setLogs(await native.engineLogs());
    } catch (err) {
      handleOp(err);
      setLogs(await native.engineLogs().catch(() => []));
    }
  }

  const activeTasks = tasks.filter(isTaskActive);
  const busy = activeTasks.length > 0;

  function reuseTask(task: AppTask) {
    const kind = replayKind(task);
    if (kind === "speech") {
      // clone 任务来自已独立出去的音色制作页，参数结构与配音接近，回填到文字配音。
      const mode = normalizeSpeechMode(String(task.snapshot.mode || task.kind));
      setSpeechMode(mode);
      setReuse({ page: "speech", mode, snapshot: task.snapshot });
      setPage("speech");
    } else if (kind === "audio") {
      setAudioTool((task.snapshot.tool as AudioTool) || (task.kind as AudioTool));
      setReuse({ page: "audio", tool: (task.snapshot.tool as AudioTool) || (task.kind as AudioTool), snapshot: task.snapshot });
      setPage("audio");
    } else if (kind === "music") {
      setReuse({ page: "music", snapshot: task.snapshot });
      setPage("music");
    } else if (kind === "sfx") {
      setReuse({ page: "sfx", snapshot: task.snapshot });
      setPage("sfx");
    }
  }

  function retryTask(task: AppTask) {
    const kind = replayKind(task);
    if (!kind || kind === "download" || !settings) return;
    const title = `${task.title}（重试）`;
    if (kind === "speech") {
      const snapshot = { ...task.snapshot, resumeDir: resumableDir(task) };
      queue.enqueue(task.kind, title, snapshot, (next, signal) => executeSpeech(next, signal, settings, voices));
    } else if (kind === "music") {
      queue.enqueue("music", title, task.snapshot, (next, signal) =>
        executeMusic(next, signal, settings).then((patch) => {
          if (patch.warnings?.length) notify(`音乐已生成，但有提醒：${summarizeWarnings(patch.warnings)}`);
          return patch;
        }),
      );
    } else if (kind === "sfx") {
      queue.enqueue("sfx", title, task.snapshot, (next, signal) => executeSfx(next, signal, settings));
    } else if (kind === "audio") {
      queue.enqueue(task.kind, title, task.snapshot, (next, signal) => executeAudio(next, signal, settings, voices));
    }
    notify("已按原参数重新排队");
  }

  function openAudioTool(tool: AudioTool) {
    setAudioTool(tool);
    setPage("audio");
  }

  function prefill(payload: ReusePayload) {
    if (payload.mode) setSpeechMode(payload.mode);
    if (payload.tool) setAudioTool(payload.tool);
    setReuse(payload);
    setPage(payload.page);
  }

  function chooseVoice(id: string) {
    setSelectedVoiceId(id);
    setSpeechMode("tts");
    setPage("speech");
    const voice = voices.find((item) => item.id === id);
    notify(`已选用角色音色「${voice?.displayName || id}」，可按语种与语气克隆`);
  }

  function sendTo(target: SendTarget, payload: SendPayload) {
    if (target === "voicecard") {
      openVoiceLab({ source: payload.path, name: payload.title, promptText: payload.text, language: payload.language });
      return;
    }
    if (target === "cover") {
      prefill({
        page: "music",
        prefill: true,
        snapshot: { mode: "cover", sourceAudio: payload.path, coverScore: "", coverScoreSource: "", lyricsLineTimings: [], lyricsTimingSource: "" },
      });
      notify("已设为翻唱原曲，补上风格和歌词就能生成", "info");
      return;
    }
    prefill({ page: "audio", tool: target, prefill: true, snapshot: { file: payload.path, files: [payload.path] } });
    notify(`已带入「${AUDIO_TOOLS.find((tool) => tool.id === target)?.label}」，确认参数后开始处理`, "info");
  }

  /** 参考音频或声音设计成品一键带去音色制作，落成正式角色音色卡。 */
  function openVoiceLab(seed: { source?: string; name?: string; promptText?: string; language?: string }) {
    if (seed.source) {
      const fileName = seed.name ?? "";
      setVoiceLabSeed({
        mode: "new",
        name: fileName.replace(/\.[^.]+$/, "").slice(0, 24),
        takes: [
          newCardTake({
            language: normalizeVoiceLanguage(seed.language) || "zh",
            source: seed.source,
            name: fileName,
            tone: "平静",
            promptText: seed.promptText ?? "",
          }),
        ],
      });
    }
    setPage("voicelab");
  }

  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    if (exitWhenIdle && !busy) {
      setExitWhenIdle(false);
      void tryExit(true);
    }
  }, [exitWhenIdle, busy]);

  const autoCheckUpdate = settings ? settings.autoCheckUpdate !== false : false;
  useEffect(() => (autoCheckUpdate ? startAutoCheck() : undefined), [autoCheckUpdate]);

  async function tryExit(force: boolean) {
    if (busyRef.current && !force) {
      show_main_if_hidden();
      setExitPrompt(true);
      return;
    }
    try {
      await native.requestExit(force);
    } catch (err) {
      handleOp(err);
    }
  }

  function openSettings(section: SettingsSectionId) {
    setSettingsSection(section);
    setPage("settings");
  }

  const heading = page === "settings"
    ? SETTINGS_SECTIONS.find((item) => item.id === settingsSection) ?? SETTINGS_SECTIONS[0]
    : navItem(page);

  // 放在 ref 里转发，context 的值就能保持不变，历史列表不会因为父级更新而整体重渲染
  const latestActions = useRef<AppActions>(null!);
  latestActions.current = { navigate: setPage, reuse: reuseTask, retry: retryTask, sendTo };
  const actions = useMemo<AppActions>(() => ({
    navigate: (next) => latestActions.current.navigate(next),
    reuse: (task) => latestActions.current.reuse(task),
    retry: (task) => latestActions.current.retry(task),
    sendTo: (target, payload) => latestActions.current.sendTo(target, payload),
  }), []);

  const shell = useMemo(() => {
    if (!settings || !status || page === "home" || page === "library") return null;
    if (page === "speech")
      return (
        <SpeechPage
          settings={settings}
          mode={speechMode}
          onMode={setSpeechMode}
          voices={voices}
          selectedVoiceId={selectedVoiceId}
          onSelectedVoiceConsumed={() => setSelectedVoiceId("")}
          onNotice={notify}
          onNeedModel={setMissingModelId}
          onBrowseModels={() => setPage("models")}
          onRetry={retryTask}
          onReuse={reuseTask}
          reuse={reuse}
          onReuseConsumed={() => setReuse(null)}
          onVoicesRefresh={() => void refreshVoices()}
          onMakeCard={openVoiceLab}
        />
      );
    if (page === "voicelab")
      return (
        <VoiceLabPage
          settings={settings}
          voices={voices}
          onNotice={notify}
          onNeedModel={setMissingModelId}
          onVoicesRefresh={() => void refreshVoices()}
          onGoVoices={() => setPage("voices")}
          onOpenDesign={() => {
            setSpeechMode("design");
            setPage("speech");
          }}
          seed={voiceLabSeed}
          onSeedConsumed={() => setVoiceLabSeed(null)}
        />
      );
    if (page === "voices")
      return (
        <VoicesPage
          settings={settings}
          voices={voices}
          onRefresh={() => void refreshVoices()}
          onNotice={notify}
          onNeedModel={setMissingModelId}
          onCreateVoice={() => {
            setVoiceLabSeed({ mode: "new" });
            setPage("voicelab");
          }}
          onManageInLab={(voiceId) => {
            setVoiceLabSeed({ mode: "append", appendTo: voiceId });
            setPage("voicelab");
          }}
          onUse={chooseVoice}
        />
      );
    if (page === "sfx")
      return (
        <SfxPage
          settings={settings}
          onNotice={notify}
          onNeedModel={setMissingModelId}
          onRetry={retryTask}
          onReuse={reuseTask}
          reuse={reuse}
          onReuseConsumed={() => setReuse(null)}
        />
      );
    if (page === "audio")
      return (
        <AudioPage
          settings={settings}
          tool={audioTool}
          onTool={setAudioTool}
          voices={voices}
          onNotice={notify}
          onNeedModel={setMissingModelId}
          onRetry={retryTask}
          onReuse={reuseTask}
          reuse={reuse}
          onReuseConsumed={() => setReuse(null)}
        />
      );
    if (page === "music")
      return (
        <MusicPage
          settings={settings}
          onNotice={notify}
          onNeedModel={setMissingModelId}
          onRetry={retryTask}
          onReuse={reuseTask}
          onOpenLoraPage={() => setPage("lora")}
          loraSeed={musicLoraSeed}
          onLoraSeedConsumed={() => setMusicLoraSeed(null)}
          reuse={reuse}
          onReuseConsumed={() => setReuse(null)}
        />
      );
    if (page === "lora")
      return (
        <LoraPage
          settings={settings}
          onNotice={notify}
          onNeedModel={setMissingModelId}
          onApplyToMusic={(seed) => {
            setMusicLoraSeed(seed);
            setPage("music");
          }}
        />
      );
    if (page === "davinci")
      return <ResolvePage settings={settings} onNotice={notify} onNeedModel={setMissingModelId} />;
    if (page === "models")
      return <ModelsPage settings={settings} status={status} onNotice={notify} onGoSettings={() => openSettings("storage")}
        focusPackageId={modelFocus} onFocusConsumed={() => setModelFocus("")} />;
    return (
      <SettingsPage
        section={settingsSection}
        settings={settings}
        onSettings={(next) => void persist(next, true).catch(handleOp)}
        status={status}
        probe={probe}
        hardware={hardware}
        sample={sample}
        logs={logs}
        progress={progress}
        engineDownloading={engineDownloading}
        onStart={() => void startService()}
        onStop={() => void native.stopService().then(setStatus).catch(handleOp)}
        onRestart={() => void native.restartService().then(setStatus).catch(handleOp)}
        onCheckUpdate={() => notify("已检查 GitHub 正式版")}
        onOpenAppUpdate={() => setUpdateOpen(true)}
        onDownloadEngine={(url, dest) => {
          try {
            enqueueEngineInstall({
              url,
              dest,
              label: "更新引擎",
              onDownloadingChange: setEngineDownloading,
              onComplete: async ({ probe: nextProbe, settings: nextSettings, note }) => {
                setProbe(nextProbe);
                setSettings(nextSettings);
                await refreshStatus();
                notify(note);
              },
            });
          } catch (err) {
            handleOp(err);
          }
        }}
        onDeleteEngine={async (dir) => {
          try {
            await native.deleteEngine(dir);
            const s = await native.getSettings();
            setSettings(s);
            setProbe(s.engine.activeVersionDir ? await native.probe(s.engine.activeVersionDir).catch(() => null) : null);
            await refreshStatus();
            notify("已删除引擎目录");
          } catch (err) {
            handleOp(err);
          }
        }}
        onAttach={async () => {
          const dir = await native.pickFolder("选择 audiocpp_server.exe 所在目录");
          if (!dir) return;
          if (busyRef.current) {
            notify("任务进行中，不能切换引擎");
            return;
          }
          try {
            const p = await native.activateEngine(dir, busyRef.current);
            setProbe(p);
            setSettings(await native.getSettings());
            notify(`已接入 ${p.version || p.path}`);
            await refreshStatus();
          } catch (err) {
            handleOp(err);
          }
        }}
        onSwitchEngine={async (dir) => {
          if (busyRef.current) {
            notify("任务进行中，不能切换引擎");
            return;
          }
          try {
            const p = await native.activateEngine(dir, busyRef.current);
            setProbe(p);
            setSettings(await native.getSettings());
            notify(`已切换到 ${p.version || p.path}`);
            await refreshStatus();
          } catch (err) {
            handleOp(err);
          }
        }}
        onRefreshSample={() => void native.sample().then(setSample).catch(handleOp)}
        diagnostics={diagnostics}
      />
    );
  }, [settings, status, page, settingsSection, speechMode, audioTool, voices, probe, hardware, sample, logs, progress, engineDownloading, persist, refreshVoices, diagnostics, selectedVoiceId, reuse, modelFocus, voiceLabSeed, musicLoraSeed]);

  const commands = useMemo<Command[]>(() => {
    if (!paletteOpen || !status) return [];
    const works = tasks.filter(isPlayableWork).slice(0, 80);
    return [
      ...[...NAV_ITEMS, SETTINGS_ITEM].map((item) => ({
        id: `page:${item.id}`, group: "前往", label: item.label, hint: item.desc, keywords: item.keywords, icon: item.icon, tone: item.tone,
        shortcut: shortcutOf(item.id), run: () => setPage(item.id),
      })),
      ...AUDIO_TOOLS.map((tool) => ({
        id: `tool:${tool.id}`, group: "工具", label: tool.label, hint: tool.hint, icon: tool.icon, tone: "audio", run: () => openAudioTool(tool.id),
      })),
      { id: "design", group: "工具", label: "声音设计", hint: "用一句描述凭空造一个声音", icon: kindMeta("design").icon, tone: "voice", run: () => { setSpeechMode("design"); setPage("speech"); } },
      status.healthy
        ? { id: "engine:stop", group: "操作", label: "停止引擎服务", icon: Square, keywords: "关闭 stop", run: () => void native.stopService().then(setStatus).catch(handleOp) }
        : { id: "engine:start", group: "操作", label: "启动引擎服务", icon: Play, keywords: "start 开启", run: () => void startService() },
      { id: "engine:unload", group: "操作", label: "释放已加载的模型", hint: "归还显存", icon: Zap, keywords: "卸载 显存 unload", run: () => void unloadAll().then(() => notify("已释放模型")).catch(handleOp) },
      { id: "theme", group: "操作", label: "切换明暗主题", icon: Moon, keywords: "深色 浅色 dark light", run: toggleTheme },
      { id: "nav", group: "操作", label: compactNav ? "展开侧栏" : "收起侧栏", icon: PanelLeft, shortcut: "Ctrl B", run: () => setAppearance({ compactNav: !compactNav }) },
      { id: "ai", group: "操作", label: aiOpen ? "关闭 AI 助手" : "打开 AI 助手", icon: Bot, shortcut: "Ctrl J", run: () => setAiOpen((open) => !open) },
      { id: "results", group: "操作", label: "打开结果目录", icon: FolderOpen, keywords: "文件夹", run: () => void native.openPath(settings!.paths.resultsDir).catch(handleOp) },
      { id: "shortcuts", group: "操作", label: "查看快捷键", icon: Keyboard, shortcut: "Ctrl /", run: () => setShortcutsOpen(true) },
      { id: "update", group: "操作", label: "检查软件更新", icon: CircleArrowUp, keywords: "升级 新版本 update", run: () => {
        openSettings("general");
        void appUpdate.check().then(() => { if (appUpdate.get().info) setUpdateOpen(true); });
      } },
      { id: "exit", group: "操作", label: "退出 AudioDesk", icon: Power, shortcut: "Ctrl Shift Q", run: () => void tryExit(false) },
      ...SETTINGS_SECTIONS.map((section) => ({
        id: `settings:${section.id}`, group: "设置", label: section.label, hint: section.desc, keywords: `设置 ${section.keywords ?? ""}`, icon: section.icon, run: () => openSettings(section.id),
      })),
      ...voices.map((voice) => ({
        id: `voice:${voice.id}`, group: "音色", label: voice.displayName, hint: voice.tags.join(" · ") || "用这个声音配音", icon: navItem("voices").icon, tone: "voice", run: () => chooseVoice(voice.id),
      })),
      ...works.map((task) => {
        const meta = kindMeta(task.kind);
        const track = workTracks(task)[0];
        return { id: `work:${task.id}`, group: "作品", label: workTitle(task), hint: `播放${meta.label}`, icon: meta.icon, tone: meta.tone,
          run: () => player.play({ src: track.url, title: workTitle(task), kind: task.kind, path: track.path }) };
      }),
    ];
  }, [paletteOpen, status, tasks, voices, compactNav, aiOpen, settings]);

  if (bootError || !ready || !settings || !status) {
    return (
      <div className="sd-app">
        <Titlebar />
        <div className="sd-boot">
          {bootError ? (
            <>
              <p>无法完成初始化</p>
              <p className="max-w-[560px] select-text text-[12px] text-muted-foreground">{bootError}</p>
              <Button variant="outline" size="sm" onClick={() => window.location.reload()}>重新加载</Button>
            </>
          ) : (
            <><span className="sd-boot-meter" aria-hidden="true"><i /><i /><i /><i /><i /></span><p role="status">正在读取配置与设备信息</p></>
          )}
        </div>
      </div>
    );
  }

  const counts: Partial<Record<PageId, number>> = {};
  for (const task of activeTasks) {
    const target = kindMeta(task.kind).page;
    if (target !== "settings") counts[target] = (counts[target] ?? 0) + 1;
  }

  return (
    <AppActionsContext.Provider value={actions}>
    <div className="sd-app">
      <Titlebar onToggleAi={() => setAiOpen((open) => !open)} aiOpen={aiOpen} onOpenPalette={() => setPaletteOpen(true)} />
      <ErrorBoundary variant="page">
      <div className="sd-body">
        <Sidebar
          page={page}
          settingsSection={settingsSection}
          onNavigate={setPage}
          onSettingsSection={setSettingsSection}
          onLeaveSettings={() => setPage(prevPageRef.current === "settings" ? "home" : prevPageRef.current)}
          counts={counts}
          loraRunning={loraTrainingRunning}
          onOpenUpdate={() => setUpdateOpen(true)}
        />
        <main className="sd-sheet">
          <header className="sd-page-head">
            <h1>{heading.label}</h1>
            <p>{heading.desc}</p>
          </header>
          <div className="sd-page">
            {/* 单页崩溃只影响内容区：导航、任务和播放仍然可用，换页即恢复 */}
            <ErrorBoundary key={page} variant="page">
              <RenderProbe />
              <Suspense fallback={<div className="sd-page-wait" role="status"><div className="sd-boot-meter" aria-hidden="true"><i /><i /><i /><i /><i /></div>正在打开页面</div>}>
                {page === "home" ? (
                  <HomePage
                    settings={settings}
                    status={status}
                    hardware={hardware}
                    tasks={tasks}
                    voices={voices}
                    onNavigate={setPage}
                    onSettings={openSettings}
                    onAudioTool={openAudioTool}
                    onUseVoice={chooseVoice}
                    onPrefill={prefill}
                    onNotice={notify}
                  />
                ) : page === "library" ? <LibraryPage tasks={tasks} onNotice={notify} /> : shell}
              </Suspense>
            </ErrorBoundary>
          </div>
        </main>
        {aiOpen && (
          <AIChatPanel
            settings={settings}
            onAiChange={(ai) => void persist({ ...settings, ai }, true).catch(handleOp)}
            onClose={() => setAiOpen(false)}
            onGoSettings={() => {
              setAiOpen(false);
              openSettings("ai");
            }}
          />
        )}
      </div>
      <TransportBar
        status={status}
        tasks={tasks}
        onOpenEngine={() => openSettings("engine")}
        onStartEngine={() => void startService()}
        onOpenLibrary={() => setPage("library")}
      />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={commands} />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <Dialog open={Boolean(missingModel)} onOpenChange={(open) => { if (!open) setMissingModelId(""); }}>
        <DialogContent>
          <DialogTitle>模型未下载</DialogTitle>
          <DialogDescription>
            所选模型“{missingModel?.pkg.display_name || missingModel?.pkg.id}”尚未下载完整，是否现在下载？
          </DialogDescription>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setMissingModelId("")}>取消</Button>
            <Button onClick={() => {
              if (!missingModel) return;
              try {
                enqueueModelDownload(missingModel.pkg, settings, status);
                void ensureCompanionsForModel(missingModel.pkg, settings).catch(() => undefined);
                setModelFocus(missingModel.pkg.id);
                setMissingModelId("");
                
                setPage("models");
              } catch (err) { handleOp(err); }
            }}>下载</Button>
          </div>
        </DialogContent>
      </Dialog>
      <AppUpdateDialog open={updateOpen} onOpenChange={setUpdateOpen} busy={busy || loraTrainingRunning} />
      <Dialog open={exitPrompt} onOpenChange={(next) => { if (!next) setExitPrompt(false); }}>
        <DialogContent>
          <DialogTitle>仍有任务进行中</DialogTitle>
          <DialogDescription>
            退出会停止本软件启动的引擎服务。未完成结果不会标为成功。
          </DialogDescription>
          <div className="mt-1 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setExitPrompt(false)}>
              返回
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setExitPrompt(false);
                setExitWhenIdle(true);
                notify("将在当前任务结束后退出");
              }}
            >
              任务结束后退出
            </Button>
            <Button variant="destructive" onClick={() => void tryExit(true)}>
              立即退出
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      </ErrorBoundary>
    </div>
    </AppActionsContext.Provider>
  );
}

function RenderProbe() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((n) => n + 1);
    window.addEventListener("audiodesk-inject-render", bump);
    const failStorage = () => {
      void loadHistory().catch((err) => {
        reportFault({
          message: err instanceof Error ? err.message : "储存失效",
          stack: err instanceof Error ? err.stack : undefined,
          code: "indexeddb",
        });
      });
    };
    window.addEventListener("audiodesk-inject-storage", failStorage);
    return () => {
      window.removeEventListener("audiodesk-inject-render", bump);
      window.removeEventListener("audiodesk-inject-storage", failStorage);
    };
  }, []);
  if (sessionStorage.getItem("audiodesk.injectRenderError") === "1") {
    throw new Error("受控渲染故障");
  }
  return null;
}
