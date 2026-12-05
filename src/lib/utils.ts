import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return "未知";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0:00";
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, "0")}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function uid(prefix = "t"): string {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

/** 由任意字符串稳定派生一个头像渐变，保证同一张卡每次颜色一致。 */
export function avatarGradientClass(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return `g${h % 4}`;
}

export function useScrollFade(el: HTMLElement | null) {
  if (!el) return;
  let timer = 0;
  const onScroll = () => {
    el.classList.add("is-scrolling");
    window.clearTimeout(timer);
    timer = window.setTimeout(() => el.classList.remove("is-scrolling"), 800);
  };
  el.addEventListener("scroll", onScroll, { passive: true });
  return () => {
    el.removeEventListener("scroll", onScroll);
    window.clearTimeout(timer);
  };
}
