import { describe, expect, it, vi } from "vitest";
import { _resetFaultsForTest, listFaults } from "./faults";
import { AppError } from "./native";
import { TaskQueue } from "./queue";

// queue.test 在 node 环境跑，没有 IndexedDB；把持久化换成 spy 才能断言「有没有写历史」。
const saveHistory = vi.fn(async (..._args: unknown[]) => undefined);
const deleteHistory = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock("./db", () => ({
  saveHistory: (task: unknown) => saveHistory(task),
  deleteHistory: (id: string) => deleteHistory(id),
}));

function waitUntil(q: TaskQueue, pred: () => boolean, ms = 2000) {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let un = () => undefined as void;
    let iv: ReturnType<typeof setInterval> | undefined;
    const t = setTimeout(() => finish(new Error("timeout")), ms);
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      if (iv) clearInterval(iv);
      un();
      if (err) reject(err);
      else resolve();
    };
    un = q.subscribe(() => {
      if (pred()) finish();
    });
    iv = setInterval(() => {
      if (pred()) finish();
    }, 20);
  });
}

describe("queue", () => {
  it.each(["engine", "download"] as const)("serializes conflicting %s downloads while allowing another model download", async kind => {
    const q = new TaskQueue();
    const order: string[] = [];
    let release = () => {};
    const hold = new Promise<void>(resolve => { release = resolve; });
    const first = q.enqueue(kind, "first", { id: "precision-a", downloadKey: "shared-directory" }, async () => {
      order.push("first");
      await hold;
      return {};
    });
    q.enqueue(kind, "second", { id: "precision-b", downloadKey: "shared-directory" }, async () => { order.push("second"); return {}; });
    q.enqueue("download", "independent", { id: "other" }, async () => { order.push("independent"); return {}; });
    await waitUntil(q, () => order.includes("independent"));
    expect(order).toEqual(["first", "independent"]);
    release();
    await waitUntil(q, () => q.list().find(t => t.id === first.id)?.status === "completed" && order.includes("second"));
    expect(order).toEqual(["first", "independent", "second"]);
  });

  it("executes waiting inference tasks FIFO", async () => {
    const q = new TaskQueue();
    const order: string[] = [];
    const gate = { release: () => undefined as void };
    const first = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    q.enqueue("tts", "A", {}, async () => {
      order.push("A");
      await first;
      return {};
    });
    q.enqueue("tts", "B", {}, async () => {
      order.push("B");
      return {};
    });
    q.enqueue("tts", "C", {}, async () => {
      order.push("C");
      return {};
    });
    await waitUntil(q, () => order.includes("A"));
    gate.release();
    await waitUntil(q, () => order.length === 3);
    expect(order).toEqual(["A", "B", "C"]);
  });

  it("cancels queued work immediately and reports program faults", async () => {
    _resetFaultsForTest();
    const q = new TaskQueue();
    const a = q.enqueue("tts", "A", {}, async () => {
      await new Promise((r) => setTimeout(r, 40));
      return {};
    });
    const b = q.enqueue("tts", "B", {}, async () => ({}));
    q.requestCancel(b.id);
    await waitUntil(q, () => q.list().find((t) => t.id === a.id)?.status === "completed");
    expect(q.list().find((t) => t.id === b.id)?.status).toBe("cancelled");
    q.enqueue("tts", "boom", {}, async () => {
      throw new TypeError("cannot read runner");
    });
    await waitUntil(q, () => listFaults().length > 0);
    expect(listFaults()[0]?.message).toContain("cannot read runner");
  });

  it("invokes download cancel hook and does not relabel a finished result as cancelled", async () => {
    const q = new TaskQueue();
    let cancelled = false;
    const started = { go: () => undefined as void };
    const hold = new Promise<void>((resolve) => {
      started.go = resolve;
    });
    const task = q.enqueue(
      "download",
      "dl",
      {},
      async (_t, signal) => {
        await hold;
        if (signal.cancelled()) return { status: "cancelled" as const };
        return { resultDir: "ok" };
      },
      { onCancel: () => { cancelled = true; } },
    );
    await waitUntil(q, () => q.list()[0]?.status === "running");
    q.requestCancel(task.id);
    expect(cancelled).toBe(true);
    expect(q.list()[0]?.status).toBe("cancelling");
    started.go();
    await waitUntil(q, () => ["cancelled", "completed"].includes(q.list()[0]?.status || ""));
    expect(q.list()[0]?.status).toBe("cancelled");

    const doneHold = { go: () => undefined as void };
    const wait = new Promise<void>((resolve) => {
      doneHold.go = resolve;
    });
    const finished = q.enqueue("tts", "fin", {}, async () => {
      await wait;
      return { resultPath: "a.wav" };
    });
    await waitUntil(q, () => q.list().find((t) => t.id === finished.id)?.status === "running");
    q.requestCancel(finished.id);
    doneHold.go();
    await waitUntil(q, () => q.list().find((t) => t.id === finished.id)?.status === "completed");
    expect(q.list().find((t) => t.id === finished.id)?.resultPath).toBe("a.wav");
  });

  it("pauses running work through its hook without relabelling it as cancelled", async () => {
    const q = new TaskQueue();
    const states: string[] = [];
    let release = () => undefined as void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const onPause = vi.fn();
    const task = q.enqueue(
      "download",
      "dl",
      {},
      async (_task, signal) => {
        await hold;
        if (signal.cancelled()) {
          throw new AppError({ category: "cancelled", code: "cancelled", message: "stopped", operation: "download" });
        }
        return {};
      },
      { onPause },
    );
    const unsubscribe = q.subscribe((tasks) => {
      const status = tasks.find((item) => item.id === task.id)?.status;
      if (status && states.at(-1) !== status) states.push(status);
    });
    await waitUntil(q, () => q.list().find((item) => item.id === task.id)?.status === "running");
    q.requestPause(task.id);
    expect(onPause).toHaveBeenCalledOnce();
    expect(q.list().find((item) => item.id === task.id)?.status).toBe("pausing");
    release();
    await waitUntil(q, () => q.list().find((item) => item.id === task.id)?.status === "paused");
    unsubscribe();
    expect(states).toContain("pausing");
    expect(states.at(-1)).toBe("paused");
    expect(states).not.toContain("cancelled");
  });

  it("pauses queued work without starting it", async () => {
    const q = new TaskQueue();
    let release = () => undefined as void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const first = q.enqueue("tts", "first", {}, async () => { await hold; return {}; });
    const runner = vi.fn(async () => ({}));
    const waiting = q.enqueue("tts", "waiting", {}, runner);
    await waitUntil(q, () => q.list().find((item) => item.id === first.id)?.status === "running");
    q.requestPause(waiting.id);
    expect(q.list().find((item) => item.id === waiting.id)?.status).toBe("paused");
    expect(runner).not.toHaveBeenCalled();
    release();
    await waitUntil(q, () => q.list().find((item) => item.id === first.id)?.status === "completed");
    expect(runner).not.toHaveBeenCalled();
  });

  it("restores paused states without turning them into interrupted tasks", () => {
    const q = new TaskQueue();
    const base = { kind: "download", title: "download", createdAt: new Date(0).toISOString(), snapshot: {} } as const;
    q.restore([
      { ...base, id: "paused", status: "paused" },
      { ...base, id: "pausing", status: "pausing" },
      { ...base, id: "running", status: "running" },
    ]);
    expect(q.list().find((task) => task.id === "paused")?.status).toBe("paused");
    expect(q.list().find((task) => task.id === "pausing")?.status).toBe("paused");
    expect(q.list().find((task) => task.id === "running")?.status).toBe("interrupted");
  });

  // 试听与自动转录是页面内的局部操作，产物不回填到任务历史，
  // 否则右侧结果面板会被一次性的试听记录刷满。
  it("runs detached work without touching the task list or history", async () => {
    saveHistory.mockClear();
    const q = new TaskQueue();
    const result = await q.runDetached("clone", { previewOnly: true }, async (task) => {
      expect(task.snapshot.previewOnly).toBe(true);
      return { status: "completed", resultPath: "cache/pending/preview.wav" };
    });
    expect(result.resultPath).toBe("cache/pending/preview.wav");
    expect(q.list()).toHaveLength(0);
    // 不会把任何记录写入历史。
    expect(saveHistory).not.toHaveBeenCalled();
  });

  it("removes a finished result from memory and persisted history", async () => {
    deleteHistory.mockClear();
    const q = new TaskQueue();
    q.restore([{ id: "done", kind: "music", title: "done", status: "completed", createdAt: new Date(0).toISOString(), snapshot: {}, resultPath: "song.wav" }]);
    await expect(q.remove("done")).resolves.toBe(true);
    expect(q.list()).toHaveLength(0);
    expect(deleteHistory).toHaveBeenCalledWith("done");
  });
});
