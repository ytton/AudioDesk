import { isUnderDir, sameEnginePath } from "./engineUpdate";
import { AppError, native, onEvent } from "./native";
import { queue } from "./queue";
import type { AppTask, EngineProbe, Settings } from "./types";

const ACTIVE_TASK_STATUSES = new Set(["queued", "running", "loading", "saving", "pausing", "cancelling"]);

export const SETTINGS_CHANGED_EVENT = "audiodesk-settings-changed";

export function notifySettingsChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT));
  }
}

export function hasActiveQueueTasks(excludeTaskId?: string): boolean {
  return queue.list().some((t) => t.id !== excludeTaskId && ACTIVE_TASK_STATUSES.has(t.status));
}

export function isActiveEngineTask(task: AppTask): boolean {
  return task.kind === "engine" && ACTIVE_TASK_STATUSES.has(task.status);
}

export interface EngineInstallOptions {
  url: string;
  dest: string;
  label?: string;
  onDownloadingChange?: (downloading: boolean) => void;
  onComplete?: (info: { probe: EngineProbe; settings: Settings; note: string }) => Promise<void> | void;
}

/**
 * UI 设置页与 MCP 共用的 audio.cpp 引擎下载、校验、切换与旧目录清理入口。
 */
export function enqueueEngineInstall(options: EngineInstallOptions): AppTask {
  const existing = queue.list().find((task) => isActiveEngineTask(task));
  if (existing) {
    if (existing.snapshot.url === options.url && existing.snapshot.dest === options.dest) {
      return existing;
    }
    throw new AppError({
      category: "operational",
      code: "engine_busy",
      message: "已有引擎下载或更新任务正在进行中，请等待完成或先取消后再试。",
      operation: "downloadEngine",
    });
  }
  if (hasActiveQueueTasks()) {
    throw new AppError({
      category: "operational",
      code: "queue_busy",
      message: "当前有推理或模型下载任务正在进行，请等待完成后再更新引擎。",
      operation: "downloadEngine",
    });
  }

  return queue.enqueue(
    "engine",
    options.label || "更新引擎",
    { url: options.url, dest: options.dest },
    async (task, signal) => {
      options.onDownloadingChange?.(true);
      let unlisten: (() => void) | null = null;
      try {
        queue.update(task.id, { downloadMessage: "正在准备下载引擎...", downloadPercent: 0 });
        unlisten = await onEvent<{ stage: string; downloaded: number; total: number; message: string }>(
          "engine-progress",
          (p) => {
            const percent = p.total > 0 ? Math.max(0, Math.min(100, (p.downloaded / p.total) * 100)) : undefined;
            queue.update(task.id, {
              downloadMessage: p.message || "正在下载引擎...",
              ...(percent !== undefined ? { downloadPercent: percent } : {}),
            });
          },
        );
        const cur = await native.getSettings();
        const oldActive = cur.engine.activeVersionDir;
        const replacingActive = sameEnginePath(oldActive, options.dest);
        if (replacingActive) {
          const st = await native.serviceStatus();
          if (st.pid) await native.stopService();
        }
        const p = await native.downloadEngine(options.url, options.dest);
        if (signal.cancelled()) return { status: "cancelled" };
        queue.update(task.id, { downloadMessage: "正在校验并启用引擎...", downloadPercent: 100 });
        const probe = await native.activateEngine(options.dest, false);
        const settings = await native.getSettings();
        let note = `已更新到 ${probe.version || probe.path}`;
        if (!replacingActive && oldActive) {
          if (isUnderDir(cur.engine.installRoot, oldActive)) {
            try {
              await native.deleteEngine(oldActive);
              note += "，旧版本目录已删除";
            } catch {
              // 旧目录删除失败时保留，可在列表中手动删除
            }
          } else {
            note += "；原目录在安装目录之外，未自动删除";
          }
        }
        queue.update(task.id, { downloadMessage: note, downloadPercent: 100 });
        notifySettingsChanged();
        await options.onComplete?.({ probe, settings, note });
        return { resultDir: p.path, textResult: note };
      } finally {
        unlisten?.();
        options.onDownloadingChange?.(false);
      }
    },
    { onCancel: () => void native.cancelEngineDownload() },
  );
}
