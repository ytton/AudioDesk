import { getCurrentWindow } from "@tauri-apps/api/window";
import { AudioLines, Boxes, Clapperboard, Cpu, Layers, ListChecks, Music2, Settings2, SlidersHorizontal, Speech, UsersRound } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AIChatPanel } from "@/components/AIChatPanel";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { Player } from "@/components/Player";
import { ResolvePage } from "@/pages/ResolvePage";
import { VoiceLabPage, type VoiceLabSeed } from "@/pages/VoiceLabPage";
import { Titlebar } from "@/components/Titlebar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { convertFileSrc } from "@tauri-apps/api/core";
import { loadHistory, saveHistory } from "@/lib/db";
import { stopAudio } from "@/lib/audioPlayback";
import { packageById } from "@/lib/catalog";
import { unloadAll } from "@/lib/engineApi";
import { isUnderDir, sameEnginePath } from "@/lib/engineUpdate";
import { beginOperation, reportFault } from "@/lib/faults";
import { executeAudio, executeMusic, executeSfx, executeSpeech, replayKind } from "@/lib/jobs";
import { VOICES_CHANGED_EVENT } from "@/lib/aiTools";
import { enqueueModelDownload } from "@/lib/modelDownloads";
import { newCardTake, normalizeVoiceLanguage } from "@/lib/voiceCard";
import { useMcpBridge } from "@/lib/mcpBridge";
import { AppError, isCancelled, isFault, native, onEvent } from "@/lib/native";
import { queue } from "@/lib/queue";
import { retryCommit } from "@/lib/results";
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
import { AudioPage } from "@/pages/AudioPage";
import { LoraPage, type MusicLoraSeed } from "@/pages/LoraPage";
import { ModelsPage } from "@/pages/ModelsPage";
import { MusicPage } from "@/pages/MusicPage";
import { SettingsPage } from "@/pages/SettingsPage";
import { SfxPage } from "@/pages/SfxPage";
import { SpeechPage } from "@/pages/SpeechPage";
import { VoicesPage } from "@/pages/VoicesPage";

const NAV: { id: PageId; label: string; icon: typeof Speech }[] = [
  { id: "speech", label: "语音创作", icon: Speech },
  { id: "voicelab", label: "音色制作", icon: Layers },
  { id: "voices", label: "音色库", icon: UsersRound },
  { id: "sfx", label: "音效创作", icon: AudioLines },
  { id: "audio", label: "音频处理", icon: SlidersHorizontal },
  { id: "music", label: "音乐创作", icon: Music2 },
  { id: "lora", label: "LoRA 训练", icon: Cpu },
  { id: "davinci", label: "达芬奇", icon: Clapperboard },
  { id: "models", label: "模型管理", icon: Boxes },
];

