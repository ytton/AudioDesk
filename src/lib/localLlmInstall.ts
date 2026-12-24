import { hasActiveQueueTasks, notifySettingsChanged } from "./engineInstall";
import { AppError, native, onEvent } from "./native";
import { queue } from "./queue";
import type { AiSettings, AppTask } from "./types";

const ACTIVE_STATUSES = new Set(["queued", "running", "loading", "saving", "pausing", "cancelling"]);

export interface LocalLlmSetupOptions {
  presetId?: string;
  providerMode?: AiSettings["providerMode"];
  onComplete?: () => Promise<void> | void;
}

export function isLocalLlmTask(task: AppTask): boolean {
  return task.kind === "download" && task.snapshot.localLlm === true;
}

export interface LocalLlmInstallView {
  /** 正在进行的部署任务；没有时为 null */
  activeId: string | null;
  cancelling: boolean;
  message: string;
  percent: number | null;
  /** 最近一次部署失败的原因；取消或重新开始后清空 */
  error: string;
}

/** 从任务队列得出设置页要显示的部署状态。queue 里新任务在前。 */
export function localLlmInstallView(tasks: AppTask[]): LocalLlmInstallView {
  const task = tasks.find(isLocalLlmTask);
  const active = Boolean(task && ACTIVE_STATUSES.has(task.status));
  return {
    activeId: active ? task!.id : null,
    cancelling: task?.status === "cancelling",
    message: active ? task!.downloadMessage || "正在准备下载…" : "",
    percent: active ? task!.downloadPercent ?? null : null,
    error: task?.status === "failed" ? task.error || "部署失败，请重试" : "",
  };
}

/**
 * UI 与 MCP 共用的一键部署本地文本/翻译引擎（llama-server + GGUF 模型）队列入口。
 */
export function enqueueLocalLlmSetup(options: LocalLlmSetupOptions = {}): AppTask {
  const existing = queue.list().find(
    (t) => isLocalLlmTask(t) && ACTIVE_STATUSES.has(t.status),
  );
  if (existing) return existing;

  if (hasActiveQueueTasks()) {
    throw new AppError({
      category: "operational",
      code: "queue_busy",
      message: "当前有其他推理或下载任务正在进行，请等待完成后再安装本地文本模型。",
      operation: "setupLocalLlm",
    });
  }

  return queue.enqueue(
    "download",
    "安装本地文本/翻译模型",
    { localLlm: true, presetId: options.presetId || "" },
    async (task, signal) => {
      let unlisten: (() => void) | null = null;
      try {
        queue.update(task.id, { downloadMessage: "正在检查本地文本引擎环境…", downloadPercent: undefined });
        unlisten = await onEvent<{ stage: string; downloaded: number; total: number; message: string }>(
          "local-llm-progress",
          (p) => {
            const percent = p.total > 0 ? Math.max(0, Math.min(100, (p.downloaded / p.total) * 100)) : undefined;
            queue.update(task.id, {
              downloadMessage: p.message || "正在部署本地文本模型…",
              // 查询版本这类没有总量的阶段不显示百分比
              downloadPercent: percent,
            });
          },
        );
        const before = await native.localLlmStatus();
        const cur = await native.getSettings();
        const targetPreset =
          options.presetId ||
          cur.ai.localModelId ||
          before.presets.find((p) => p.recommended)?.id ||
          before.presets[0]?.id ||
          "qwen2_5_3b_q4_k_m";

        if (!before.runtimeInstalled) {
          queue.update(task.id, { downloadMessage: "正在准备下载本地文本引擎…", downloadPercent: undefined });
          await native.installLocalLlmRuntime();
          if (signal.cancelled()) return { status: "cancelled" };
        }

        const preset = before.presets.find((p) => p.id === targetPreset);
        if (!preset) {
          throw new AppError({
            category: "operational",
            code: "not_found",
            message: `未知内置本地文本模型「${targetPreset}」`,
            operation: "setupLocalLlm",
          });
        }
        if (!preset.installed) {
          queue.update(task.id, {
            downloadMessage: `正在准备下载 ${preset.name}…`,
            downloadPercent: undefined,
          });
          await native.downloadLocalLlmModel(targetPreset);
          if (signal.cancelled()) return { status: "cancelled" };
        }

        const latest = await native.getSettings();
        const nextMode = options.providerMode ?? (latest.ai.providerMode === "external" ? "auto" : latest.ai.providerMode || "auto");
        await native.saveSettings({
          ...latest,
          ai: {
            ...latest.ai,
            localModelId: targetPreset,
            providerMode: nextMode,
          },
        });
        notifySettingsChanged();
        await options.onComplete?.();
        const after = await native.localLlmStatus();
        const note = `本地文本模型已就绪（${targetPreset}），无需收费 API 即可执行歌词/台词翻译与对话`;
        queue.update(task.id, { downloadMessage: note, downloadPercent: 100 });
        return {
          resultPath: after.activeModelPath || preset.localPath,
          resultDir: after.runtimeDir,
          textResult: note,
        };
      } finally {
        unlisten?.();
      }
    },
    { onCancel: () => void native.cancelLocalLlmDownload() },
  );
}
