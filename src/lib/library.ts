import { convertFileSrc } from "@tauri-apps/api/core";
import { packageById } from "./catalog";
import { kindMeta } from "./kinds";
import { musicTaskTitle } from "./musicLyricsSync";
import { stripSpeechCues } from "./speechCues";
import { hasTaskResult, isTaskActive } from "./taskResults";
import type { AppTask, TaskKind } from "./types";

export type LibraryGroup = "all" | "speech" | "music" | "sfx" | "audio" | "davinci" | "system";
export type LibraryStatus = "all" | "active" | "completed" | "problem" | "favorite";

export const LIBRARY_GROUPS: { id: LibraryGroup; label: string; kinds: TaskKind[] }[] = [
  { id: "all", label: "全部", kinds: [] },
  { id: "speech", label: "语音", kinds: ["tts", "clone", "design"] },
  { id: "music", label: "音乐", kinds: ["music"] },
  { id: "sfx", label: "音效", kinds: ["sfx"] },
  { id: "audio", label: "音频处理", kinds: ["asr", "vc", "separate", "enhance", "align"] },
  { id: "davinci", label: "达芬奇", kinds: ["davinci"] },
  { id: "system", label: "下载与引擎", kinds: ["download", "engine"] },
];

export const LIBRARY_STATUSES: { id: LibraryStatus; label: string }[] = [
  { id: "all", label: "全部状态" },
  { id: "active", label: "进行中" },
  { id: "completed", label: "已完成" },
  { id: "problem", label: "未完成" },
  { id: "favorite", label: "已收藏" },
];

const fileName = (path: unknown) => String(path || "").split(/[\\/]/).pop() || "";

function clip(text: string, max = 60) {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** 作品标题：优先内容本身（台词、曲名、描述、源文件名），任务名只作兜底。 */
export function workTitle(task: AppTask): string {
  const s = task.snapshot ?? {};
  if (["tts", "clone", "design"].includes(task.kind)) return clip(stripSpeechCues(String(s.text || ""))) || task.title;
  if (task.kind === "music") return musicTaskTitle(task);
  if (task.kind === "sfx") return clip(String(s.title || s.prompt || "")) || (s.videoFile ? `视频拟音 · ${fileName(s.videoFile)}` : task.title);
  if (["asr", "vc", "separate", "enhance", "align"].includes(task.kind)) return fileName(s.file) || task.title;
  return task.title;
}

export function workModel(task: AppTask): string {
  if (task.snapshot?.builtin) return "内置峰值归一化";
  if (task.kind === "download") return "";
  return packageById(String(task.snapshot?.packageId || ""))?.pkg.display_name || "";
}

export interface WorkAudio {
  name: string;
  path: string;
  url: string;
}

/** 历史里可能只有路径没有 url（重启或换版本后），这里统一补齐。 */
export function workTracks(task: AppTask): WorkAudio[] {
  if (task.kind === "download" || task.kind === "engine") return [];
  const tracks = task.tracks?.length
    ? task.tracks
    : task.resultPath
      ? [{ name: fileName(task.resultPath), path: task.resultPath, url: task.audioUrl || "" }]
      : [];
  return tracks.filter((track) => track.path).map((track) => ({ ...track, url: track.url || convertFileSrc(track.path) }));
}

export function isPlayableWork(task: AppTask) {
  return task.status === "completed" && workTracks(task).length > 0;
}

export function isProblem(task: AppTask) {
  return ["failed", "cancelled", "interrupted", "paused"].includes(task.status);
}

function searchText(task: AppTask) {
  const s = task.snapshot ?? {};
  return [
    workTitle(task), task.title, kindMeta(task.kind).label, workModel(task),
    s.text, s.prompt, s.lyrics, s.voice, s.file, s.sourceName, task.textResult, task.error,
  ].filter(Boolean).join("\n").toLowerCase();
}

export function filterTasks(tasks: AppTask[], filter: { query: string; group: LibraryGroup; status: LibraryStatus }) {
  const kinds = LIBRARY_GROUPS.find((item) => item.id === filter.group)?.kinds ?? [];
  const words = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  return tasks.filter((task) => {
    if (kinds.length && !kinds.includes(task.kind)) return false;
    if (filter.status === "active" && !isTaskActive(task)) return false;
    if (filter.status === "completed" && task.status !== "completed") return false;
    if (filter.status === "problem" && !isProblem(task)) return false;
    if (filter.status === "favorite" && !task.favorite) return false;
    if (!words.length) return true;
    const text = searchText(task);
    return words.every((word) => text.includes(word));
  });
}

function dayStart(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function dayLabel(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "更早";
  const days = Math.round((dayStart(now) - dayStart(date)) / 86_400_000);
  if (days <= 0) return "今天";
  if (days === 1) return "昨天";
  const weekday = `周${"日一二三四五六"[date.getDay()]}`;
  if (days < 7) return `${weekday} · ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  const year = date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()} 年 `;
  return `${year}${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/** 输入保持队列顺序（新的在前），相邻同日归为一组。 */
export function groupByDay(tasks: AppTask[], now = new Date()): { label: string; tasks: AppTask[] }[] {
  const groups: { label: string; tasks: AppTask[] }[] = [];
  for (const task of tasks) {
    const label = dayLabel(task.createdAt, now);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.tasks.push(task);
    else groups.push({ label, tasks: [task] });
  }
  return groups;
}

export function clockTime(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function libraryStats(tasks: AppTask[], now = new Date()) {
  const weekAgo = dayStart(now) - 6 * 86_400_000;
  const works = tasks.filter((task) => task.status === "completed" && !["download", "engine"].includes(task.kind) && hasTaskResult(task));
  return {
    works: works.length,
    week: works.filter((task) => new Date(task.createdAt).getTime() >= weekAgo).length,
    favorites: tasks.filter((task) => task.favorite).length,
    active: tasks.filter(isTaskActive).length,
    problems: tasks.filter((task) => task.status === "failed" || task.status === "interrupted").length,
  };
}

/** 批量清理的对象：进行中的不能删，收藏的不自动删。 */
export function clearableTasks(tasks: AppTask[]) {
  return tasks.filter((task) => !isTaskActive(task) && !task.favorite);
}
