import { convertFileSrc } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Copy,
  Disc3,
  Download,
  FolderOpen,
  Gauge,
  Languages,
  Loader2,
  Minus,
  Music2,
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
  Sparkles,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { AppError, native, onEvent } from "@/lib/native";
import { hasTaskResult, resultActionError, resultTasks } from "@/lib/taskResults";
import type { AppTask, Settings, SyncedLyricsData } from "@/lib/types";
import { formatDuration } from "@/lib/utils";

type LoopMode = "list" | "one" | "none";

const PLAYBACK_RATES = [1, 1.25, 1.5, 0.75] as const;
const SPECTRUM_BARS = 24;
const VOLUME_STORAGE_KEY = "audiodesk.musicPlayer.volume";

const COVER_THEMES = [
  { name: "rose-night", glowA: "#ef3f8f", glowB: "#5b6cf9", discA: "#f43f5e", discB: "#6366f1" },
  { name: "cobalt-mist", glowA: "#3b82f6", glowB: "#06b6d4", discA: "#2563eb", discB: "#0891b2" },
  { name: "violet-dusk", glowA: "#8b5cf6", glowB: "#ec4899", discA: "#7c3aed", discB: "#db2777" },
  { name: "amber-velvet", glowA: "#f59e0b", glowB: "#e11d48", discA: "#d97706", discB: "#be123c" },
  { name: "emerald-glow", glowA: "#10b981", glowB: "#3b82f6", discA: "#059669", discB: "#2563eb" },
  { name: "crimson-gold", glowA: "#fb7185", glowB: "#f59e0b", discA: "#e11d48", discB: "#d97706" },
] as const;

function musicTaskTracks(task: AppTask) {
  if (task.tracks?.length) return task.tracks;
  if (task.resultPath) {
    return [{ name: "music.wav", path: task.resultPath, url: task.audioUrl || convertFileSrc(task.resultPath) }];
  }
  return [];
}

function themeForSeed(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return COVER_THEMES[hash % COVER_THEMES.length];
}

