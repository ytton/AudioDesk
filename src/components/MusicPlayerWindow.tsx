import "@/styles/player.css";
import { Mark, WindowControls } from "@/components/Titlebar";
import { ModelCredit } from "@/components/ModelCredit";
import { WaveCanvas } from "@/components/WaveCanvas";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AudioLines,
  Copy,
  Download,
  FolderOpen,
  Languages,
  Loader2,
  Minus,
  Pause,
  Pin,
  PinOff,
  Play,
  Plus,
  Repeat,
  Repeat1,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openContextMenu } from "@/lib/contextMenu";
import { fileEntries } from "@/lib/fileActions";
import { sampleWaveform } from "@/lib/audioWaveform";
import { familyById, packageById } from "@/lib/catalog";
import { loadHistory, saveHistory } from "@/lib/db";
import {
  activeLyricAt,
  estimateLyricsTimeline,
  formatLyricsToLrc,
  mergeLyricsTranslations,
  musicTaskTitle,
  parseLrcLyrics,
  syncMusicLyricsWithModel,
  translateLyricsToChinese,
} from "@/lib/musicLyricsSync";
import { clockTime, dayLabel, workTracks } from "@/lib/library";
import { controlMusicPlayer, musicPlaylist, musicTaskOfTrack, musicTrack, PLAYER_STATE_EVENT, snapshotPosition, type PlayerSnapshot } from "@/lib/musicPlayerLink";
import { DEFAULT_PLAYER_VOLUME, LOOP_LABELS, nextLoop, sectionLabel } from "@/lib/musicPlayerView";
import { AppError, native, onEvent } from "@/lib/native";
import { notify } from "@/lib/notify";
import { PLAYBACK_RATES } from "@/lib/player";
import { resultActionError } from "@/lib/taskResults";
import type { AppTask, Settings, SyncedLyricsData } from "@/lib/types";
import { formatDuration } from "@/lib/utils";

const WAVE_BARS = 220;
const TICK_MS = 33;
/** 拖音量时本地先动，这段时间内不理会主窗口回传的旧值 */
const VOLUME_ECHO_MS = 400;

function syncSourceLabel(
  source: SyncedLyricsData["source"],
  hasLyrics: boolean,
  instrumental: boolean,
  model?: string,
): { text: string; tone: "exact" | "smart" | "muted" } {
  if (instrumental && !hasLyrics) return { text: "纯音乐", tone: "muted" };
  if (!hasLyrics) return { text: "暂无歌词", tone: "muted" };
  const isMoss = Boolean(model && /moss/i.test(model));
  if (source === "lrc") return { text: "LRC 精准同步", tone: "exact" };
  if (source === "aligned") return { text: isMoss ? "MOSS 时间线对齐" : "AI 精准对齐", tone: "exact" };
  if (source === "asr") return { text: isMoss ? "MOSS 识别同步" : "AI 识别同步", tone: "exact" };
  if (source === "score") return { text: "乐谱段落同步", tone: "smart" };
  return { text: "智能节奏估算", tone: "smart" };
}

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim() || "lyrics";
}

function initialTaskIdFromUrl(): string {
  return new URLSearchParams(window.location.search).get("taskId") || "";
}

/**
 * 独立原生 Tauri 子窗口音乐播放器（label = "music-player"）。
 * 与主窗口共享 IndexedDB 任务历史，并通过 Tauri 事件与主窗口实时同步歌单、译文和对齐。
 * 这里不发声：声音始终由主窗口的 player 播放，本窗口只显示状态、发送操作（见 musicPlayerLink）。
 */
const showNotice = (message: string) => notify(message);

