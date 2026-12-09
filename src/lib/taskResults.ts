import { reportFault } from "./faults";
import { AppError, isCancelled, isFault } from "./native";
import type { AppTask, AudioTool, SpeechMode, TaskKind, TaskStatus } from "./types";

// 结果面板的作用域。语音页的三个模式各自独立，互不串合：
// 「文字配音」的结果不应该出现在「音色卡」的试听列表里，反之亦然。
export type ResultScope = SpeechMode | "music" | "sfx" | AudioTool | "davinci";

/** 每个 scope 收录哪些任务类型。 */
export function scopeKinds(scope: ResultScope): TaskKind[] {
  return [scope];
}

export function isTaskActive(task: AppTask) {
  return ["queued", "loading", "running", "saving", "pausing", "cancelling"].includes(task.status);
}

// Keep the queue's submission order. A previous successful result must never
// hide a newer task just because that task has not produced a file yet.
export function resultTasks(tasks: AppTask[], scope: ResultScope) {
  const kinds = scopeKinds(scope);
  return tasks.filter(task => kinds.includes(task.kind));
}

export function taskStatusLabel(status: TaskStatus) {
  const labels: Record<TaskStatus, string> = {
    queued: "排队中", loading: "加载模型中", running: "处理中", saving: "保存中", pausing: "暂停中", cancelling: "取消中",
    paused: "已暂停", completed: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断",
  };
  return labels[status];
}

export function taskResultSummary(task: AppTask) {
  if (["tts", "clone", "design"].includes(task.kind)) return String(task.snapshot.text || "");
  if (task.kind === "music" || task.kind === "sfx") return String(task.snapshot.prompt || "");
  // 达芬奇任务标题已含片段名，摘要省略避免重复
  if (task.kind === "davinci") return "";
  return String(task.snapshot.file || "").split(/[\\/]/).pop() || "";
}

export function hasTaskResult(task: AppTask) {
  return Boolean(task.resultPath || task.tracks?.length || task.textResult || task.resultDir);
}

export function resultActionError(error: unknown, onNotice: (message: string) => void) {
  if (isCancelled(error)) return;
  const message = error instanceof Error ? error.message : String(error);
  if (isFault(error) || (error instanceof Error && !(error instanceof AppError))) {
    reportFault({ message, stack: error instanceof Error ? error.stack : undefined,
      source: error instanceof AppError ? "native" : "frontend",
      code: error instanceof AppError ? error.payload.code : "result_action",
      details: error instanceof AppError ? error.payload.details ?? undefined : undefined });
    return;
  }
  onNotice(message);
}