function loadSavedVolume(): number {
  try {
    const raw = Number(localStorage.getItem(VOLUME_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
  } catch {
    /* ignore storage errors */
  }
  return 0.85;
}

/** 轻量级 256 点实数窗能量谱（按对数频段聚合为 24 根律动柱），不劫持 WebView2 audio 元素。 */
function computeSpectrumBars(samples: Float32Array, sampleRate: number, timeSec: number, out: Float32Array) {
  const n = 256;
  const center = Math.floor(timeSec * sampleRate);
  const start = Math.max(0, Math.min(samples.length - n, center - (n >> 1)));
  if (samples.length < n) {
    out.fill(0.08);
    return;
  }
  const minFreq = 70;
  const maxFreq = Math.min(7200, sampleRate * 0.45);
  const ratio = Math.pow(maxFreq / minFreq, 1 / (out.length - 1));
  for (let b = 0; b < out.length; b += 1) {
    const freq = minFreq * Math.pow(ratio, b);
    const omega = (2 * Math.PI * freq) / sampleRate;
    const coeff = 2 * Math.cos(omega);
    let q1 = 0;
    let q2 = 0;
    for (let i = 0; i < n; i += 1) {
      const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      const q0 = coeff * q1 - q2 + samples[start + i] * win;
      q2 = q1;
      q1 = q0;
    }
    const power = Math.max(0, q1 * q1 + q2 * q2 - q1 * q2 * coeff);
    const mag = Math.sqrt(power) / (n * 0.16);
    const normalized = Math.min(1, Math.log1p(mag * 4.2) / Math.log1p(4.2));
    out[b] = Math.max(0.08, normalized);
  }
}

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
 * 与主窗口共享 IndexedDB 任务历史，并通过 Tauri 事件与主窗口实时同步歌单、译文、对齐和播放互斥。
 */
export function MusicPlayerWindow() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const lyricsViewportRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const spectrumCanvasRef = useRef<HTMLCanvasElement>(null);
  const pcmRef = useRef<{ samples: Float32Array; sampleRate: number } | null>(null);
  const smoothedBarsRef = useRef(new Float32Array(SPECTRUM_BARS).fill(0.1));
  const targetBarsRef = useRef(new Float32Array(SPECTRUM_BARS).fill(0.1));
  const dragSeekRef = useRef(false);
  const userScrollUntilRef = useRef(0);
  const noticeTimerRef = useRef<number | null>(null);

  const [ready, setReady] = useState(false);
  const [tasks, setTasks] = useState<AppTask[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string>(initialTaskIdFromUrl);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [notice, setNotice] = useState("");

  const [trackIndex, setTrackIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState<number>(loadSavedVolume);
  const [muted, setMuted] = useState(false);
  const [loopMode, setLoopMode] = useState<LoopMode>("list");
  const [rateIndex, setRateIndex] = useState(0);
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

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(""), 3800);
  }, []);

  const refreshFromStorage = useCallback(async (preferredId?: string) => {
    try {
      const history = await loadHistory();
      const playable = resultTasks(history, "music").filter((item) => item.status === "completed" && hasTaskResult(item));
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
  }, [showNotice]);

  // 初始化窗口状态、加载歌单与配置，并订阅跨窗口事件
  useEffect(() => {
    let active = true;
    const unsubs: (() => void)[] = [];
    const win = getCurrentWindow();

    void (async () => {
      try {
        const [s, isMax, isTop] = await Promise.all([
          native.getSettings(),
          win.isMaximized().catch(() => false),
          win.isAlwaysOnTop().catch(() => false),
        ]);
        if (!active) return;
        setSettings(s);
        setMaximized(isMax);
        setPinned(isTop);
        await refreshFromStorage(initialTaskIdFromUrl());
      } finally {
        if (active) setReady(true);
      }
    })();

    void win.onResized(() => {
      void win.isMaximized().then(setMaximized).catch(() => undefined);
    }).then((u) => unsubs.push(u));

    void onEvent<string>("music-player-load", (taskId) => {
      void refreshFromStorage(taskId);
    }).then((u) => unsubs.push(u));

    void onEvent<unknown>("music-tasks-changed", () => {
      void refreshFromStorage();
    }).then((u) => unsubs.push(u));

    void onEvent<{ source?: string }>("audio-stop-others", (payload) => {
      if (payload?.source === "music-player") return;
      const audio = audioRef.current;
      if (audio && !audio.paused) audio.pause();
    }).then((u) => unsubs.push(u));

    return () => {
      active = false;
      unsubs.forEach((u) => u());
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    };
  }, [refreshFromStorage]);

  const task = useMemo(
    () => tasks.find((item) => item.id === activeTaskId) ?? tasks[0] ?? null,
    [tasks, activeTaskId],
  );
  const tracks = useMemo(() => (task ? musicTaskTracks(task) : []), [task]);
  const activeTrack = tracks[Math.min(trackIndex, Math.max(0, tracks.length - 1))];
  const audioSrc = activeTrack ? activeTrack.url || convertFileSrc(activeTrack.path) : "";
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
  const theme = useMemo(() => themeForSeed(`${title}|${promptText}|${modelName}`), [title, promptText, modelName]);

  const currentTaskPos = useMemo(() => (task ? tasks.findIndex((item) => item.id === task.id) : -1), [task, tasks]);
  const hasPrev = tasks.length > 1 && currentTaskPos >= 0;
  const hasNext = tasks.length > 1 && currentTaskPos >= 0;

  // 同步原生窗口标题
  useEffect(() => {
    const winTitle = title ? `${title} · AudioDesk 播放器` : "AudioDesk 音乐播放器";
    document.title = winTitle;
    void getCurrentWindow().setTitle(winTitle).catch(() => undefined);
  }, [title]);

  // 切换曲目时重置曲目局部状态
  useEffect(() => {
    setTrackIndex(0);
    setCurrentTime(0);
    setDuration(0);
    setDecodedPcm(null);
    pcmRef.current = null;
    setDiskLrc(null);
    setShowTranslation(true);
    setOffsetSec(task?.lyricSync?.offsetSec ?? 0);
    setScrolledAway(false);
    userScrollUntilRef.current = 0;
  }, [task?.id]);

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

  // 解码 PCM 用于频谱律动与即时声学入唱点估算
  useEffect(() => {
    if (!audioSrc) {
      pcmRef.current = null;
      setDecodedPcm(null);
      return;
    }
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
        pcmRef.current = next;
        setDecodedPcm(next);
        if (buffer.duration > 0) {
          setDuration((prev) => (prev > 0 ? prev : buffer.duration));
        }
      } finally {
        await context.close().catch(() => undefined);
      }
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [audioSrc]);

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

  // 音量与倍速同步
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = muted ? 0 : volume;
  }, [volume, muted, audioSrc]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.playbackRate = PLAYBACK_RATES[rateIndex];
  }, [rateIndex, audioSrc]);

  const switchTrack = useCallback(
    (delta: number) => {
      if (tasks.length <= 1 || currentTaskPos < 0) return;
      const nextPos = (currentTaskPos + delta + tasks.length) % tasks.length;
      setActiveTaskId(tasks[nextPos].id);
    },
    [tasks, currentTaskPos],
  );

  // 绑定 audio 事件并在载入/切歌时自动播放
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !audioSrc) {
      setPlaying(false);
      return;
    }
    const onPlay = () => {
      setPlaying(true);
      void emit("audio-stop-others", { source: "music-player" }).catch(() => undefined);
    };
    const onPause = () => setPlaying(false);
    const onMetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
      }
    };
    const onTime = () => setCurrentTime(audio.currentTime);
    const onEnded = () => {
      if (loopMode === "one") {
        audio.currentTime = 0;
        void audio.play().catch(() => undefined);
        return;
      }
      if (loopMode === "list" && tasks.length > 1) {
        switchTrack(1);
        return;
      }
      setPlaying(false);
    };

    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("loadedmetadata", onMetadata);
    audio.addEventListener("durationchange", onMetadata);
    audio.addEventListener("timeupdate", onTime);
    audio.addEventListener("ended", onEnded);

    audio.volume = muted ? 0 : volume;
    audio.playbackRate = PLAYBACK_RATES[rateIndex];
    void audio.play().catch(() => setPlaying(false));

    return () => {
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("loadedmetadata", onMetadata);
      audio.removeEventListener("durationchange", onMetadata);
      audio.removeEventListener("timeupdate", onTime);
      audio.removeEventListener("ended", onEnded);
      audio.pause();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioSrc, loopMode, switchTrack, tasks.length]);

  // 60fps 进度刷新 + 实时频谱律动
  useEffect(() => {
    let raf = 0;
    const renderFrame = () => {
      const audio = audioRef.current;
      const nowTime = audio ? audio.currentTime : 0;
      if (audio && !audio.paused && !dragSeekRef.current) {
        setCurrentTime(nowTime);
      }
      const canvas = spectrumCanvasRef.current;
      if (canvas) {
        const ratio = window.devicePixelRatio || 1;
        const width = Math.max(1, canvas.clientWidth);
        const height = Math.max(1, canvas.clientHeight);
        if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
          canvas.width = Math.round(width * ratio);
          canvas.height = Math.round(height * ratio);
        }
        const ctx = canvas.getContext("2d");
        if (ctx) {
          const pcm = pcmRef.current;
          const target = targetBarsRef.current;
          const smooth = smoothedBarsRef.current;
          if (playing && pcm && pcm.samples.length > 256) {
            computeSpectrumBars(pcm.samples, pcm.sampleRate, nowTime, target);
          } else {
            for (let i = 0; i < target.length; i += 1) target[i] = 0.08;
          }
          ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
          ctx.clearRect(0, 0, width, height);
          const gap = 3;
          const barWidth = Math.max(2, (width - gap * (SPECTRUM_BARS - 1)) / SPECTRUM_BARS);
          const gradient = ctx.createLinearGradient(0, height, 0, 0);
          gradient.addColorStop(0, theme.glowB);
          gradient.addColorStop(1, theme.glowA);
          ctx.fillStyle = gradient;
          for (let i = 0; i < SPECTRUM_BARS; i += 1) {
            smooth[i] += (target[i] - smooth[i]) * (playing ? 0.28 : 0.14);
            const h = Math.max(3, smooth[i] * height * 0.92);
            ctx.beginPath();
            ctx.roundRect(i * (barWidth + gap), height - h, barWidth, h, Math.min(3, barWidth / 2));
            ctx.fill();
          }
        }
      }
      raf = requestAnimationFrame(renderFrame);
    };
    raf = requestAnimationFrame(renderFrame);
    return () => cancelAnimationFrame(raf);
  }, [playing, theme.glowA, theme.glowB]);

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

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) void audio.play().catch(() => undefined);
    else audio.pause();
  }, []);

  const seekTo = useCallback(
    (seconds: number) => {
      const audio = audioRef.current;
      if (!audio) return;
      const limit = duration > 0 ? duration : Number.isFinite(audio.duration) ? audio.duration : seconds;
      const clamped = Math.max(0, Math.min(limit, seconds));
      audio.currentTime = clamped;
      setCurrentTime(clamped);
    },
    [duration],
  );

  const seekFromPointer = useCallback(
    (clientX: number) => {
      const bar = progressBarRef.current;
      if (!bar || duration <= 0) return;
      const rect = bar.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      seekTo(duration * fraction);
    },
    [duration, seekTo],
  );

  const updateVolume = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(1, next));
    setVolume(clamped);
    if (clamped > 0) setMuted(false);
    try {
      localStorage.setItem(VOLUME_STORAGE_KEY, String(clamped));
    } catch {
      /* ignore */
    }
  }, []);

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
        setMuted((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [togglePlay, seekTo, currentTime, updateVolume, volume]);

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

  const win = getCurrentWindow();
  const progressRatio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
  const syncBadge = syncSourceLabel(syncedLyrics.source, syncedLyrics.lines.length > 0, instrumental, syncedLyrics.model);
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

  return (
    <div
      className="ad-mplayer-window"
      style={
        {
          "--mp-glow-a": theme.glowA,
          "--mp-glow-b": theme.glowB,
          "--mp-disc-a": theme.discA,
          "--mp-disc-b": theme.discB,
        } as React.CSSProperties
      }
    >
      <audio ref={audioRef} src={audioSrc || undefined} preload="auto" />
      <div className="ad-mplayer-backdrop" aria-hidden="true" />

      {/* 独立原生窗口自定义标题栏（可拖拽移动、双击最大化、置顶、最小化、最大化、关闭） */}
      <header className="ad-mplayer-header">
        <div className="ad-mplayer-brand" data-tauri-drag-region>
          <Disc3 className={playing ? "is-spinning" : ""} aria-hidden="true" />
          <h1 className="ad-mplayer-heading" data-tauri-drag-region>{title || "AudioDesk 音乐播放器"}</h1>
        </div>
        <div className="ad-mplayer-drag-spacer" data-tauri-drag-region />
        <div className="ad-mplayer-header-actions">
          {tracks.length > 1 && (
            <div className="ad-mplayer-track-pills" role="tablist" aria-label="切换候选音轨">
              {tracks.map((track, idx) => (
                <button
                  key={track.path}
                  type="button"
                  role="tab"
                  aria-selected={idx === trackIndex}
                  onClick={() => setTrackIndex(idx)}
                >
                  版本 {idx + 1}
                </button>
              ))}
            </div>
          )}
          {syncedLyrics.lines.length > 0 && (
            <button type="button" className="ad-mplayer-icon-btn" title="导出 LRC 歌词" onClick={() => void exportLrc()}>
              <Download />
              <span>导出 LRC</span>
            </button>
          )}
          {activeTrack && (
            <>
              <button type="button" className="ad-mplayer-icon-btn" title="复制音乐文件" onClick={() => void runFileAction("copy")}>
                <Copy />
              </button>
              <button type="button" className="ad-mplayer-icon-btn" title="打开文件所在位置" onClick={() => void runFileAction("reveal")}>
                <FolderOpen />
              </button>
            </>
          )}
          <span className="ad-mplayer-header-divider" aria-hidden="true" />
          <button
            type="button"
            className={`ad-mplayer-win-btn${pinned ? " is-pinned" : ""}`}
            aria-label={pinned ? "取消窗口置顶" : "窗口置顶"}
            title={pinned ? "取消窗口置顶" : "窗口置顶"}
            onClick={() => void togglePin()}
          >
            {pinned ? <PinOff /> : <Pin />}
          </button>
          <button
            type="button"
            className="ad-mplayer-win-btn"
            aria-label="最小化"
            title="最小化"
            onClick={() => void win.minimize()}
          >
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <rect x="2" y="5.5" width="8" height="1" fill="currentColor" />
            </svg>
          </button>
          <button
            type="button"
            className="ad-mplayer-win-btn"
            aria-label={maximized ? "还原" : "最大化"}
            title={maximized ? "还原" : "最大化"}
            onClick={() => void win.toggleMaximize()}
          >
            {maximized ? (
              <svg viewBox="0 0 12 12" aria-hidden="true">
                <rect x="3.2" y="2.2" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1" />
                <rect x="2.2" y="3.8" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1" />
              </svg>
            ) : (
              <svg viewBox="0 0 12 12" aria-hidden="true">
                <rect x="2.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="ad-mplayer-win-btn is-close"
            aria-label="关闭窗口"
            title="关闭窗口"
            onClick={() => void win.close()}
          >
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path d="M3 3 L9 9 M9 3 L3 9" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </button>
        </div>
      </header>

      {/* 主舞台：左侧黑胶唱片与曲目信息 + 右侧同步歌词 */}
      {!ready ? (
        <div className="ad-mplayer-loading">
          <Loader2 className="animate-spin" />
          <span>正在加载曲目…</span>
        </div>
      ) : !task ? (
        <div className="ad-mplayer-loading">
          <Music2 />
          <span>未找到可播放的音乐记录</span>
        </div>
      ) : (
        <div className="ad-mplayer-stage">
          <section className="ad-mplayer-visual" aria-label="封面与音频律动">
            <div className="ad-mplayer-turntable">
              <div className={`ad-mplayer-tonearm${playing ? " is-playing" : ""}`} aria-hidden="true">
                <span className="ad-mplayer-tonearm-base" />
                <span className="ad-mplayer-tonearm-rod" />
                <span className="ad-mplayer-tonearm-head" />
              </div>
              <div className={`ad-mplayer-vinyl${playing ? " is-playing" : ""}`}>
                <div className="ad-mplayer-vinyl-grooves" />
                <div className="ad-mplayer-label">
                  <Music2 aria-hidden="true" />
                  <span className="ad-mplayer-spindle" />
                </div>
              </div>
            </div>

            <canvas ref={spectrumCanvasRef} className="ad-mplayer-spectrum" aria-hidden="true" />

            <div className="ad-mplayer-meta">
              <h2 title={title}>{title}</h2>
              <div className="ad-mplayer-tags">
                <span>{instrumental ? "纯音乐" : cover ? "翻唱作品" : "原创音乐"}</span>
                {modelName && <span>{modelName}</span>}
                {bpm && <span>{bpm} BPM</span>}
                {keyscale && <span>{keyscale}</span>}
              </div>
              {promptText && (
                <p className="ad-mplayer-prompt" title={promptText}>
                  {promptText}
                </p>
              )}
            </div>
          </section>

          <section className="ad-mplayer-lyrics-pane" aria-label="同步歌词">
            <div className="ad-mplayer-lyrics-toolbar">
              <span className={`ad-mplayer-sync-badge is-${syncBadge.tone}`}>
                <i aria-hidden="true" />
                {syncing
                  ? syncStage || "正在对齐…"
                  : translating
                    ? translateStage || "正在翻译中文歌词…"
                    : syncBadge.text}
              </span>
              <div className="ad-mplayer-lyrics-controls">
                {syncedLyrics.lines.length > 0 && (
                  <div className="ad-mplayer-offset" aria-label="歌词时间微调">
                    <button type="button" title="歌词延后 0.5 秒" onClick={() => nudgeOffset(-0.5)}>
                      <Minus />
                    </button>
                    <button
                      type="button"
                      className="ad-mplayer-offset-val"
                      title="点击归零偏移"
                      onClick={resetOffset}
                    >
                      {offsetSec === 0 ? "0.0s" : `${offsetSec > 0 ? "+" : ""}${offsetSec.toFixed(1)}s`}
                    </button>
                    <button type="button" title="歌词提前 0.5 秒" onClick={() => nudgeOffset(0.5)}>
                      <Plus />
                    </button>
                  </div>
                )}
                {syncedLyrics.lines.length > 0 && hasTranslation && (
                  <button
                    type="button"
                    className={`ad-mplayer-bilingual-toggle${showTranslation ? " is-on" : ""}`}
                    aria-pressed={showTranslation}
                    title={showTranslation ? "隐藏中文翻译（仅看原文）" : "显示中英/双语歌词"}
                    onClick={() => setShowTranslation((prev) => !prev)}
                  >
                    译
                  </button>
                )}
                {syncedLyrics.lines.length > 0 && (
                  <button
                    type="button"
                    className="ad-mplayer-trans-btn"
                    disabled={translating || syncing}
                    onClick={() => void runTranslateLyrics()}
                    title={hasTranslation ? "重新生成中文双语歌词" : "自动翻译为中文并显示双语歌词"}
                  >
                    {translating ? <Loader2 className="animate-spin" /> : <Languages />}
                    <span>{translating ? "翻译中…" : hasTranslation ? "重新翻译" : "中文双语"}</span>
                  </button>
                )}
                {!instrumental && activeTrack && (
                  <button
                    type="button"
                    className="ad-mplayer-align-btn"
                    disabled={syncing || translating}
                    onClick={() => void runPrecisionSync()}
                    title="优先使用 MOSS-Transcribe-Diarize 提取整曲时间线并精准对齐每句歌词"
                  >
                    {syncing ? <Loader2 className="animate-spin" /> : <Sparkles />}
                    <span>
                      {syncing
                        ? "对齐中…"
                        : syncedLyrics.lines.length === 0
                          ? "识别并同步歌词"
                          : syncedLyrics.source === "aligned" || syncedLyrics.source === "asr"
                            ? "重新对齐"
                            : "AI 精准对齐"}
                    </span>
                  </button>
                )}
              </div>
            </div>

            <div className="ad-mplayer-lyrics-wrap">
              {syncedLyrics.lines.length > 0 ? (
                <>
                  <div
                    ref={lyricsViewportRef}
                    className="ad-mplayer-lyrics-scroll"
                    onWheel={() => {
                      userScrollUntilRef.current = Date.now() + 3600;
                      setScrolledAway(true);
                    }}
                    onTouchMove={() => {
                      userScrollUntilRef.current = Date.now() + 3600;
                      setScrolledAway(true);
                    }}
                  >
                    <div className="ad-mplayer-lyrics-spacer" />
                    {syncedLyrics.lines.map((line, index) => {
                      const isActive = index === activeLineIndex;
                      const isPast = activeLineIndex >= 0 && index < activeLineIndex;
                      const trans = showTranslation ? line.translation?.trim() : "";
                      return (
                        <div key={line.id} className="ad-mplayer-lyric-item">
                          {line.section && <span className="ad-mplayer-section-pill">{line.section}</span>}
                          <button
                            ref={(el) => {
                              lineRefs.current[index] = el;
                            }}
                            type="button"
                            className={`ad-mplayer-lyric-line${isActive ? " is-active" : ""}${isPast ? " is-past" : ""}${trans ? " has-trans" : ""}`}
                            style={
                              isActive
                                ? ({ "--mp-line-progress": `${Math.round(activeLineProgress * 100)}%` } as React.CSSProperties)
                                : undefined
                            }
                            onClick={() => {
                              userScrollUntilRef.current = 0;
                              setScrolledAway(false);
                              seekTo(Math.max(0, line.start - offsetSec));
                              if (audioRef.current?.paused) {
                                void audioRef.current.play().catch(() => undefined);
                              }
                            }}
                          >
                            <span className="ad-mplayer-lyric-copy">
                              <span className="ad-mplayer-lyric-text">{line.text}</span>
                              {trans && <span className="ad-mplayer-lyric-trans">{trans}</span>}
                            </span>
                            <span className="ad-mplayer-lyric-time">{formatDuration(Math.max(0, line.start - offsetSec) * 1000)}</span>
                          </button>
                        </div>
                      );
                    })}
                    <div className="ad-mplayer-lyrics-spacer" />
                  </div>
                  {scrolledAway && activeLineIndex >= 0 && (
                    <button
                      type="button"
                      className="ad-mplayer-return-btn"
                      onClick={() => {
                        userScrollUntilRef.current = 0;
                        setScrolledAway(false);
                        scrollToActiveLine(activeLineIndex, "smooth");
                      }}
                    >
                      回到当前句
                    </button>
                  )}
                </>
              ) : (
                <div className="ad-mplayer-lyrics-empty">
                  <Music2 aria-hidden="true" />
                  <strong>{instrumental ? "纯音乐 · 沉浸聆听" : "当前作品暂无文字歌词"}</strong>
                  <p>
                    {instrumental
                      ? "当前曲目为纯音乐，伴随黑胶律动欣赏旋律。"
                      : "点击右上角「识别并同步歌词」，可使用本地转录模型自动提取演唱歌词与时间轴。"}
                  </p>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {notice && (
        <div className="ad-mplayer-toast" role="status">
          {notice}
        </div>
      )}

      {/* 底部经典音乐播放器控制栏 */}
      <footer className="ad-mplayer-controls">
        <div className="ad-mplayer-progress-row">
          <span className="ad-mplayer-time">{formatDuration(currentTime * 1000)}</span>
          <div
            ref={progressBarRef}
            className="ad-mplayer-progress"
            role="slider"
            tabIndex={0}
            aria-label="播放进度"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(currentTime)}
            onPointerDown={(event) => {
              dragSeekRef.current = true;
              event.currentTarget.setPointerCapture(event.pointerId);
              seekFromPointer(event.clientX);
            }}
            onPointerMove={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
              if (duration > 0) setHoverTime({ ratio, time: duration * ratio });
              if (dragSeekRef.current) seekFromPointer(event.clientX);
            }}
            onPointerUp={(event) => {
              dragSeekRef.current = false;
              event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onPointerCancel={() => {
              dragSeekRef.current = false;
            }}
            onPointerLeave={() => setHoverTime(null)}
          >
            <div className="ad-mplayer-progress-track">
              <div className="ad-mplayer-progress-fill" style={{ width: `${progressRatio * 100}%` }} />
            </div>
            <span className="ad-mplayer-progress-thumb" style={{ left: `${progressRatio * 100}%` }} />
            {hoverTime && (
              <span className="ad-mplayer-progress-tip" style={{ left: `${hoverTime.ratio * 100}%` }}>
                {formatDuration(hoverTime.time * 1000)}
              </span>
            )}
          </div>
          <span className="ad-mplayer-time">{formatDuration(duration * 1000)}</span>
        </div>

        <div className="ad-mplayer-transport-row">
          <div className="ad-mplayer-side-group">
            <button
              type="button"
              className={`ad-mplayer-ctrl-btn${loopMode !== "none" ? " is-active" : ""}`}
              title={loopMode === "one" ? "单曲循环" : loopMode === "list" ? "列表循环" : "顺序播放"}
              aria-label={loopMode === "one" ? "单曲循环" : loopMode === "list" ? "列表循环" : "顺序播放"}
              onClick={() => setLoopMode((mode) => (mode === "list" ? "one" : mode === "one" ? "none" : "list"))}
            >
              {loopMode === "one" ? <Repeat1 /> : <Repeat />}
            </button>
            <button
              type="button"
              className="ad-mplayer-rate-btn"
              title="切换播放倍速"
              onClick={() => setRateIndex((idx) => (idx + 1) % PLAYBACK_RATES.length)}
            >
              <Gauge />
              <span>{PLAYBACK_RATES[rateIndex]}x</span>
            </button>
          </div>

          <div className="ad-mplayer-main-transport">
            <button
              type="button"
              className="ad-mplayer-ctrl-btn"
              title="上一首"
              aria-label="上一首"
              disabled={!hasPrev}
              onClick={() => switchTrack(-1)}
            >
              <SkipBack />
            </button>
            <button
              type="button"
              className="ad-mplayer-ctrl-btn"
              title="后退 5 秒"
              aria-label="后退 5 秒"
              onClick={() => seekTo(currentTime - 5)}
            >
              <RotateCcw />
            </button>
            <button
              type="button"
              className="ad-mplayer-play-btn"
              title={playing ? "暂停 (Space)" : "播放 (Space)"}
              aria-label={playing ? "暂停" : "播放"}
              onClick={togglePlay}
            >
              {playing ? <Pause /> : <Play className="translate-x-[1px]" />}
            </button>
            <button
              type="button"
              className="ad-mplayer-ctrl-btn"
              title="前进 5 秒"
              aria-label="前进 5 秒"
              onClick={() => seekTo(currentTime + 5)}
            >
              <RotateCw />
            </button>
            <button
              type="button"
              className="ad-mplayer-ctrl-btn"
              title="下一首"
              aria-label="下一首"
              disabled={!hasNext}
              onClick={() => switchTrack(1)}
            >
              <SkipForward />
            </button>
          </div>

          <div className="ad-mplayer-side-group is-right">
            <button
              type="button"
              className="ad-mplayer-ctrl-btn"
              title={muted ? "取消静音 (M)" : "静音 (M)"}
              aria-label={muted ? "取消静音" : "静音"}
              onClick={() => setMuted((prev) => !prev)}
            >
              <VolumeIcon />
            </button>
            <input
              type="range"
              className="ad-mplayer-volume"
              min={0}
              max={1}
              step={0.02}
              value={muted ? 0 : volume}
              aria-label="音量"
              onChange={(event) => updateVolume(Number(event.target.value))}
            />
          </div>
        </div>
      </footer>
    </div>
  );
}
