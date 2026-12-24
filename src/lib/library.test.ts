import { describe, expect, it, vi } from "vitest";
import { clearableTasks, dayLabel, filterTasks, groupByDay, isPlayableWork, libraryStats, workTitle, workTracks } from "./library";
import type { AppTask } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => `asset://${path}`, invoke: vi.fn() }));

const now = new Date(2026, 11, 24, 12, 0, 0);
const at = (daysAgo: number, hour = 9) => new Date(2026, 11, 24 - daysAgo, hour).toISOString();
const task = (patch: Partial<AppTask>): AppTask => ({
  id: "t", kind: "tts", title: "文字配音", status: "completed", createdAt: at(0), snapshot: {}, resultDir: "C:\\out", resultPath: "C:\\out\\audio.wav", ...patch,
} as AppTask);

const tasks = [
  task({ id: "a", snapshot: { text: "清晨的第一缕光" }, favorite: true }),
  task({ id: "b", kind: "music", snapshot: { title: "晚风", lyrics: "旧站台" }, createdAt: at(1) }),
  task({ id: "c", status: "failed", error: "显存不足", resultDir: undefined, resultPath: undefined, snapshot: { text: "你好" } }),
  task({ id: "d", status: "running", resultDir: undefined, resultPath: undefined, snapshot: { text: "进行中" } }),
  task({ id: "e", kind: "download", title: "下载 Kokoro", createdAt: at(20) }),
];
const all = { query: "", group: "all", status: "all" } as const;

describe("library", () => {
  it("filters by group, status and every search word", () => {
    expect(filterTasks(tasks, { ...all, group: "music" }).map((t) => t.id)).toEqual(["b"]);
    expect(filterTasks(tasks, { ...all, status: "problem" }).map((t) => t.id)).toEqual(["c"]);
    expect(filterTasks(tasks, { ...all, status: "active" }).map((t) => t.id)).toEqual(["d"]);
    expect(filterTasks(tasks, { ...all, status: "favorite" }).map((t) => t.id)).toEqual(["a"]);
    expect(filterTasks(tasks, { ...all, query: "旧站台" }).map((t) => t.id)).toEqual(["b"]);
    expect(filterTasks(tasks, { ...all, query: "清晨 不存在" })).toEqual([]);
  });

  it("names days relative to today and keeps neighbours in one group", () => {
    expect(dayLabel(at(0, 0), now)).toBe("今天");
    expect(dayLabel(at(1, 23), now)).toBe("昨天");
    expect(dayLabel("坏数据", now)).toBe("更早");
    expect(groupByDay([tasks[0], tasks[2], tasks[1]], now).map((g) => [g.label, g.tasks.length])).toEqual([["今天", 2], ["昨天", 1]]);
  });

  it("never offers running or favourite records for clearing", () => {
    expect(clearableTasks(tasks).map((t) => t.id)).toEqual(["b", "c", "e"]);
  });

  it("does not treat downloads as playable works", () => {
    expect(workTracks(tasks[4])).toEqual([]);
    expect(isPlayableWork(tasks[0])).toBe(true);
    expect(isPlayableWork(tasks[3])).toBe(false);
    expect(libraryStats(tasks, now)).toMatchObject({ favorites: 1 });
  });

  it("uses the script as the title and falls back to the task title", () => {
    expect(workTitle(tasks[0])).toContain("清晨");
    expect(workTitle(task({ snapshot: {} }))).toBe("文字配音");
  });
});
