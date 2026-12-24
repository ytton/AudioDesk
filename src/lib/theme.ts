import { useSyncExternalStore } from "react";

export type ThemeMode = "system" | "light" | "dark";
export type AccentId = "cobalt" | "teal" | "rose" | "amber" | "graphite";

export interface Appearance {
  mode: ThemeMode;
  accent: AccentId;
  /** 左侧导航是否收成图标栏 */
  compactNav: boolean;
}

export const ACCENTS: { id: AccentId; label: string; swatch: string }[] = [
  { id: "cobalt", label: "钴蓝", swatch: "#2456e6" },
  { id: "teal", label: "松绿", swatch: "#0a7468" },
  { id: "rose", label: "玫红", swatch: "#c22b68" },
  { id: "amber", label: "琥珀", swatch: "#a35200" },
  { id: "graphite", label: "石墨", swatch: "#2b323d" },
];

// 与 public/theme-boot.js 使用同一个键：首帧之前就要读到，所以放 localStorage 而不是 IndexedDB
export const APPEARANCE_KEY = "audiodesk.appearance";
export const DEFAULT_APPEARANCE: Appearance = { mode: "system", accent: "cobalt", compactNav: false };

/** 旧版本或被手工改坏的配置都回退到默认值，不让外观设置影响启动。 */
export function parseAppearance(raw: string | null | undefined): Appearance {
  if (!raw) return { ...DEFAULT_APPEARANCE };
  try {
    const value = JSON.parse(raw) as Partial<Appearance> | null;
    if (!value || typeof value !== "object") return { ...DEFAULT_APPEARANCE };
    return {
      mode: value.mode === "light" || value.mode === "dark" ? value.mode : "system",
      accent: ACCENTS.some((item) => item.id === value.accent) ? value.accent! : "cobalt",
      compactNav: value.compactNav === true,
    };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function resolveTheme(mode: ThemeMode, systemDark: boolean): "light" | "dark" {
  if (mode === "system") return systemDark ? "dark" : "light";
  return mode;
}

const listeners = new Set<() => void>();
let current: Appearance = { ...DEFAULT_APPEARANCE };
let media: MediaQueryList | null = null;

function apply() {
  const root = document.documentElement;
  root.dataset.theme = resolveTheme(current.mode, media?.matches ?? false);
  if (current.accent === "cobalt") delete root.dataset.accent;
  else root.dataset.accent = current.accent;
  for (const listener of listeners) listener();
}

export function initTheme() {
  media = window.matchMedia("(prefers-color-scheme: dark)");
  try {
    current = parseAppearance(localStorage.getItem(APPEARANCE_KEY));
  } catch {
    current = { ...DEFAULT_APPEARANCE };
  }
  media.addEventListener("change", apply);
  // 主窗口与独立播放器窗口共用一份外观
  window.addEventListener("storage", (event) => {
    if (event.key !== APPEARANCE_KEY) return;
    current = parseAppearance(event.newValue);
    apply();
  });
  apply();
}

export function setAppearance(patch: Partial<Appearance>) {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(current));
  } catch {
    /* 存储不可用时本次会话仍然生效 */
  }
  apply();
}

export function toggleTheme() {
  setAppearance({ mode: document.documentElement.dataset.theme === "dark" ? "light" : "dark" });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAppearance() {
  return useSyncExternalStore(subscribe, () => current);
}

/** 当前实际生效的明暗；canvas 之类拿不到 CSS 变量的绘制逻辑用它触发重绘。 */
export function useResolvedTheme() {
  return useSyncExternalStore(
    subscribe,
    () => `${document.documentElement.dataset.theme ?? "light"}:${current.accent}`,
  );
}
