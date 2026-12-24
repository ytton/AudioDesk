import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppTask } from "./types";

vi.mock("./db", () => ({ saveHistory: vi.fn(async () => {}) }));
vi.mock("./native", async original => ({
  ...await original<typeof import("./native")>(),
  native: { removePath: vi.fn(async () => {}), cleanPending: vi.fn(async () => 0) },
}));

import { native } from "./native";
import { resumableDir, sweepPending } from "./pendingCleanup";
import { queue } from "./queue";

const dir = (id: string) => `C:\\cache\\.pending\\${id}`;
const run = async (patch: Partial<AppTask>) => {
  const task = queue.enqueue("music", "歌", {}, async () => patch);
  await vi.waitFor(() => expect(queue.list().find((item) => item.id === task.id)?.finishedAt).toBeTruthy());
  return queue.list().find((item) => item.id === task.id)!;
};

beforeEach(() => { vi.clearAllMocks(); queue.restore([]); });

describe("暂存目录清理", () => {
  it("成功保存后立即删除", async () => {
    const task = await run({ pendingDir: dir("a"), resultDir: "D:\\out" });
    expect(native.removePath).toHaveBeenCalledWith(dir("a"));
    expect(task.pendingDir).toBeUndefined();
  });

  it("部分失败或已取消的任务保留，重试还要用", async () => {
    const failed = await run({ status: "failed", error: "有 1/3 段失败", pendingDir: dir("b") });
    await run({ status: "cancelled", pendingDir: dir("c") });
    expect(native.removePath).not.toHaveBeenCalled();
    expect(resumableDir(failed)).toBe(dir("b"));
  });

  it("只删 .pending 下的目录", async () => {
    await run({ pendingDir: "D:\\我的音乐" });
    expect(native.removePath).not.toHaveBeenCalled();
  });

  it("删除失败不影响任务结果", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(native.removePath).mockRejectedValueOnce(new Error("文件被占用"));
    expect((await run({ pendingDir: dir("d") })).status).toBe("completed");
  });

  it("读不到任何任务记录时不清理", async () => {
    await sweepPending([]);
    expect(native.cleanPending).not.toHaveBeenCalled();
  });

  it("启动时区分可删和要保留的记录", async () => {
    const task = (id: string, patch: Partial<AppTask>) => ({ id, kind: "tts", title: id, createdAt: "", snapshot: {}, status: "completed", ...patch }) as AppTask;
    await sweepPending([
      task("ok", { pendingDir: dir("ok") }),
      task("unsaved", { status: "failed", saveError: "磁盘已满", pendingDir: dir("unsaved") }),
      task("stopped", { status: "interrupted", snapshot: { resumeDir: dir("earlier") } }),
    ]);
    expect(native.cleanPending).toHaveBeenCalledWith(["ok"], ["unsaved", "stopped", "earlier"]);
    expect(resumableDir(task("ok", { pendingDir: dir("ok") }))).toBeUndefined();
  });
});
