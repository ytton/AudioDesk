import { useSyncExternalStore } from "react";
import { native, onEvent } from "./native";
import type { AppUpdateInfo } from "./types";

export type UpdatePhase = "idle" | "checking" | "available" | "downloading" | "ready" | "installing";

export interface AppUpdateView {
  phase: UpdatePhase;
  info: AppUpdateInfo | null;
  /** 0–100；服务器没给总大小时为 null */
  percent: number | null;
  error: string;
  /** 用户已经点了更新：下载完、没有任务在跑时就安装 */
  wanted: boolean;
  /** 最近一次检查确认已是最新 */
  upToDate: boolean;
}

const FIRST_CHECK_MS = 8_000;
const RECHECK_MS = 6 * 3_600_000;

let view: AppUpdateView = { phase: "idle", info: null, percent: null, error: "", wanted: false, upToDate: false };
const listeners = new Set<() => void>();

function set(patch: Partial<AppUpdateView>) {
  view = { ...view, ...patch };
  listeners.forEach((listener) => listener());
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function percentOf(received: number, total: number): number | null {
  return total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : null;
}

export const appUpdate = {
  get: () => view,

  /** quiet：后台检查，连不上网不打扰用户 */
  async check(quiet = false) {
    // 正在下载或安装时不重查，否则会丢掉进度
    if (view.phase !== "idle" && view.phase !== "available") return;
    const before = view.phase;
    set({ phase: "checking", error: "", upToDate: false });
    try {
      const info = await native.checkAppUpdate();
      set(info
        ? { phase: info.downloaded ? "ready" : "available", info }
        : { phase: "idle", info: null, upToDate: true });
    } catch (error) {
      set({ phase: before, error: quiet ? "" : message(error) });
    }
  },

  async download() {
    if (view.phase !== "available") {
      if (view.phase === "ready") set({ wanted: true });
      return;
    }
    set({ phase: "downloading", percent: null, error: "", wanted: true });
    try {
      await native.downloadAppUpdate();
      set({ phase: "ready", percent: 100 });
    } catch (error) {
      set({ phase: "available", error: message(error), wanted: false });
    }
  },

  async install() {
    if (view.phase !== "ready") return;
    set({ phase: "installing", error: "" });
    try {
      // 成功时软件会直接退出，不会走到下一行
      await native.installAppUpdate();
    } catch (error) {
      set({ phase: "ready", error: message(error), wanted: false });
    }
  },

  /** 不再自动安装；已经下载的保留，随时可以再点更新 */
  postpone() {
    set({ wanted: false, error: "" });
  },
};

/** 启动后和每隔几小时各查一次 */
export function startAutoCheck(): () => void {
  const first = window.setTimeout(() => void appUpdate.check(true), FIRST_CHECK_MS);
  const timer = window.setInterval(() => void appUpdate.check(true), RECHECK_MS);
  return () => {
    window.clearTimeout(first);
    window.clearInterval(timer);
  };
}

export function listenUpdateProgress() {
  return onEvent<{ received: number; total: number }>("app-update-progress", ({ received, total }) => {
    if (view.phase === "downloading") set({ percent: percentOf(received, total) });
  });
}

export function useAppUpdate(): AppUpdateView {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, appUpdate.get);
}