const TITLES: Record<PageId, [string, string]> = {
  speech: ["语音创作", "用内置、角色卡或声音设计让文字开口"],
  voicelab: ["音色制作", "角色声音工作室 · 同一角色支持多国语种与多段语气"],
  voices: ["音色库", "角色声音卡档案 · 按语种与语气统一管理"],
  sfx: ["音效创作", "生成开门、打雷、环境氛围与视频拟音音效"],
  audio: ["音频处理", "转录、转换与修复你的音频"],
  music: ["音乐创作", "用描述与歌词创作音乐"],
  lora: ["LoRA 训练", "数据集自动打标 · 零 Python 原生联合训练 YuE2 LoRA · 管理本地适配器库"],
  davinci: ["达芬奇联动", "连接时间线，生成字幕与分离人声"],
  models: ["模型管理", "查找和管理适合当前任务的模型"],
  settings: ["设置", "安装、存储与 Windows 后台运行"],
};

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
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [probe, setProbe] = useState<EngineProbe | null>(null);
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [sample, setSample] = useState<ResourceSample | null>(null);
  const [page, setPage] = useState<PageId>("speech");
  const [speechMode, setSpeechMode] = useState<SpeechMode>("tts");
  const [voiceLabSeed, setVoiceLabSeed] = useState<VoiceLabSeed | null>(null);
  const [musicLoraSeed, setMusicLoraSeed] = useState<MusicLoraSeed | null>(null);
  const [loraTrainingRunning, setLoraTrainingRunning] = useState(false);
  const [audioTool, setAudioTool] = useState<AudioTool>("asr");
  const [voices, setVoices] = useState<VoiceEntry[]>([]);
  const [notice, setNotice] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [tasks, setTasks] = useState<AppTask[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [progress, setProgress] = useState("");
  const [engineDownloading, setEngineDownloading] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [exitPrompt, setExitPrompt] = useState(false);
  const [exitWhenIdle, setExitWhenIdle] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState(false);
  const [selectedVoiceId, setSelectedVoiceId] = useState("");
  const [reuse, setReuse] = useState<ReusePayload | null>(null);
  const [previewTask, setPreviewTask] = useState<AppTask | null>(null);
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
    setStatus(st);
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
      if (list.warning) setNotice(list.warning);
    } catch (err) {
      if (err instanceof AppError) setNotice(err.message);
    }
  }, []);

  useEffect(() => {
    return queue.subscribe(setTasks);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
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
      if (e.key === ",") {
        e.preventDefault();
        setPage("settings");
        return;
      }
      if (e.shiftKey && (e.key === "Q" || e.key === "q")) {
        e.preventDefault();
        void tryExit(false);
        return;
      }
      const map: Record<string, PageId> = {
        "1": "speech",
        "2": "voices",
        "3": "audio",
        "4": "music",
        "5": "lora",
        "6": "models",
      };
      const next = map[e.key];
      if (next) {
        e.preventDefault();
        setPage(next);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [diagnostics]);

  useEffect(() => {
    let unsubs: Array<() => void> = [];
    const onReleaseWarning = (event: Event) => setNotice((event as CustomEvent<string>).detail);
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
        setPage(!s.engine.activeVersionDir ? "settings" : s.lastPage || "speech");
        setSpeechMode(normalizeSpeechMode(s.lastSpeechMode));
        setAudioTool(s.lastAudioTool || "asr");
        if (s.closeToTray && !s.closeHintShown) {
          setNotice("关闭窗口会隐藏到托盘。从托盘选择退出才会停止本软件启动的服务。");
          void persist({ ...s, closeHintShown: true });
        }
        try {
          const history = await loadHistory();
          queue.restore(history);
          for (const t of history) await saveHistory(t);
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
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setBootError(message);
        reportFault({ message: `初始化失败：${message}`, stack: err instanceof Error ? err.stack : undefined });
      }
    })();
    void onEvent<string>("engine-log", (line) => setLogs((prev) => [...prev.slice(-400), line])).then((u) => unsubs.push(u));
    void onEvent<{ stage: string; downloaded: number; total: number; message: string }>("engine-progress", (p) => {
      setProgress(`${p.message} ${p.total ? Math.round((p.downloaded / p.total) * 100) : ""}`.trim());
      setEngineDownloading(p.stage !== "ready");
    }).then((u) => unsubs.push(u));
    void onEvent<string>("navigate", (p) => setPage(p as PageId)).then((u) => unsubs.push(u));
    void native.loraTrainStatus().then((snap) => setLoraTrainingRunning(snap.status === "running")).catch(() => undefined);
    void onEvent<LoraTrainSnapshot>("lora-train-update", (snap) => setLoraTrainingRunning(snap.status === "running")).then((u) => unsubs.push(u));
    void onEvent<null>("toggle-ai", () => setAiOpen((open) => !open)).then((u) => unsubs.push(u));
    void onEvent<string>("tray-action", (action) => {
      if (action === "start") void native.startService().then(setStatus).catch(handleOp);
      if (action === "stop") void native.stopService().then(setStatus).catch(handleOp);
      if (action === "unload") void unloadAll().catch(handleOp);
      if (action === "exit") void tryExit(false);
    }).then((u) => unsubs.push(u));
    void onEvent<{ message: string; details?: string; code?: string }>("native-fault", (p) => {
      reportFault({ message: p.message, details: p.details, source: "native", code: p.code });
    }).then((u) => unsubs.push(u));
    // 独立音乐播放器子窗口回传同步歌词/翻译、缺失模型下载请求与音频互斥事件
    void onEvent<{ id?: string; lyricSync?: SyncedLyricsData; warnings?: string[] }>("music-task-updated", (p) => {
      if (!p?.id) return;
      const patch: Partial<AppTask> = {};
      if (p.lyricSync) patch.lyricSync = p.lyricSync;
      if (Array.isArray(p.warnings)) patch.warnings = p.warnings.length ? p.warnings : undefined;
      if (Object.keys(patch).length) queue.update(p.id, patch);
    }).then((u) => unsubs.push(u));
    void onEvent<{ packageId?: string }>("music-player-need-model", (p) => {
      if (!p?.packageId) return;
      show_main_if_hidden();
      setMissingModelId(p.packageId);
    }).then((u) => unsubs.push(u));
    void onEvent<{ source?: string }>("audio-stop-others", (p) => {
      if (p?.source && p.source !== "main") stopAudio();
    }).then((u) => unsubs.push(u));
    const win = getCurrentWindow();
    const savePos = async () => {
      const size = await win.innerSize();
      const pos = await win.outerPosition();
      const maximized = await win.isMaximized();
      const factor = await win.scaleFactor();
      await native.saveWindowState({
        x: Math.round(pos.x / factor),
        y: Math.round(pos.y / factor),
        width: Math.round(size.width / factor),
        height: Math.round(size.height / factor),
        maximized,
      });
    };
    void win.onResized(() => void savePos()).then((u) => unsubs.push(u));
    void win.onMoved(() => void savePos()).then((u) => unsubs.push(u));
    const onVoicesChanged = () => {
      void refreshVoices();
    };
    window.addEventListener(VOICES_CHANGED_EVENT, onVoicesChanged);
    const timer = window.setInterval(() => void refreshStatus().catch(() => undefined), 4000);
    return () => {
      window.removeEventListener("model-release-warning", onReleaseWarning);
      window.removeEventListener(VOICES_CHANGED_EVENT, onVoicesChanged);
      unsubs.forEach((u) => u());
      window.clearInterval(timer);
    };
  }, [refreshStatus, refreshVoices]);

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
    setNotice(err instanceof Error ? err.message : String(err));
  }

  async function startService() {
    try {
      setNotice("正在启动引擎服务…");
      const st = await native.startService();
      setStatus(st);
      setNotice(st.healthy ? "服务已就绪" : "服务已启动");
      setLogs(await native.engineLogs());
    } catch (err) {
      handleOp(err);
      setLogs(await native.engineLogs().catch(() => []));
    }
  }

  const busy = tasks.some((t) => ["queued", "running", "loading", "saving", "pausing", "cancelling"].includes(t.status));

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
      const snapshot = { ...task.snapshot, resumeDir: task.pendingDir || undefined };
      queue.enqueue(task.kind, title, snapshot, (next, signal) => executeSpeech(next, signal, settings, voices));
    } else if (kind === "music") {
      queue.enqueue("music", title, task.snapshot, (next, signal) =>
        executeMusic(next, signal, settings).then((patch) => {
          if (patch.warnings?.length) setNotice(`音乐已生成，但有提醒：${patch.warnings.join("；")}`);
          return patch;
        }),
      );
    } else if (kind === "sfx") {
      queue.enqueue("sfx", title, task.snapshot, (next, signal) => executeSfx(next, signal, settings));
    } else if (kind === "audio") {
      queue.enqueue(task.kind, title, task.snapshot, (next, signal) => executeAudio(next, signal, settings, voices));
    }
    setNotice("已按原参数重新排队");
  }
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    if (exitWhenIdle && !busy) {
      setExitWhenIdle(false);
      void tryExit(true);
    }
  }, [exitWhenIdle, busy]);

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

  const title = TITLES[page];

  const shell = useMemo(() => {
    if (!settings || !status) return null;
    if (page === "speech")
      return (
        <SpeechPage
          settings={settings}
          mode={speechMode}
          onMode={setSpeechMode}
          voices={voices}
          selectedVoiceId={selectedVoiceId}
          onSelectedVoiceConsumed={() => setSelectedVoiceId("")}
          onNotice={setNotice}
          onNeedModel={setMissingModelId}
          onBrowseModels={() => setPage("models")}
          onRetry={retryTask}
          reuse={reuse}
          onReuseConsumed={() => setReuse(null)}
          onVoicesRefresh={() => void refreshVoices()}
          onMakeCard={(seed) => {
            // 临时参考音频或声音设计成品一键带去音色制作，落成正式角色音色卡。
            if (seed.source) {
              const fileName = seed.name ?? "";
              setVoiceLabSeed({
                mode: "new",
                name: fileName.replace(/\.[^.]+$/, ""),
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
          }}
        />
      );
    if (page === "voicelab")
      return (
        <VoiceLabPage
          settings={settings}
          voices={voices}
          onNotice={setNotice}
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
          onNotice={setNotice}
          onNeedModel={setMissingModelId}
          onCreateVoice={() => {
            setVoiceLabSeed({ mode: "new" });
            setPage("voicelab");
          }}
          onManageInLab={(voiceId) => {
            setVoiceLabSeed({ mode: "append", appendTo: voiceId });
            setPage("voicelab");
          }}
          onUse={(id) => {
            // 「用于创作」= 拿这张角色卡去生成，进文字配音并把音色来源切到音色库。
            setSelectedVoiceId(id);
            setSpeechMode("tts");
            setPage("speech");
            const voice = voices.find((item) => item.id === id);
            setNotice(`已选用角色音色「${voice?.displayName || id}」，可按语种与语气克隆`);
          }}
        />
      );
    if (page === "sfx")
      return (
        <SfxPage
          settings={settings}
          onNotice={setNotice}
          onNeedModel={setMissingModelId}
          onRetry={retryTask}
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
          onNotice={setNotice}
          onNeedModel={setMissingModelId}
          onRetry={retryTask}
          reuse={reuse}
          onReuseConsumed={() => setReuse(null)}
        />
      );
    if (page === "music")
      return (
        <MusicPage
          settings={settings}
          onNotice={setNotice}
          onNeedModel={setMissingModelId}
          onRetry={retryTask}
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
          onNotice={setNotice}
          onNeedModel={setMissingModelId}
          onApplyToMusic={(seed) => {
            setMusicLoraSeed(seed);
            setPage("music");
          }}
        />
      );
    if (page === "davinci")
      return <ResolvePage settings={settings} onNotice={setNotice} onNeedModel={setMissingModelId} />;
    if (page === "models")
      return <ModelsPage settings={settings} status={status} onNotice={setNotice} onGoSettings={() => setPage("settings")}
        focusPackageId={modelFocus} onFocusConsumed={() => setModelFocus("")} />;
    return (
      <SettingsPage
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
        onCheckUpdate={() => setNotice("已检查 GitHub 正式版")}
        onDownloadEngine={(url, dest) => {
          queue.enqueue(
            "engine",
            "更新引擎",
            { url, dest },
            async (_task, signal) => {
              setEngineDownloading(true);
              try {
                const cur = await native.getSettings();
                const oldActive = cur.engine.activeVersionDir;
                const replacingActive = sameEnginePath(oldActive, dest);
                if (replacingActive) {
                  const st = await native.serviceStatus();
                  if (st.pid) await native.stopService();
                }
                const p = await native.downloadEngine(url, dest);
                if (signal.cancelled()) return { status: "cancelled" };
                const probe = await native.activateEngine(dest, false);
                setProbe(probe);
                setSettings(await native.getSettings());
                await refreshStatus();
                let note = `已更新到 ${probe.version || probe.path}`;
                if (!replacingActive && oldActive) {
                  if (isUnderDir(cur.engine.installRoot, oldActive)) {
                    try {
                      await native.deleteEngine(oldActive);
                      note += "，旧版本目录已删除";
                    } catch {
                      // 旧目录删除失败时保留，可在列表中手动删除
                    }
                  } else {
                    note += "；原目录在安装目录之外，未自动删除";
                  }
                }
                setNotice(note);
                return { resultDir: p.path };
              } finally {
                setEngineDownloading(false);
              }
            },
            { onCancel: () => void native.cancelEngineDownload() },
          );
        }}
        onDeleteEngine={async (dir) => {
          try {
            await native.deleteEngine(dir);
            const s = await native.getSettings();
            setSettings(s);
            setProbe(s.engine.activeVersionDir ? await native.probe(s.engine.activeVersionDir).catch(() => null) : null);
            await refreshStatus();
            setNotice("已删除引擎目录");
          } catch (err) {
            handleOp(err);
          }
        }}
        onAttach={async () => {
          const dir = await native.pickFolder("选择 audiocpp_server.exe 所在目录");
          if (!dir) return;
          if (busyRef.current) {
            setNotice("任务进行中，不能切换引擎");
            return;
          }
          try {
            const p = await native.activateEngine(dir, busyRef.current);
            setProbe(p);
            setSettings(await native.getSettings());
            setNotice(`已接入 ${p.version || p.path}`);
            await refreshStatus();
          } catch (err) {
            handleOp(err);
          }
        }}
        onSwitchEngine={async (dir) => {
          if (busyRef.current) {
            setNotice("任务进行中，不能切换引擎");
            return;
          }
          try {
            const p = await native.activateEngine(dir, busyRef.current);
            setProbe(p);
            setSettings(await native.getSettings());
            setNotice(`已切换到 ${p.version || p.path}`);
            await refreshStatus();
          } catch (err) {
            handleOp(err);
          }
        }}
        onRefreshSample={() => void native.sample().then(setSample).catch(handleOp)}
        diagnostics={diagnostics}
      />
    );
  }, [settings, status, page, speechMode, audioTool, voices, probe, hardware, sample, logs, progress, engineDownloading, persist, refreshVoices, diagnostics, selectedVoiceId, reuse, modelFocus, voiceLabSeed]);

  if (bootError) {
    return (
      <div className="flex h-full flex-col">
        <Titlebar />
        <div className="grid flex-1 place-content-center gap-2 bg-surface p-8 text-center">
          <p>无法完成初始化</p>
          <p className="text-[12px] text-muted-foreground">{bootError}</p>
        </div>
      </div>
    );
  }

  if (!ready || !settings || !status) {
    return (
      <div className="flex h-full flex-col">
        <Titlebar />
        <div className="grid flex-1 place-content-center bg-surface text-muted-foreground">正在读取配置与设备信息…</div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <Titlebar onToggleAi={() => setAiOpen((open) => !open)} />
      <ErrorBoundary variant="page">
      <RenderProbe />
      <div className="flex min-h-0 flex-1">
        <nav className="flex w-[170px] shrink-0 flex-col gap-[5px] border-r border-border bg-chrome px-[9px] pb-3 pt-4">
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = page === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? "page" : undefined}
                className={`flex min-h-[39px] items-center gap-2 rounded-[8px] px-3 py-[9px] text-left ${active ? "bg-accent text-[#1b5ecf]" : "text-foreground hover:bg-[#e9edf2]"}`}
                onClick={() => setPage(item.id)}
              >
                <Icon className="size-4" />
                <span className="flex-1 truncate">{item.label}</span>
                {item.id === "lora" && loraTrainingRunning && (
                  <span
                    className="size-2 shrink-0 animate-pulse rounded-full bg-emerald-500"
                    title="LoRA 训练正在后台运行"
                  />
                )}
              </button>
            );
          })}
          <div className="mt-auto border-t border-border pt-3">
            <button
              type="button"
              aria-current={page === "settings" ? "page" : undefined}
              className={`flex min-h-[39px] w-full items-center gap-2 rounded-[8px] px-3 py-[9px] text-left ${page === "settings" ? "bg-accent text-[#1b5ecf]" : "text-foreground hover:bg-[#e9edf2]"}`}
              onClick={() => setPage("settings")}
            >
              <Settings2 className="size-4" />
              设置
            </button>
            <p className="px-3 pb-1 pt-3.5 text-[12px] text-muted-foreground">本地音频工作台</p>
          </div>
        </nav>
        <div className="flex min-w-0 flex-1 flex-col bg-surface">
          <div className="flex shrink-0 items-center justify-between gap-3 px-[22px] pt-[21px]">
            <div className="grid gap-[3px]">
              <h1 className="text-[18px] font-medium leading-none">{title[0]}</h1>
              <p className="text-[12px] text-muted-foreground">{title[1]}</p>
            </div>
            <Button variant="outline" onClick={() => setDrawer((v) => !v)}>
              <ListChecks /> 任务与历史
            </Button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col px-[22px] pb-[21px] pt-[18px]">{shell}</div>
          {notice && <p className="mx-[22px] mb-2 rounded-[6px] bg-accent px-3 py-[9px] text-[12px] text-[#2459aa]">{notice}</p>}
          {drawer && (
            <section className="border-t border-border bg-drawer px-[22px] py-[17px]">
              <div className="mb-2 flex items-center justify-between">
                <strong className="font-medium">任务与历史</strong>
                <button type="button" className="text-[12px] text-muted-foreground" onClick={() => setDrawer(false)}>
                  收起
                </button>
              </div>
              <div className="tool-scroll max-h-44">
                {tasks.length === 0 && <p className="text-[12px] text-muted-foreground">暂无任务。</p>}
                {tasks.map((t) => (
                  <div key={t.id} className="flex items-center justify-between gap-3 border-b border-border py-2 last:border-0">
                    <div className="min-w-0">
                      <div className="font-medium">{t.title}</div>
                      <p className="text-[12px] text-muted-foreground">
                        {statusLabel(t.status)} {t.error ?? ""}
                      </p>
                      {t.historyError && <p role="status" className="text-[12px] text-warning">{t.historyError}</p>}
                    </div>
                    <div className="flex shrink-0 gap-2">
                      {Boolean(t.resultPath || t.tracks?.length) && (
                        <Button size="sm" variant="outline" onClick={() => setPreviewTask(t)}>
                          试听
                        </Button>
                      )}
                      {t.resultDir && (
                        <Button size="sm" variant="outline" onClick={() => void native.openPath(t.resultDir!)}>
                          打开
                        </Button>
                      )}
                      {t.pendingDir && t.saveError && t.status === "failed" && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={async () => {
                            const dir = await native.pickFolder("选择结果保存目录");
                            if (!dir) return;
                            void retryCommit(t, dir).then((patch) => queue.update(t.id, patch)).catch(handleOp);
                          }}
                        >
                          重新保存
                        </Button>
                      )}
                      {["failed", "cancelled", "interrupted"].includes(t.status) && replayKind(t) && replayKind(t) !== "download" && (
                        <Button size="sm" variant="outline" onClick={() => retryTask(t)}>
                          重试
                        </Button>
                      )}
                      {t.snapshot && (
                        <Button size="sm" variant="outline" onClick={() => reuseTask(t)}>
                          复用
                        </Button>
                      )}
                      {["queued", "running", "loading", "pausing", "cancelling"].includes(t.status) && !["pausing", "cancelling"].includes(t.status) && (
                        <Button size="sm" variant="outline" onClick={() => queue.requestCancel(t.id)}>
                          取消
                        </Button>
                      )}
                      {t.status === "pausing" && (
                        <Button size="sm" variant="outline" disabled>
                          暂停中
                        </Button>
                      )}
                      {t.status === "cancelling" && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void native.stopService().then(setStatus).catch(handleOp)}
                        >
                          停止服务
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
        {aiOpen && (
          <AIChatPanel
            settings={settings}
            onAiChange={(ai) => void persist({ ...settings, ai }, true).catch(handleOp)}
            onClose={() => setAiOpen(false)}
            onGoSettings={() => {
              setAiOpen(false);
              setPage("settings");
            }}
          />
        )}
      </div>
      <footer className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-t border-border bg-chrome px-[13px] py-[7px] text-[12px] text-muted-foreground">
        <button type="button" className="flex min-h-[26px] items-center gap-2 px-1" onClick={() => setPage("settings")}>
          <span className={`size-1.5 rounded-full ${status.healthy ? "bg-success" : "bg-[#8a94a2]"}`} />
          {status.healthy ? `服务就绪 · ${status.backend || ""}` : lifecycleFooter(status.lifecycle)}
        </button>
        <span>模型按需加载 · 任务结束后自动释放</span>
        <button type="button" className="min-h-[26px] px-1" onClick={() => setDrawer(true)}>
          任务 {tasks.filter((t) => ["queued", "running", "loading", "saving", "pausing", "cancelling"].includes(t.status)).length}
        </button>
      </footer>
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
                setModelFocus(missingModel.pkg.id);
                setMissingModelId("");
                setNotice("");
                setPage("models");
              } catch (err) { handleOp(err); }
            }}>下载</Button>
          </div>
        </DialogContent>
      </Dialog>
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
                setNotice("将在当前任务结束后退出");
              }}
            >
              任务结束后退出
            </Button>
            <Button variant="outline" onClick={() => void tryExit(true)}>
              立即退出
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(previewTask)} onOpenChange={(open) => { if (!open) setPreviewTask(null); }}>
        <DialogContent>
          <DialogTitle>试听结果</DialogTitle>
          <DialogDescription>{previewTask?.title}</DialogDescription>
          {(previewTask?.tracks?.length ? previewTask.tracks : previewTask?.resultPath ? [{ name: "audio.wav", path: previewTask.resultPath, url: previewTask.audioUrl || convertFileSrc(previewTask.resultPath) }] : []).map((track) => (
            <div key={track.path} className="mt-2">
              <p className="text-[12px] text-secondary">{track.name}</p>
              <Player src={track.url || convertFileSrc(track.path)} />
            </div>
          ))}
        </DialogContent>
      </Dialog>
      </ErrorBoundary>
    </div>
  );
}