export function MusicPlayerWindow() {
  const lyricsViewportRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const currentRowRef = useRef<HTMLButtonElement>(null);
  const userScrollUntilRef = useRef(0);

  const [ready, setReady] = useState(false);
  const [tasks, setTasks] = useState<AppTask[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string>(initialTaskIdFromUrl);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [pinned, setPinned] = useState(false);

  const [trackIndex, setTrackIndex] = useState(0);
  const [remote, setRemote] = useState<PlayerSnapshot | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [volume, setVolume] = useState(DEFAULT_PLAYER_VOLUME);
  const [muted, setMuted] = useState(false);
  const volumeTouchedRef = useRef(0);
  const [hoverTime, setHoverTime] = useState<{ ratio: number; time: number } | null>(null);
  const [decodedPcm, setDecodedPcm] = useState<{ samples: Float32Array; sampleRate: number } | null>(null);
  const [diskLrc, setDiskLrc] = useState<SyncedLyricsData | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncStage, setSyncStage] = useState("");
  const [translating, setTranslating] = useState(false);
  const [translateStage, setTranslateStage] = useState("");
  const [showTranslation, setShowTranslation] = useState(true);
  const [offsetSec, setOffsetSec] = useState(0);
  const [scrolledAway, setScrolledAway] = useState(false);

  const refreshFromStorage = useCallback(async (preferredId?: string) => {
    try {
      const playable = musicPlaylist(await loadHistory());
      setTasks(playable);
      if (preferredId) {
        setActiveTaskId(preferredId);
      } else {
        setActiveTaskId((current) => {
          if (current && playable.some((item) => item.id === current)) return current;
          return playable[0]?.id || "";
        });
      }
    } catch (error) {
      resultActionError(error, showNotice);
    }
  }, []);

  // 初始化窗口状态、加载歌单与配置，并订阅跨窗口事件
  useEffect(() => {
    let active = true;
    const unsubs: (() => void)[] = [];
    const win = getCurrentWindow();

    void (async () => {
      try {
        const [s, isTop] = await Promise.all([
          native.getSettings(),
          win.isAlwaysOnTop().catch(() => false),
        ]);
        if (!active) return;
        setSettings(s);
        setPinned(isTop);
        await refreshFromStorage(initialTaskIdFromUrl());
      } finally {
        if (active) setReady(true);
      }
    })();

    void onEvent<string>("music-player-load", (taskId) => {
      void refreshFromStorage(taskId);
    }).then((u) => unsubs.push(u));

    void onEvent<unknown>("music-tasks-changed", () => {
      void refreshFromStorage();
    }).then((u) => unsubs.push(u));

    void onEvent<PlayerSnapshot>(PLAYER_STATE_EVENT, (snapshot) => {
      setRemote(snapshot);
      if (Date.now() - volumeTouchedRef.current < VOLUME_ECHO_MS) return;
      setVolume(snapshot.volume);
      setMuted(snapshot.muted);
    }).then((u) => {
      unsubs.push(u);
      controlMusicPlayer({ action: "report" });
    });

    return () => {
      active = false;
      unsubs.forEach((u) => u());
    };
  }, [refreshFromStorage]);

  const task = useMemo(
    () => tasks.find((item) => item.id === activeTaskId) ?? tasks[0] ?? null,
    [tasks, activeTaskId],
  );
  const tracks = useMemo(() => (task ? workTracks(task) : []), [task]);
  const activeTrack = tracks[Math.min(trackIndex, Math.max(0, tracks.length - 1))];
  const audioSrc = activeTrack?.url ?? "";
  // 主窗口正在放的是不是这里显示的这一首；不是（比如在试听音色）就按停止显示
  const live = remote?.track && remote.track.path === activeTrack?.path ? remote : null;
  const playing = Boolean(live?.playing);
  const duration = live?.duration || (decodedPcm ? decodedPcm.samples.length / decodedPcm.sampleRate : 0);
  const rate = remote?.rate ?? 1;
  const loopMode = remote?.loop ?? "list";
  const title = task ? musicTaskTitle(task) : "";
  const rawLyrics = String(task?.snapshot.lyrics || "").trim();
  const instrumental = Boolean(task?.snapshot.instrumental);
  const cover = Boolean(task && (task.snapshot.mode === "cover" || String(task.snapshot.route || "").startsWith("cover")));
  const promptText = String(task?.snapshot.prompt || "").trim();
  const coverScore = String(task?.snapshot.coverScore || "").trim();
  const bpm = String(task?.snapshot.bpm || "").trim();
  const keyscale = String(task?.snapshot.keyscale || "").trim();
  const modelName = useMemo(() => {
    if (!task) return "";
    const pkgHit = packageById(String(task.snapshot.packageId || ""));
    if (pkgHit) return pkgHit.family.display_name;
    return familyById(String(task.snapshot.family || ""))?.display_name || String(task.snapshot.family || "");
  }, [task]);

  const currentTaskPos = useMemo(() => (task ? tasks.findIndex((item) => item.id === task.id) : -1), [task, tasks]);
  const canSwitch = tasks.length > 1 && currentTaskPos >= 0;

  // 同步原生窗口标题
  useEffect(() => {
    const winTitle = title ? `${title} · AudioDesk 播放器` : "AudioDesk 音乐播放器";
    document.title = winTitle;
    void getCurrentWindow().setTitle(winTitle).catch(() => undefined);
  }, [title]);

  // 切换曲目时重置曲目局部状态
  useEffect(() => {
    setDecodedPcm(null);
    setDiskLrc(null);
    setShowTranslation(true);
    setOffsetSec(task?.lyricSync?.offsetSec ?? 0);
    setScrolledAway(false);
    userScrollUntilRef.current = 0;
  }, [task?.id]);

  // 主窗口换了歌（列表循环、在主界面点了别的作品），这里跟着切过去
  const remotePath = remote?.track?.path;
  const remoteIsSong = remote?.track?.kind === "music";
  const remoteTask = useMemo(() => musicTaskOfTrack(tasks, remotePath), [tasks, remotePath]);
  useEffect(() => {
    if (!remoteTask) return;
    setActiveTaskId(remoteTask.id);
    setTrackIndex(Math.max(0, workTracks(remoteTask).findIndex((track) => track.path === remotePath)));
  }, [remoteTask?.id, remotePath]);
  // 刚生成的歌可能还不在歌单里，重新读一次
  useEffect(() => {
    if (ready && remoteIsSong && !remoteTask) void refreshFromStorage();
  }, [ready, remoteIsSong, remotePath, refreshFromStorage]);

  // 尝试读取同目录下的 lyrics.lrc
  useEffect(() => {
    if (!task?.resultDir || task.lyricSync?.lines.length) return;
    let cancelled = false;
    void native
      .readText(`${task.resultDir}\\lyrics.lrc`)
      .then((text) => {
        if (cancelled) return;
        const parsed = parseLrcLyrics(text, duration || undefined);
        if (parsed?.length) {
          setDiskLrc({ source: "lrc", lines: parsed });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [task?.id, task?.resultDir, task?.lyricSync?.lines.length, duration]);

  // 解码 PCM 用于波形与即时声学入唱点估算
  useEffect(() => {
    setDecodedPcm(null);
    if (!audioSrc) return;
    let cancelled = false;
    void (async () => {
      const response = await fetch(audioSrc);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const context = new AudioContext();
      try {
        const buffer = await context.decodeAudioData(await response.arrayBuffer());
        if (cancelled) return;
        const len = buffer.length;
        const mono = new Float32Array(len);
        const channels = buffer.numberOfChannels;
        for (let c = 0; c < channels; c += 1) {
          const data = buffer.getChannelData(c);
          for (let i = 0; i < len; i += 1) mono[i] += data[i] / channels;
        }
        const next = { samples: mono, sampleRate: buffer.sampleRate };
        setDecodedPcm(next);
      } finally {
        await context.close().catch(() => undefined);
      }
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [audioSrc]);

  // 歌词估算本来就要整首解码，波形直接用同一份数据，不再解第二遍
  const waveBars = useMemo(() => (decodedPcm ? sampleWaveform(decodedPcm.samples, WAVE_BARS) : []), [decodedPcm]);

  const syncedLyrics: SyncedLyricsData = useMemo(() => {
    if (task?.lyricSync?.lines.length) {
      return task.lyricSync;
    }
    if (diskLrc?.lines.length) {
      return diskLrc;
    }
    if (!rawLyrics) {
      return { source: "estimated", lines: [] };
    }
    return estimateLyricsTimeline(rawLyrics, duration || 180, {
      samples: decodedPcm?.samples,
      sampleRate: decodedPcm?.sampleRate,
      coverScore: coverScore || undefined,
    });
  }, [task?.lyricSync, diskLrc, rawLyrics, duration, decodedPcm, coverScore]);

  const hasTranslation = useMemo(
    () => syncedLyrics.lines.some((line) => Boolean(line.translation?.trim())),
    [syncedLyrics.lines],
  );

  const { index: activeLineIndex, progress: activeLineProgress } = useMemo(
    () => activeLyricAt(syncedLyrics.lines, currentTime, offsetSec),
    [syncedLyrics.lines, currentTime, offsetSec],
  );

  const persistTaskLyricSync = useCallback(
    (targetTask: AppTask, nextSync: SyncedLyricsData, resolvedKind?: "sync" | "translate") => {
      let nextWarnings = targetTask.warnings;
      if (resolvedKind && nextWarnings?.length) {
        const pattern = resolvedKind === "sync"
          ? /歌词时间线|已跳过后续歌词/
          : /中文双语翻译|中文双语歌词翻译|已跳过后续歌词/;
        nextWarnings = nextWarnings.filter((item) => !pattern.test(item));
      }
      const normalizedWarnings = nextWarnings?.length ? nextWarnings : undefined;
      const updated: AppTask = { ...targetTask, lyricSync: nextSync, warnings: normalizedWarnings };
      setTasks((prev) => prev.map((item) => (item.id === targetTask.id ? updated : item)));
      void saveHistory(updated).catch(() => undefined);
      void emit("music-task-updated", {
        id: targetTask.id,
        lyricSync: nextSync,
        ...(resolvedKind ? { warnings: normalizedWarnings ?? [] } : {}),
      }).catch(() => undefined);
    },
    [],
  );

  const playTask = useCallback((next: AppTask, index = 0) => {
    const track = musicTrack(next, index);
    if (!track) return;
    setActiveTaskId(next.id);
    setTrackIndex(index);
    controlMusicPlayer({ action: "play", track, from: 0 });
  }, []);

  const switchTrack = (delta: number) => {
    if (canSwitch) playTask(tasks[(currentTaskPos + delta + tasks.length) % tasks.length]);
  };

  // 进度由上一条广播推算，限到约 30fps
  useEffect(() => {
    if (!live) {
      setCurrentTime(0);
      return;
    }
    setCurrentTime(snapshotPosition(live));
    if (!live.playing) return;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      if (now - last >= TICK_MS) {
        last = now;
        setCurrentTime(snapshotPosition(live));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [live]);

  // 切歌后让播放列表里的当前曲目保持可见
  useEffect(() => {
    currentRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [task?.id, ready]);

  // 自动将当前句平滑滚动到歌词视口中央
  const scrollToActiveLine = useCallback((index: number, behavior: ScrollBehavior = "smooth") => {
    const viewport = lyricsViewportRef.current;
    const el = lineRefs.current[index];
    if (!viewport || !el) return;
    const targetTop = el.offsetTop - viewport.clientHeight * 0.42 + el.clientHeight * 0.5;
    viewport.scrollTo({ top: Math.max(0, targetTop), behavior });
  }, []);

  useEffect(() => {
    if (activeLineIndex < 0) return;
    if (Date.now() < userScrollUntilRef.current) return;
    setScrolledAway(false);
    scrollToActiveLine(activeLineIndex, "smooth");
  }, [activeLineIndex, scrollToActiveLine]);

  const playFrom = useCallback((seconds?: number) => {
    const track = task && musicTrack(task, trackIndex);
    if (track) controlMusicPlayer({ action: "play", track, from: seconds });
  }, [task, trackIndex]);

  const isLive = Boolean(live);
  const togglePlay = useCallback(() => {
    if (isLive) controlMusicPlayer({ action: "toggle" });
    else playFrom();
  }, [isLive, playFrom]);

  const seekTo = useCallback(
    (seconds: number) => {
      const target = Math.max(0, duration > 0 ? Math.min(duration, seconds) : seconds);
      if (isLive) controlMusicPlayer({ action: "seek", seconds: target });
      else playFrom(target);
    },
    [duration, isLive, playFrom],
  );

  const updateVolume = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(1, next));
    volumeTouchedRef.current = Date.now();
    setVolume(clamped);
    if (clamped > 0) setMuted(false);
    controlMusicPlayer({ action: "volume", volume: clamped });
  }, []);

  const silent = muted || volume === 0;
  const toggleMute = useCallback(() => controlMusicPlayer({ action: "mute", muted: !silent }), [silent]);

  const nudgeOffset = useCallback(
    (delta: number) => {
      const next = Math.round((offsetSec + delta) * 10) / 10;
      const clamped = Math.max(-15, Math.min(15, next));
      setOffsetSec(clamped);
      if (task) {
        const base = task.lyricSync?.lines.length ? task.lyricSync : syncedLyrics;
        if (base.lines.length) {
          persistTaskLyricSync(task, { ...base, offsetSec: clamped });
        }
      }
    },
    [offsetSec, task, syncedLyrics, persistTaskLyricSync],
  );

  const resetOffset = useCallback(() => {
    setOffsetSec(0);
    if (task?.lyricSync) {
      persistTaskLyricSync(task, { ...task.lyricSync, offsetSec: 0 });
    }
  }, [task, persistTaskLyricSync]);

  // 全局窗口快捷键：Space 播放/暂停，左右快退/快进，上下调音量，M 静音
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // 焦点在波形上时它自己已经处理过空格和方向键
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if (event.code === "Space" || event.key === " ") {
        event.preventDefault();
        togglePlay();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        seekTo(currentTime - 5);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        seekTo(currentTime + 5);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        updateVolume(volume + 0.05);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        updateVolume(volume - 0.05);
      } else if (event.key === "m" || event.key === "M") {
        event.preventDefault();
        toggleMute();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [togglePlay, seekTo, currentTime, updateVolume, volume, toggleMute]);

  async function runPrecisionSync() {
    if (!task || !activeTrack || syncing || translating) return;
    setSyncing(true);
    setSyncStage("准备分析音频…");
    try {
      const latestSettings = await native.getSettings().catch(() => settings);
      if (!latestSettings) return;
      setSettings(latestSettings);
      const aligned = await syncMusicLyricsWithModel({
        audioPath: activeTrack.path,
        rawLyrics,
        durationSec: duration || 180,
        settings: latestSettings,
        onStage: setSyncStage,
      });
      const preservedLines = mergeLyricsTranslations(aligned.lines, syncedLyrics.lines);
      const nextSync: SyncedLyricsData = {
        ...aligned,
        lines: preservedLines,
        translationModel: syncedLyrics.translationModel,
        offsetSec: 0,
      };
      setOffsetSec(0);
      setDiskLrc(null);
      persistTaskLyricSync(task, nextSync, "sync");
      if (task.resultDir && preservedLines.length) {
        const lrc = formatLyricsToLrc(preservedLines, { title, artist: modelName || "AudioDesk" });
        void native.writeText(`${task.resultDir}\\lyrics.lrc`, lrc).catch(() => undefined);
      }
      const matchedCount = preservedLines.filter((line) => line.matched).length;
      const usedModel = aligned.model || "本地转录模型";
      showNotice(
        rawLyrics
          ? `已用 ${usedModel} 完成时间线对齐（命中 ${matchedCount}/${preservedLines.length} 句）。`
          : `已用 ${usedModel} 从歌曲识别并同步歌词。`,
      );
    } catch (error) {
      if (error instanceof AppError && error.payload.code === "model_missing") {
        const pkgId = error.payload.details || "";
        if (pkgId) {
          void emit("music-player-need-model", { packageId: pkgId }).catch(() => undefined);
          void native.showMainWindow().catch(() => undefined);
          showNotice("已切换到主窗口提示下载所需模型。");
        } else {
          showNotice(error.message);
        }
      } else {
        resultActionError(error, showNotice);
      }
    } finally {
      setSyncing(false);
      setSyncStage("");
    }
  }

  async function runTranslateLyrics() {
    if (!task || !syncedLyrics.lines.length || translating || syncing) return;
    setTranslating(true);
    setTranslateStage("正在翻译中文歌词…");
    try {
      const latestSettings = await native.getSettings().catch(() => settings);
      if (!latestSettings) return;
      setSettings(latestSettings);
      const result = await translateLyricsToChinese({
        lines: syncedLyrics.lines,
        title,
        style: promptText,
        settings: latestSettings,
        onStage: setTranslateStage,
      });
      if (result.translatedCount === 0) {
        showNotice("当前歌词已是中文，无需额外生成双语译文。");
        return;
      }
      const nextSync: SyncedLyricsData = {
        ...syncedLyrics,
        lines: result.lines,
        offsetSec,
        translationModel: result.model,
        updatedAt: new Date().toISOString(),
      };
      setDiskLrc(null);
      setShowTranslation(true);
      persistTaskLyricSync(task, nextSync, "translate");
      if (task.resultDir) {
        const lrc = formatLyricsToLrc(result.lines, {
          title,
          artist: modelName || "AudioDesk",
          offsetSec,
          includeTranslation: true,
        });
        void native.writeText(`${task.resultDir}\\lyrics.lrc`, lrc).catch(() => undefined);
      }
      showNotice(`已生成中文双语歌词（共翻译 ${result.translatedCount} 句）。`);
    } catch (error) {
      resultActionError(error, showNotice);
    } finally {
      setTranslating(false);
      setTranslateStage("");
    }
  }

  async function exportLrc() {
    if (!syncedLyrics.lines.length) return;
    try {
      const dest = await native.saveFileDialog("导出 LRC 歌词", `${sanitizeFileName(title)}.lrc`);
      if (!dest) return;
      const content = formatLyricsToLrc(syncedLyrics.lines, {
        title,
        artist: modelName || "AudioDesk",
        offsetSec,
        includeTranslation: showTranslation && hasTranslation,
      });
      await native.writeText(dest, content);
      showNotice("已导出 LRC 同步歌词文件。");
    } catch (error) {
      resultActionError(error, showNotice);
    }
  }

  async function runFileAction(action: "copy" | "reveal") {
    if (!activeTrack?.path) return;
    try {
      if (action === "copy") {
        await native.copyFileToClipboard(activeTrack.path);
        showNotice("已复制音乐文件，可在目标位置粘贴。");
      } else {
        await native.revealPath(activeTrack.path);
      }
    } catch (error) {
      resultActionError(error, showNotice);
    }
  }

  async function togglePin() {
    const next = !pinned;
    try {
      await getCurrentWindow().setAlwaysOnTop(next);
      setPinned(next);
    } catch (error) {
      resultActionError(error, showNotice);
    }
  }

  const progressRatio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
  const syncBadge = syncSourceLabel(syncedLyrics.source, syncedLyrics.lines.length > 0, instrumental, syncedLyrics.model);
  const VolumeIcon = silent ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  const hasLyrics = syncedLyrics.lines.length > 0;
  const busy = syncing || translating;
  const loopLabel = LOOP_LABELS[loopMode];
  const facts = [instrumental ? "纯音乐" : cover ? "翻唱" : "原创", modelName, bpm && `${bpm} BPM`, keyscale].filter(Boolean).join(" · ");

  return (
    <div className="sd-app pl-window">
      <header className="titlebar flex h-11 shrink-0 items-center overflow-hidden">
        <div className="sd-brand" data-tauri-drag-region>
          <Mark />
          <span>播放器</span>
        </div>
        <div className="drag-region h-full min-w-0 flex-1" data-tauri-drag-region />
        <div className="no-drag flex items-center">
          <button
            type="button"
            className={`sd-title-tool${pinned ? " is-on" : ""}`}
            aria-pressed={pinned}
            aria-label="窗口置顶"
            title={pinned ? "取消窗口置顶" : "窗口置顶"}
            onClick={() => void togglePin()}
          >
            {pinned ? <PinOff /> : <Pin />}
          </button>
          <i className="sd-title-divider" aria-hidden="true" />
          <WindowControls />
        </div>
      </header>

      {!ready || !task ? (
        <div className="sd-boot">
          {!ready ? (
            <>
              <div className="sd-boot-meter" aria-hidden="true"><i /><i /><i /><i /><i /></div>
              <span>正在加载曲目…</span>
            </>
          ) : (
            <span>没有可播放的音乐，先在主窗口生成一首吧</span>
          )}
        </div>
      ) : (
        <div className="pl-body">
          <aside className="pl-side">
            <section className="pl-song" aria-label="当前曲目">
              <h1 title={title}>{title}</h1>
              <p className="pl-facts">{facts}</p>
              <ModelCredit family={String(task.snapshot.family || "")} />
              {promptText && <p className="pl-prompt" title={promptText}>{promptText}</p>}
              {tracks.length > 1 && (
                <div className="pl-versions" role="tablist" aria-label="切换候选音轨">
                  {tracks.map((track, idx) => (
                    <button key={track.path} type="button" role="tab" aria-selected={idx === trackIndex} onClick={() => task && playTask(task, idx)}>
                      版本 {idx + 1}
                    </button>
                  ))}
                </div>
              )}
              {activeTrack && (
                <div className="pl-file">
                  <button type="button" className="sd-tool" title="复制音乐文件，可直接粘贴到文件夹或聊天窗口" onClick={() => void runFileAction("copy")}>
                    <Copy /><span>复制文件</span>
                  </button>
                  <button type="button" className="sd-tool" title="打开文件所在位置" onClick={() => void runFileAction("reveal")}>
                    <FolderOpen /><span>打开位置</span>
                  </button>
                </div>
              )}
            </section>

            <section className="pl-queue" aria-label="播放列表">
              <h2>播放列表<span>{tasks.length} 首</span></h2>
              <ul className="tool-scroll">
                {tasks.map((item) => {
                  const current = item.id === task.id;
                  return (
                    <li key={item.id}>
                      <button
                        ref={current ? currentRowRef : undefined}
                        type="button"
                        className="pl-row"
                        onContextMenu={(event) => openContextMenu(event, { label: `${musicTaskTitle(item)} 的操作`, entries: [
                          { id: "play", label: current && playing ? "暂停" : "播放", icon: current && playing ? Pause : Play, run: () => (current ? togglePlay() : playTask(item)) },
                          "separator",
                          ...fileEntries(workTracks(item)[0]?.path ?? ""),
                        ] })}
                        aria-current={current ? "true" : undefined}
                        title={musicTaskTitle(item)}
                        onClick={() => (current ? togglePlay() : playTask(item))}
                      >
                        <span className="pl-row-copy">
                          <strong>{musicTaskTitle(item)}</strong>
                          <em>{dayLabel(item.createdAt)} {clockTime(item.createdAt)}</em>
                        </span>
                        {current && <span className={`pl-meter${playing ? " is-playing" : ""}`} aria-hidden="true"><i /><i /><i /></span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          </aside>

          <section className="pl-sheet" aria-label="同步歌词">
            <div className="pl-tools">
              <span className={`pl-sync is-${busy ? "busy" : syncBadge.tone}`} role="status">
                {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <i aria-hidden="true" />}
                <span>{syncing ? syncStage || "正在对齐…" : translating ? translateStage || "正在翻译…" : syncBadge.text}</span>
              </span>
              {hasLyrics && (
                <div className="pl-offset" role="group" aria-label="歌词时间微调">
                  <button type="button" aria-label="歌词延后 0.5 秒" title="歌词延后 0.5 秒" onClick={() => nudgeOffset(-0.5)}><Minus /></button>
                  <button type="button" className="pl-offset-value sd-mono" title="歌词时间偏移，点击归零" onClick={resetOffset}>
                    {offsetSec > 0 ? "+" : ""}{offsetSec.toFixed(1)}s
                  </button>
                  <button type="button" aria-label="歌词提前 0.5 秒" title="歌词提前 0.5 秒" onClick={() => nudgeOffset(0.5)}><Plus /></button>
                </div>
              )}
              {hasLyrics && hasTranslation && (
                <button type="button" className={`sd-tool${showTranslation ? " is-on" : ""}`} aria-pressed={showTranslation} title={showTranslation ? "隐藏中文译文" : "显示中文译文"} onClick={() => setShowTranslation((prev) => !prev)}>
                  译文
                </button>
              )}
              {hasLyrics && (
                <button type="button" className="sd-tool" disabled={busy} title={hasTranslation ? "重新生成中文译文" : "翻译成中文，和原文对照显示"} onClick={() => void runTranslateLyrics()}>
                  <Languages /><span>{hasTranslation ? "重新翻译" : "翻译"}</span>
                </button>
              )}
              {hasLyrics && (
                <button type="button" className="sd-tool" title="导出 LRC 歌词" onClick={() => void exportLrc()}>
                  <Download /><span>导出</span>
                </button>
              )}
              {!instrumental && activeTrack && (
                <Button variant="outline" size="sm" disabled={busy} title="用本机转录模型听一遍整首歌，把每句歌词对准演唱时间" onClick={() => void runPrecisionSync()}>
                  <AudioLines />
                  {!hasLyrics ? "识别歌词" : syncedLyrics.source === "aligned" || syncedLyrics.source === "asr" ? "重新对齐" : "精准对齐"}
                </Button>
              )}
            </div>

            <div className="pl-lyrics-wrap">
              {hasLyrics ? (
                <>
                  <div
                    ref={lyricsViewportRef}
                    className="pl-lyrics tool-scroll"
                    onWheel={() => {
                      userScrollUntilRef.current = Date.now() + 3600;
                      setScrolledAway(true);
                    }}
                    onTouchMove={() => {
                      userScrollUntilRef.current = Date.now() + 3600;
                      setScrolledAway(true);
                    }}
                  >
                    {syncedLyrics.lines.map((line, index) => {
                      const isActive = index === activeLineIndex;
                      const trans = showTranslation ? line.translation?.trim() : "";
                      return (
                        <div key={line.id} className="pl-line-item">
                          {line.section && <span className="pl-section">{sectionLabel(line.section)}</span>}
                          <button
                            ref={(el) => {
                              lineRefs.current[index] = el;
                            }}
                            type="button"
                            className={`pl-line${isActive ? " is-active" : ""}${index < activeLineIndex ? " is-past" : ""}`}
                            aria-current={isActive ? "true" : undefined}
                            style={isActive ? ({ "--sung": `${(activeLineProgress * 100).toFixed(1)}%` } as React.CSSProperties) : undefined}
                            onClick={() => {
                              userScrollUntilRef.current = 0;
                              setScrolledAway(false);
                              playFrom(Math.max(0, line.start - offsetSec));
                            }}
                          >
                            <span className="pl-line-copy">
                              <span className="pl-line-text">{line.text}</span>
                              {trans && <span className="pl-line-trans">{trans}</span>}
                            </span>
                            <span className="pl-line-time sd-mono">{formatDuration(Math.max(0, line.start - offsetSec) * 1000)}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  {scrolledAway && activeLineIndex >= 0 && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="pl-return"
                      onClick={() => {
                        userScrollUntilRef.current = 0;
                        setScrolledAway(false);
                        scrollToActiveLine(activeLineIndex, "smooth");
                      }}
                    >
                      回到当前句
                    </Button>
                  )}
                </>
              ) : (
                <div className="pl-empty">
                  <strong>{instrumental ? "这是一首纯音乐" : "这首歌还没有歌词"}</strong>
                  <p>{instrumental ? "没有歌词可以显示，拖动下方波形可以跳到任意位置。" : "点右上角「识别歌词」，用本机转录模型听出歌词和时间。"}</p>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      <footer className="pl-transport" style={{ "--tone": "var(--music)" } as React.CSSProperties}>
        <div className="pl-buttons">
          <button type="button" className="sd-tool" title="上一首" aria-label="上一首" disabled={!canSwitch} onClick={() => switchTrack(-1)}><SkipBack /></button>
          <button type="button" className="sd-tool pl-jump" title="后退 5 秒（←）" aria-label="后退 5 秒" disabled={!activeTrack} onClick={() => seekTo(currentTime - 5)}><RotateCcw /></button>
          <button type="button" className="ad-wave-play" title={playing ? "暂停（空格）" : "播放（空格）"} aria-label={playing ? "暂停" : "播放"} disabled={!activeTrack} onClick={togglePlay}>
            {playing ? <Pause /> : <Play />}
          </button>
          <button type="button" className="sd-tool pl-jump" title="前进 5 秒（→）" aria-label="前进 5 秒" disabled={!activeTrack} onClick={() => seekTo(currentTime + 5)}><RotateCw /></button>
          <button type="button" className="sd-tool" title="下一首" aria-label="下一首" disabled={!canSwitch} onClick={() => switchTrack(1)}><SkipForward /></button>
        </div>
        <span className="sd-mono pl-time">{formatDuration(currentTime * 1000)}</span>
        <div
          className="pl-wave"
          onPointerMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
            if (duration > 0) setHoverTime({ ratio, time: duration * ratio });
          }}
          onPointerLeave={() => setHoverTime(null)}
        >
          <WaveCanvas bars={waveBars} progress={progressRatio} tone="music" duration={duration} position={currentTime} onSeek={seekTo} onToggle={togglePlay} />
          {hoverTime && <span className="pl-tip sd-mono" style={{ left: `${hoverTime.ratio * 100}%` }}>{formatDuration(hoverTime.time * 1000)}</span>}
        </div>
        <span className="sd-mono pl-time">{duration > 0 ? formatDuration(duration * 1000) : "–:––"}</span>
        <div className="sd-now-tools">
          <button type="button" className={`sd-tool sd-mono${rate !== 1 ? " is-on" : ""}`} title="播放速度，点击切换" onClick={() => controlMusicPlayer({ action: "rate", rate: PLAYBACK_RATES[(PLAYBACK_RATES.indexOf(rate) + 1) % PLAYBACK_RATES.length] })}>
            {rate}×
          </button>
          <button
            type="button"
            className={`sd-tool${loopMode !== "none" ? " is-on" : ""}`}
            title={`${loopLabel}，点击切换`}
            aria-label={loopLabel}
            onClick={() => controlMusicPlayer({ action: "loop", loop: nextLoop(loopMode, true) })}
          >
            {loopMode === "one" ? <Repeat1 /> : <Repeat />}
          </button>
          <span className="sd-volume">
            <button type="button" className="sd-tool" title={silent ? "取消静音（M）" : "静音（M）"} aria-label={silent ? "取消静音" : "静音"} onClick={toggleMute}><VolumeIcon /></button>
            <Slider aria-label="音量" step={0.02} value={muted ? 0 : volume} onChange={updateVolume} />
          </span>
        </div>
      </footer>
    </div>
  );
}
