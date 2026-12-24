import { useSyncExternalStore } from "react";

export type ToastTone = "info" | "success" | "warning" | "error";
export interface Toast {
  id: number;
  message: string;
  tone: ToastTone;
  count: number;
  /** 毫秒；到点自动收起 */
  duration: number;
  /** 每次重复提示都会变化，用来重启计时 */
  stamp: number;
}

const MAX_VISIBLE = 4;

/**
 * 全应用的提示都走 `onNotice(message)` 这一个字符串接口，这里从措辞推断语气。
 * 顺序有意义：「保存失败，已保留…」要算失败，「请先…」要算提醒而不是普通信息。
 */
export function toneOf(message: string): ToastTone {
  if (/失败|错误|异常|无法|不可用|中断/.test(message)) return "error";
  if (/^请|请先|请选择|请填写|请拖入|请稍候|没有|不能|不支持|需要|提醒|尚未|缺少/.test(message)) return "warning";
  if (/已|完成|就绪|成功/.test(message)) return "success";
  return "info";
}

export function durationOf(message: string, tone: ToastTone) {
  const base = tone === "error" ? 9000 : tone === "warning" ? 6000 : 3600;
  // 长提示给足阅读时间，按中文约每秒 8 字估算
  return Math.min(16_000, Math.max(base, 1600 + message.length * 125));
}

const listeners = new Set<() => void>();
let toasts: Toast[] = [];
let seq = 0;

function emit() {
  for (const listener of listeners) listener();
}

export function notify(message: string, tone: ToastTone = toneOf(message)) {
  const text = message.trim();
  if (!text) return;
  const existing = toasts.find((item) => item.message === text);
  seq += 1;
  if (existing) {
    toasts = toasts.map((item) => (item === existing ? { ...item, count: item.count + 1, stamp: seq } : item));
  } else {
    toasts = [...toasts, { id: seq, message: text, tone, count: 1, duration: durationOf(text, tone), stamp: seq }].slice(-MAX_VISIBLE);
  }
  emit();
}

export function dismissToast(id: number) {
  const next = toasts.filter((item) => item.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emit();
}

export function listToasts() {
  return toasts;
}

export function useToasts() {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, listToasts);
}

export function _resetToastsForTest() {
  toasts = [];
  seq = 0;
}
