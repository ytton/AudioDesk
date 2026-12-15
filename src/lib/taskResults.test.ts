import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { queue } from "./queue";
import { resultTasks, type ResultScope } from "./taskResults";
import type { AppTask } from "./types";

vi.mock("./db", () => ({ saveHistory: vi.fn(async () => {}) }));

function history(id: string, kind: AppTask["kind"], patch: Partial<AppTask> = {}): AppTask {
  return { id, kind, title: id, status: "completed", createdAt: "2026-10-18T04:00:00Z", snapshot: {}, ...patch };
}
function markup(scope: ResultScope = "tts", result = (task: AppTask) => createElement("div", { "data-result-for": task.id }, task.resultPath || task.textResult)) {
  return renderToStaticMarkup(createElement(TaskResultsPanel, { scope, title: "生成结果", footer: "自动保存", onRetry: vi.fn(), onNotice: vi.fn(), children: result }));
}
function gate() {
  let release = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

beforeEach(() => { queue.restore([]); });

describe("task results", () => {
  it("shows a newly submitted task before an older successful result, through queued, running and completed states", async () => {
    queue.restore([history("previous", "clone", { resultPath: "previous.wav" })]);
    const blocker = gate();
    const generated = gate();
    const first = queue.enqueue("asr", "other page", {}, async () => { await blocker.wait; return {}; });
    const next = queue.enqueue("clone", "new clone", { text: "submitted text" }, async () => {
      await generated.wait;
      return { resultPath: "new.wav" };
    });
    try {
      const queued = markup("clone");
      expect(queued).toContain(`data-task-id="${next.id}" data-task-status="queued"`);
      expect(queued.indexOf(`data-task-id="${next.id}"`)).toBeLessThan(queued.indexOf('data-task-id="previous"'));
      expect(queued).toContain("排队中");
      expect(queued).toContain("取消任务");
      expect(queued).toContain("submitted text");
      expect(queued).not.toContain(`data-result-for="${next.id}"`);
      expect(queued).toContain('data-result-for="previous"');
      blocker.release();
      await vi.waitFor(() => expect(queue.list().find(task => task.id === next.id)?.status).toBe("running"));
      expect(markup("clone")).toContain(`data-task-id="${next.id}" data-task-status="running"`);
      expect(markup("clone")).toContain("正在生成音频");
      generated.release();
      await vi.waitFor(() => expect(queue.list().find(task => task.id === next.id)?.status).toBe("completed"));
      const completed = markup("clone");
      expect(completed).toContain(`data-result-for="${next.id}"`);
      expect(completed).toContain("new.wav");
      expect(completed.match(new RegExp(`data-task-id="${next.id}"`, "g"))).toHaveLength(1);
      expect(completed).toContain('data-task-id="previous"');
    } finally {
      blocker.release(); generated.release();
      await vi.waitFor(() => expect(queue.list().filter(task => [next.id, first.id].includes(task.id)).every(task => task.status === "completed")).toBe(true));
    }
  });

  it("keeps cancelled tasks visible with retry, without starting cancelled queued work", async () => {
    const blocker = gate();
    const first = queue.enqueue("asr", "other page", {}, async () => { await blocker.wait; return {}; });
    const runner = vi.fn(async () => ({}));
    const next = queue.enqueue("tts", "cancelled generation", {}, runner);
    try {
      queue.requestCancel(next.id);
      expect(markup()).toContain(`data-task-id="${next.id}" data-task-status="cancelled"`);
      expect(markup()).toContain("已取消");
      expect(markup()).toContain("重试");
      expect(runner).not.toHaveBeenCalled();
    } finally {
      blocker.release();
      await vi.waitFor(() => expect(queue.list().find(task => task.id === first.id)?.status).toBe("completed"));
    }
  });

  it("keeps failures and partial outputs visible instead of falling back to an old success", () => {
    queue.restore([
      history("failed-new", "clone", { status: "failed", error: "one segment failed", resultPath: "partial.wav" }),
      history("successful-old", "clone", { resultPath: "old.wav" }),
    ]);
    const output = markup("clone");
    expect(output.indexOf('data-task-id="failed-new"')).toBeLessThan(output.indexOf('data-task-id="successful-old"'));
    expect(output).toContain("one segment failed");
    expect(output).toContain("partial.wav");
    expect(output).toContain("重试");
  });

  it("exposes save recovery and history failures in the result card", () => {
    queue.restore([history("unsaved", "music", { status: "failed", error: "destination unavailable", saveError: "destination unavailable", pendingDir: "pending", historyError: "history unavailable" })]);
    const output = markup("music");
    expect(output).toContain("destination unavailable");
    expect(output).toContain("history unavailable");
    expect(output).toContain("重新保存");
  });

  it("keeps task kinds in their corresponding results, including active and interrupted records", () => {
    const list = [
      history("clone", "clone", { status: "queued" }), history("music", "music", { status: "running" }),
      history("reference-asr", "asr"), history("download", "download"), history("design", "design", { status: "interrupted" }), history("tts", "tts"),
    ];
    expect(resultTasks(list, "tts").map(task => task.id)).toEqual(["tts"]);
    expect(resultTasks(list, "clone").map(task => task.id)).toEqual(["clone"]);
    expect(resultTasks(list, "design").map(task => task.id)).toEqual(["design"]);
    expect(resultTasks(list, "music").map(task => task.id)).toEqual(["music"]);
    expect(resultTasks(list, "asr").map(task => task.id)).toEqual(["reference-asr"]);
  });

  // 语音页的三个模式是三个独立工作面：一个模式的产物不能跑到另一个模式的列表里。
  it("keeps the three speech modes isolated from each other", () => {
    queue.restore([
      history("tts-1", "tts", { resultPath: "tts.wav" }),
      history("clone-1", "clone", { resultPath: "clone.wav" }),
      history("design-1", "design", { resultPath: "design.wav" }),
    ]);
    expect(markup("tts")).toContain('data-task-id="tts-1"');
    expect(markup("tts")).not.toContain('data-task-id="clone-1"');
    expect(markup("tts")).not.toContain('data-task-id="design-1"');
    expect(markup("clone")).toContain('data-task-id="clone-1"');
    expect(markup("clone")).not.toContain('data-task-id="tts-1"');
    expect(markup("design")).toContain('data-task-id="design-1"');
    expect(markup("design")).not.toContain('data-task-id="clone-1"');
  });

  it("restores interrupted tasks into a visible card with a recovery action", () => {
    queue.restore([history("interrupted", "tts", { status: "running" })]);
    expect(markup()).toContain('data-task-status="interrupted"');
    expect(markup()).toContain("上次退出时任务中断");
    expect(markup()).toContain("重试");
  });

  it("shows the first submitted task immediately on music and transcription pages", () => {
    for (const kind of ["music", "asr"] as const) {
      queue.restore([history("newest", kind, { status: "failed", error: "retry needed" })]);
      expect(markup(kind)).toContain('data-task-id="newest"');
    }
    queue.restore([]);
    expect(markup()).toContain("提交的任务会出现在这里");
  });

  it("renders per-area clear, delete, and reuse actions inside TaskResultsPanel", () => {
    queue.restore([history("sfx-done", "sfx", { status: "completed", resultPath: "door.wav", snapshot: { prompt: "door" } })]);
    const html = renderToStaticMarkup(
      createElement(TaskResultsPanel, {
        scope: "sfx",
        title: "音效结果",
        footer: "自动保存",
        onRetry: vi.fn(),
        onReuse: vi.fn(),
        onNotice: vi.fn(),
        children: (task: AppTask) => createElement("div", null, task.resultPath),
      }),
    );
    expect(html).toContain("清空");
    expect(html).toContain("删除结果记录");
    expect(html).toContain("复用");
  });
});
