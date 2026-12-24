import { useSyncExternalStore } from "react";
import { claimAudio, releaseAudio } from "./audioPlayback";
import { DEFAULT_PLAYER_VOLUME, parseSavedVolume } from "./musicPlayerView";
import { notify } from "./notify";
import type { TaskKind } from "./types";

export interface PlayerTrack {
  src: string;
  title: string;
  /** 决定播放条用哪条音轨色；非任务产物（参考录音等）可以不给 */
  kind?: TaskKind;
  /** 本机文件路径，用于「打开所在位置」 */
  path?: string;
}

/** list 只对音乐作品有意义：放完接歌单里的下一首 */
export type LoopMode = "none" | "list" | "one";

export interface PlayerState {
  track: PlayerTrack | null;
  playing: boolean;
  position: number;
  duration: number;
  rate: number;
  volume: number;
  /** 静音不改 volume，取消后能回到原来的音量 */
  muted: boolean;
  loop: LoopMode;
}

export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2];
const TICK_MS = 50;
const VOLUME_STORAGE_KEY = "audiodesk.musicPlayer.volume";

function savedVolume(): number {
  try {
    return parseSavedVolume(localStorage.getItem(VOLUME_STORAGE_KEY));
  } catch {
    return DEFAULT_PLAYER_VOLUME;
  }
}

const listeners = new Set<() => void>();
const endedListeners = new Set<(track: PlayerTrack) => void>();
let state: PlayerState = { track: null, playing: false, position: 0, duration: 0, rate: 1, volume: savedVolume(), muted: false, loop: "none" };
let element: HTMLAudioElement | null = null;
let frame = 0;
let lastTick = 0;

function set(patch: Partial<PlayerState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

const stop = () => element?.pause();

// timeupdate 每秒只有 4 次，进度会一顿一顿；播放期间改用动画帧并限到 20fps
function tick(now: number) {
  if (!element || element.paused) return;
  if (now - lastTick >= TICK_MS) {
    lastTick = now;
    set({ position: element.currentTime });
  }
  frame = requestAnimationFrame(tick);
}

function ensureElement() {
  if (element) return element;
  const audio = new Audio();
  audio.preload = "auto";
  const syncDuration = () => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) set({ duration: audio.duration });
  };
  audio.addEventListener("loadedmetadata", syncDuration);
  audio.addEventListener("durationchange", syncDuration);
  audio.addEventListener("play", () => {
    claimAudio(stop);
    set({ playing: true });
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(tick);
  });
  audio.addEventListener("pause", () => {
    releaseAudio(stop);
    cancelAnimationFrame(frame);
    set({ playing: false, position: audio.currentTime });
  });
  // 窗口最小化或收进托盘后动画帧会停，靠它维持进度
  audio.addEventListener("timeupdate", () => {
    if (!audio.paused) set({ position: audio.currentTime });
  });
  audio.addEventListener("ended", () => {
    const { track } = state;
    set({ playing: false, position: 0 });
    if (track) for (const listener of endedListeners) listener(track);
  });
  audio.addEventListener("error", () => {
    if (!state.track) return;
    notify(`无法播放「${state.track.title}」，文件可能已被移动或删除`, "error");
    set({ playing: false });
  });
  element = audio;
  return audio;
}

/**
 * 全局唯一的播放器。
 *
 * 声音不挂在页面组件上：过去切换页面会卸载 <audio>，听到一半就断。
 * 现在各处的波形只是它的「视图」，底部走带条始终跟着同一条音轨。
 */
export const player = {
  getState: () => state,

  /** 此刻的真实进度；state.position 最多滞后一次刷新 */
  currentTime: () => (state.track && element && !element.ended ? element.currentTime : state.position),

  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  /** 一条音轨自然放完（单曲循环不算）时通知 */
  onEnded(listener: (track: PlayerTrack) => void) {
    endedListeners.add(listener);
    return () => {
      endedListeners.delete(listener);
    };
  },

  play(track: PlayerTrack, from?: number) {
    const audio = ensureElement();
    if (state.track?.src !== track.src) {
      audio.src = track.src;
      audio.playbackRate = state.rate;
      audio.volume = state.muted ? 0 : state.volume;
      audio.loop = state.loop === "one";
      set({ track, position: from ?? 0, duration: 0 });
    } else {
      set({ track: { ...state.track, ...track } });
    }
    if (from != null) audio.currentTime = from;
    void audio.play().catch((error: unknown) => {
      // 快速切歌时上一次 play() 会以 AbortError 结束，不算失败；加载失败由 error 事件提示
      if (error instanceof DOMException && error.name !== "NotAllowedError") return;
      notify("无法开始播放，请再点一次播放", "error");
    });
  },

  toggle(track?: PlayerTrack) {
    if (track && state.track?.src !== track.src) {
      player.play(track);
      return;
    }
    if (!state.track) return;
    if (ensureElement().paused) player.play(state.track);
    else stop();
  },

  seek(seconds: number) {
    if (!state.track) return;
    const audio = ensureElement();
    const next = Math.max(0, Math.min(state.duration || seconds, seconds));
    audio.currentTime = next;
    set({ position: next });
  },

  setRate(rate: number) {
    if (element) element.playbackRate = rate;
    set({ rate });
  },

  setVolume(volume: number) {
    const next = Math.max(0, Math.min(1, volume));
    const muted = next > 0 ? false : state.muted;
    if (element) element.volume = muted ? 0 : next;
    set({ volume: next, muted });
    try {
      localStorage.setItem(VOLUME_STORAGE_KEY, String(next));
    } catch {
      /* 存不下只影响下次启动的默认音量 */
    }
  },

  setMuted(muted: boolean) {
    // 音量本来就被拖到 0 时，取消静音要能真的恢复出声音
    if (!muted && state.volume === 0) {
      player.setVolume(DEFAULT_PLAYER_VOLUME);
      return;
    }
    if (element) element.volume = muted ? 0 : state.volume;
    set({ muted });
  },

  setLoop(loop: LoopMode) {
    if (element) element.loop = loop === "one";
    set({ loop });
  },

  close() {
    stop();
    set({ track: null, playing: false, position: 0, duration: 0 });
    if (element) {
      element.removeAttribute("src");
      element.load();
    }
  },
};

/** 只订阅自己关心的切片；选择器要返回原始值或稳定引用，否则每一帧都会重渲染。 */
export function usePlayer<T>(selector: (state: PlayerState) => T): T {
  return useSyncExternalStore(
    player.subscribe,
    () => selector(state),
  );
}
