import type { LucideIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

export interface MenuAction {
  id: string;
  label: string;
  icon?: LucideIcon;
  danger?: boolean;
  disabled?: boolean;
  run?: () => void;
  /** 有子项时自己不可执行，只负责展开 */
  children?: MenuAction[];
}

/** 条件不满足的项直接写成 false/undefined，省得调用方拼数组 */
export type MenuEntry = MenuAction | "separator" | "" | false | null | undefined;

export interface OpenMenu {
  x: number;
  y: number;
  label: string;
  /** 一条记录里有多个对象（如多条音轨）时，说明菜单作用于哪一个 */
  caption?: string;
  entries: (MenuAction | "separator")[];
  restore: HTMLElement | null;
  /** 每次打开都不同，用来重置焦点和子菜单 */
  key: number;
}

/** 去掉空项，以及因此落在首尾或连在一起的分隔线。 */
export function tidyEntries(entries: readonly MenuEntry[]): (MenuAction | "separator")[] {
  const out: (MenuAction | "separator")[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    if (entry === "separator") {
      if (out.length && out[out.length - 1] !== "separator") out.push(entry);
    } else if (!entry.children || entry.children.length) {
      out.push(entry);
    }
  }
  while (out[out.length - 1] === "separator") out.pop();
  return out;
}

/** 放不下就往另一侧翻，还放不下就贴边。 */
export function placeMenu(at: number, size: number, viewport: number, margin = 8): number {
  const room = viewport - margin;
  const start = at + size <= room ? at : at - size;
  return Math.max(margin, Math.min(start, room - size));
}

/** 输入框和选中的文字要留给系统菜单：那里有复制、粘贴和拼写建议。 */
export function wantsNativeMenu(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const field = target.closest("input, textarea, [contenteditable='true']");
  if (field) return !(field instanceof HTMLInputElement) || !["checkbox", "radio", "range", "button"].includes(field.type);
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim() && selection.containsNode(target, true));
}

const listeners = new Set<() => void>();
let current: OpenMenu | null = null;
let seq = 0;

function set(next: OpenMenu | null) {
  current = next;
  for (const listener of listeners) listener();
}

type PointerLike = Pick<MouseEvent, "clientX" | "clientY" | "target" | "preventDefault"> & { currentTarget: EventTarget | null };

/** 右键和「更多」按钮共用；按钮由键盘触发时没有坐标，退回到按钮下沿。 */
export function openContextMenu(event: PointerLike, menu: { label: string; caption?: string; entries: readonly MenuEntry[] }) {
  if (wantsNativeMenu(event.target)) return;
  const entries = tidyEntries(menu.entries);
  if (!entries.length) return;
  event.preventDefault();
  const box = event.currentTarget instanceof Element ? event.currentTarget.getBoundingClientRect() : null;
  const pointed = event.clientX !== 0 || event.clientY !== 0;
  seq += 1;
  set({
    x: pointed || !box ? event.clientX : box.left,
    y: pointed || !box ? event.clientY : box.bottom + 4,
    label: menu.label,
    caption: menu.caption,
    entries,
    restore: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    key: seq,
  });
}

export function closeContextMenu() {
  if (current) set(null);
}

export function useOpenMenu() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => current,
  );
}

/** WebView 自带的「刷新 / 另存为 / 打印」对桌面软件没有意义，刷新还会丢掉页面状态。 */
export function suppressBrowserMenu() {
  document.addEventListener("contextmenu", (event) => {
    if (!event.defaultPrevented && !wantsNativeMenu(event.target)) event.preventDefault();
  });
}
