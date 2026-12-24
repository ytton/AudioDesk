import { native } from "./native";
import type { AppTask } from "./types";

type PendingTask = Pick<AppTask, "status" | "pendingDir" | "saveError" | "error">;

/** 结果已经完整存进结果目录，暂存的那一份没有用了。 */
function isFullySaved(task: PendingTask): boolean {
  return task.status === "completed" && !task.saveError && !task.error;
}

/** 暂存目录名（即任务 id）；不在 .pending 下的路径一律不碰。 */
function pendingName(dir: string | undefined): string | null {
  return /[\\/]\.pending[\\/]([^\\/]+)[\\/]?$/.exec(dir ?? "")?.[1] ?? null;
}

/** 重试时能接着用的暂存目录：只有没做完的任务才有。 */
export function resumableDir(task: PendingTask): string | undefined {
  return isFullySaved(task) ? undefined : task.pendingDir || undefined;
}

/** 任务成功保存后删掉它的暂存目录，返回应写进任务记录的内容。删除失败不影响任务，下次启动会再清。 */
export function releasePending<T extends Partial<AppTask> & { status: AppTask["status"] }>(patch: T): T {
  if (!isFullySaved(patch) || !pendingName(patch.pendingDir)) return patch;
  void native.removePath(patch.pendingDir!).catch((err) => console.warn("清理暂存目录失败", err));
  return { ...patch, pendingDir: undefined };
}

/**
 * 启动时清理以前留下的暂存目录：已保存的直接删；没有任务记录的满 3 天才删；
 * 保存失败、中断、失败的任务可能还要重试，只要记录还在就保留。
 */
export async function sweepPending(history: AppTask[]): Promise<number> {
  // 一条记录都没有多半是记录库出了问题，这时分不清哪些还有用
  if (!history.length) return 0;
  const finished: string[] = [];
  const keep: string[] = [];
  for (const task of history) {
    (isFullySaved(task) ? finished : keep).push(task.id);
    const name = pendingName(task.pendingDir);
    if (name && name !== task.id) (isFullySaved(task) ? finished : keep).push(name);
    // 正在续做的任务还要读上一次的成功片段
    const resume = pendingName(String(task.snapshot?.resumeDir ?? ""));
    if (resume && !isFullySaved(task)) keep.push(resume);
  }
  return native.cleanPending(finished, keep);
}