function RenderProbe() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((n) => n + 1);
    window.addEventListener("audiodesk-inject-render", bump);
    window.addEventListener("audiodesk-inject-storage", () => {
      void loadHistory().catch((err) => {
        reportFault({
          message: err instanceof Error ? err.message : "储存失效",
          stack: err instanceof Error ? err.stack : undefined,
          code: "indexeddb",
        });
      });
    });
    return () => window.removeEventListener("audiodesk-inject-render", bump);
  }, []);
  if (sessionStorage.getItem("audiodesk.injectRenderError") === "1") {
    throw new Error("受控渲染故障");
  }
  return null;
}

function statusLabel(s: string) {
  const map: Record<string, string> = {
    queued: "排队",
    loading: "加载中",
    running: "执行中",
    saving: "保存中",
    pausing: "正在暂停",
    cancelling: "取消请求中，等待引擎结束",
    paused: "已暂停",
    completed: "完成",
    failed: "失败",
    cancelled: "已取消",
    interrupted: "中断",
  };
  return map[s] || s;
}

function lifecycleFooter(v: string) {
  const map: Record<string, string> = {
    notInstalled: "引擎未安装",
    stopped: "服务未启动",
    starting: "正在启动",
    ready: "服务就绪",
    crashed: "服务异常退出",
    stopping: "正在停止",
  };
  return map[v] || v;
}

