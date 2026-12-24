import { deleteHistory, saveHistory } from "./db";
import { beginOperation, reportFault } from "./faults";
import { AppError, isCancelled, isFault, native } from "./native";
import { releasePending } from "./pendingCleanup";
import type { AppTask, TaskKind, TaskStatus } from "./types";
import { uid } from "./utils";

type Listener = (tasks: AppTask[]) => void;
type RunnerSignal = { cancelled: () => boolean; paused: () => boolean };
type Runner = (task: AppTask, signal: RunnerSignal) => Promise<Partial<AppTask>>;
type EnqueueOpts = {
  onCancel?: () => void | Promise<void>;
  onPause?: () => void | Promise<void>;
};

export class TaskQueue {
  private tasks: AppTask[] = [];
  private listeners = new Set<Listener>();
  private pumping = false;
  private inferenceActive = false;
  private downloads = 0;
  private activeDownloads = new Set<string>();
  private runners = new Map<string, Runner>();
  private cancelHooks = new Map<string, () => void | Promise<void>>();
  private pauseHooks = new Map<string, () => void | Promise<void>>();

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    fn(this.tasks.slice());
    return () => {
      this.listeners.delete(fn);
    };
  }

  list() {
    return this.tasks.slice();
  }

  restore(list: AppTask[]) {
    this.tasks = list.map((t) => {
      if (t.status === "pausing") return { ...t, status: "paused" as TaskStatus, pauseRequested: true };
      if (t.status === "running" || t.status === "loading" || t.status === "queued" || t.status === "saving" || t.status === "cancelling") {
        return { ...t, status: "interrupted" as TaskStatus, error: t.error || "上次退出时任务中断，可重新执行" };
      }
      return t;
    });
    this.emit();
  }

  private emit() {
    const copy = this.tasks.slice();
    for (const l of this.listeners) l(copy);
  }

  private persist(task: AppTask) {
    void saveHistory(task).then(() => {
      const current = this.tasks.find(t => t.id === task.id);
      if (current?.historyError) {
        this.tasks = this.tasks.map(t => t.id === task.id ? { ...t, historyError: undefined } : t);
        this.emit();
      }
    }).catch(err => {
      const message = `任务记录保存失败，重启前请保留结果文件：${err instanceof Error ? err.message : String(err)}`;
      this.tasks = this.tasks.map(t => t.id === task.id ? { ...t, historyError: message } : t);
      this.emit();
    });
  }

  update(id: string, patch: Partial<AppTask>) {
    this.tasks = this.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    this.emit();
    const task = this.tasks.find((t) => t.id === id);
    if (task) this.persist(task);
  }

  async remove(id: string): Promise<boolean> {
    const task = this.tasks.find((item) => item.id === id);
    if (!task || ["queued", "loading", "running", "saving", "pausing", "cancelling"].includes(task.status)) return false;
    await deleteHistory(id);
    this.tasks = this.tasks.filter((item) => item.id !== id);
    this.runners.delete(id);
    this.cancelHooks.delete(id);
    this.pauseHooks.delete(id);
    this.emit();
    return true;
  }

  enqueue(kind: TaskKind, title: string, snapshot: Record<string, unknown>, runner: Runner, opts?: EnqueueOpts): AppTask {
    const task: AppTask = {
      id: uid(kind),
      kind,
      title,
      status: "queued",
      createdAt: new Date().toISOString(),
      snapshot,
    };
    this.runners.set(task.id, runner);
    if (opts?.onCancel) this.cancelHooks.set(task.id, opts.onCancel);
    if (opts?.onPause) this.pauseHooks.set(task.id, opts.onPause);
    this.tasks = [task, ...this.tasks];
    this.emit();
    beginOperation();
    this.persist(task);
    void this.pump();
    return task;
  }

  /**
   * 一次性后台调用，不进任务列表、不写历史、不占用队列。
   *
   * 用于页面内的局部操作：试听某段语气、给某段录音自动转录。
   * 这类产物是「立刻播一下」或「填回输入框的内容」，不是用户想留存的结果，
   * 所以不应该出现在右侧结果面板和任务历史里。需要留存的产物走 `enqueue`。
   *
   * 注：仍会串行占用引擎（`ensureEngineReady` 自身保证），但不参与队列调度。
   */
  runDetached(kind: TaskKind, snapshot: Record<string, unknown>, runner: Runner): Promise<Partial<AppTask>> {
    const now = new Date().toISOString();
    const task: AppTask = { id: uid(kind), kind, title: "detached", status: "running", createdAt: now, startedAt: now, snapshot };
    return runner(task, { cancelled: () => false, paused: () => false });
  }

  requestPause(id: string) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task || ["completed", "failed", "cancelled", "interrupted", "paused", "cancelling"].includes(task.status)) return;
    if (task.status === "queued") {
      this.update(id, { status: "paused", finishedAt: new Date().toISOString(), pauseRequested: true });
      this.runners.delete(id);
      this.cancelHooks.delete(id);
      this.pauseHooks.delete(id);
      return;
    }
    if (task.status === "pausing") return;
    this.update(id, { pauseRequested: true, status: "pausing" });
    const hook = this.pauseHooks.get(id);
    if (hook) void Promise.resolve(hook()).catch(() => undefined);
  }

  requestCancel(id: string) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return;
    if (task.status === "queued") {
      this.update(id, { status: "cancelled", finishedAt: new Date().toISOString(), cancelRequested: true });
      this.runners.delete(id);
      this.cancelHooks.delete(id);
      this.pauseHooks.delete(id);
      return;
    }
    if (["completed", "failed", "cancelled", "interrupted"].includes(task.status)) return;
    if (task.status === "paused") {
      this.update(id, { status: "cancelled", finishedAt: new Date().toISOString(), cancelRequested: true, pauseRequested: false });
      return;
    }
    this.update(id, { cancelRequested: true, pauseRequested: false, status: "cancelling" });
    if (task.kind === "engine") void native.cancelEngineDownload();
    const hook = this.cancelHooks.get(id);
    if (hook) void Promise.resolve(hook()).catch(() => undefined);
  }

  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const next = this.nextQueued();
        if (!next) break;
        void this.execute(next);
      }
    } finally {
      this.pumping = false;
    }
  }

  private nextQueued(): AppTask | undefined {
    for (let i = this.tasks.length - 1; i >= 0; i--) {
      const task = this.tasks[i];
      if (task.status === "queued" && this.canStart(task)) return task;
    }
    return undefined;
  }

  private canStart(task: AppTask) {
    const download = task.kind === "download" || task.kind === "engine";
    if (download) return this.downloads < 2 && !this.activeDownloads.has(this.downloadKey(task));
    return !this.inferenceActive;
  }

  private downloadKey(task: AppTask) {
    return task.kind === "engine" ? "engine" : `model:${String(task.snapshot.downloadKey || task.snapshot.id || task.snapshot.packageId || task.id)}`;
  }

  private async execute(task: AppTask) {
    const download = task.kind === "download" || task.kind === "engine";
    if (download) {
      this.downloads += 1;
      this.activeDownloads.add(this.downloadKey(task));
    }
    else this.inferenceActive = true;
    this.update(task.id, { status: "running", startedAt: new Date().toISOString() });
    const started = Date.now();
    try {
      const current = this.tasks.find((t) => t.id === task.id);
      if (current?.cancelRequested) {
        this.update(task.id, {
          status: "cancelled",
          finishedAt: new Date().toISOString(),
          elapsedMs: Date.now() - started,
        });
        return;
      }
      const runner = this.runners.get(task.id);
      if (!runner) throw new Error("任务缺少执行器，请重新提交");
      const patch = await runner(task, {
        cancelled: () => {
          const current = this.tasks.find((t) => t.id === task.id);
          return current?.cancelRequested === true || current?.pauseRequested === true;
        },
        paused: () => {
          const current = this.tasks.find((t) => t.id === task.id);
          return current?.pauseRequested === true && current?.cancelRequested !== true;
        },
      });
      const status = (patch.status as TaskStatus | undefined) ?? "completed";
      this.update(task.id, {
        ...releasePending({ ...patch, status }),
        finishedAt: new Date().toISOString(),
        elapsedMs: Date.now() - started,
      });
    } catch (err) {
      if (isCancelled(err)) {
        const current = this.tasks.find((t) => t.id === task.id);
        this.update(task.id, {
          status: current?.pauseRequested && !current.cancelRequested ? "paused" : "cancelled",
          finishedAt: new Date().toISOString(),
          elapsedMs: Date.now() - started,
        });
      } else {
        const message = err instanceof AppError ? err.message : err instanceof Error ? err.message : String(err);
        const pendingDir = err instanceof AppError && ["save_result", "pending_write"].includes(err.payload.code) ? err.payload.details ?? undefined : undefined;
        const programFault = isFault(err) || err instanceof TypeError || (err instanceof Error && !(err instanceof AppError));
        if (programFault) {
          reportFault({
            message: `任务执行出现程序故障：${message}`,
            stack: err instanceof Error ? err.stack : undefined,
            details: err instanceof AppError ? err.payload.details ?? undefined : undefined,
            code: err instanceof AppError ? err.payload.code : "queue",
            operation: "queue.execute",
            source: "frontend",
          });
        }
        this.update(task.id, {
          status: "failed",
          error: message,
          saveError: err instanceof AppError && err.payload.code === "save_result" ? message : undefined,
          ...(pendingDir ? { pendingDir } : {}),
          finishedAt: new Date().toISOString(),
          elapsedMs: Date.now() - started,
        });
      }
    } finally {
      if (download) {
        this.downloads -= 1;
        this.activeDownloads.delete(this.downloadKey(task));
      }
      else this.inferenceActive = false;
      this.runners.delete(task.id);
      this.cancelHooks.delete(task.id);
      this.pauseHooks.delete(task.id);
      void this.pump();
    }
  }
}

export const queue = new TaskQueue();

export async function notifyIfHidden(title: string, body: string) {
  try {
    const settings = await native.getSettings();
    if (!settings.notifyOnComplete) return;
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    const visible = await win.isVisible();
    const focused = await win.isFocused();
    if (visible && focused) return;
    const { sendNotification, isPermissionGranted, requestPermission } = await import("@tauri-apps/plugin-notification");
    let granted = await isPermissionGranted();
    if (!granted) granted = (await requestPermission()) === "granted";
    if (granted) sendNotification({ title, body });
  } catch {
    /* optional */
  }
}
