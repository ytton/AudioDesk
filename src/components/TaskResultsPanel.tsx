import { TaskWarnings } from "@/components/TaskWarnings";
import { AudioLines, CircleCheck, CircleX, Clock3, CornerUpLeft, LoaderCircle, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { packageById } from "@/lib/catalog";
import { native } from "@/lib/native";
import { queue } from "@/lib/queue";
import { retryCommit } from "@/lib/results";
import { hasTaskResult, isTaskActive, resultActionError, resultTasks, taskResultSummary, taskStatusLabel, type ResultScope } from "@/lib/taskResults";
import type { AppTask } from "@/lib/types";
import { useWorkMenu } from "@/lib/workMenu";
import { cn, formatDuration } from "@/lib/utils";

export interface TaskResultActions {
  onRetry: (task: AppTask) => void;
  onReuse?: (task: AppTask) => void;
  onNotice: (message: string) => void;
}

export function TaskResultsPanel(props: TaskResultActions & {
  scope: ResultScope;
  title: string;
  footer: string;
  /** 空列表时的主提示，不传则用通用文案。 */
  emptyText?: string;
  /** 空列表时的次提示。 */
  emptyHint?: string;
  presentation?: "default" | "music" | "speech";
  children: (task: AppTask) => ReactNode;
}) {
  const [tasks, setTasks] = useState(() => queue.list());
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => queue.subscribe(setTasks), []);
  const results = resultTasks(tasks, props.scope);
  const latestId = results[0]?.id;
  const [visibility, setVisibility] = useState(() => ({ headId: latestId,
    count: results.reduce((count, task, index) => isTaskActive(task) ? Math.max(count, index + 1) : count, 20) }));
  // Include newly prepended tasks without evicting an existing player or an
  // unsaved transcription editor at the bottom of the current page.
  const prepended = visibility.headId ? Math.max(0, results.findIndex(task => task.id === visibility.headId)) : 0;
  const visibleCount = visibility.count + prepended;
  useEffect(() => {
    if (visibility.headId !== latestId) setVisibility({ headId: latestId, count: visibleCount });
  }, [latestId, visibility.headId, visibleCount]);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [latestId, props.scope]);
  const activeCount = results.filter(isTaskActive).length;
  const finished = results.filter((task) => !isTaskActive(task) && !task.favorite);

  async function clearFinished() {
    if (!finished.length) return;
    try {
      await Promise.all(finished.map((task) => queue.remove(task.id)));
      props.onNotice(results.some((task) => task.favorite) ? "已清空，收藏的记录仍保留" : "已清空本功能区历史记录");
    } catch (error) {
      resultActionError(error, props.onNotice);
    }
  }

  return (
    <aside className="ad-panel ad-result min-h-0" aria-label={props.title}>
      <div className="flex shrink-0 items-center justify-between gap-2">
        <strong className="min-w-0 truncate font-medium">{props.title}</strong>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-[12px] text-muted-foreground" role="status">
            {activeCount ? `${activeCount} 个进行中` : results.length ? `${results.length} 条记录` : "自动保存"}
          </span>
          {finished.length > 0 && (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              title="清空本功能区已结束的记录（收藏的记录和磁盘文件都会保留）"
              onClick={() => void clearFinished()}
            >
              <Trash2 className="size-3" aria-hidden="true" />
              清空
            </button>
          )}
        </div>
      </div>
      <div ref={scroll} className="tool-scroll min-h-0 flex-1" tabIndex={0} aria-label={`${props.title}列表`}>
        {!results.length ? <div className="ad-empty h-full">
          <AudioLines className="ad-empty-icon" />
          <p>{props.emptyText ?? "提交的任务会出现在这里"}</p>
          <p className="text-[12px]">{props.emptyHint ?? "查看进度，完成后试听或查看结果"}</p>
        </div> : <div className={props.presentation === "music" ? "ad-music-results-list" : props.presentation === "speech" ? "ad-speech-results-list" : "grid gap-3.5"}>
          {results.slice(0, visibleCount).map(task => <TaskResultCard key={task.id} task={task} presentation={props.presentation} onRetry={props.onRetry} onReuse={props.onReuse} onNotice={props.onNotice}>
            {hasTaskResult(task) ? props.children(task) : null}
          </TaskResultCard>)}
          {results.length > visibleCount && <Button variant="outline" size="sm" onClick={() => setVisibility({ headId: latestId, count: visibleCount + 20 })}>
            显示更多记录（还有 {results.length - visibleCount} 条）
          </Button>}
        </div>}
      </div>
      <p className="shrink-0 border-t border-border pt-2.5 text-[12px] text-muted-foreground">{props.footer}</p>
    </aside>
  );
}

function TaskResultCard({ task, onRetry, onReuse, onNotice, children, presentation }: TaskResultActions & { task: AppTask; children: ReactNode; presentation?: "default" | "music" | "speech" }) {
  const [resaving, setResaving] = useState(false);
  const openMenu = useWorkMenu();
  const active = isTaskActive(task);
  const spinning = active && task.status !== "queued";
  const Icon = spinning ? LoaderCircle : task.status === "queued" ? Clock3 : task.status === "completed" ? CircleCheck : CircleX;
  const summary = taskResultSummary(task);
  const model = task.snapshot.builtin ? "内置峰值归一化" : packageById(String(task.snapshot.packageId || ""))?.pkg.display_name;
  const time = new Date(task.createdAt);
  const statusColor = task.status === "completed" ? "text-success" : task.status === "failed" ? "text-destructive" : active ? "text-primary" : "text-muted-foreground";

  async function saveAgain() {
    setResaving(true);
    try {
      const dir = await native.pickFolder("选择结果保存目录");
      if (!dir) return;
      const patch = await retryCommit(task, dir);
      queue.update(task.id, patch);
      onNotice("结果已重新保存");
    } catch (error) { resultActionError(error, onNotice); }
    finally { setResaving(false); }
  }

  if (presentation === "music" || presentation === "speech") {
    const shellClass = presentation === "speech" ? "ad-speech-task-shell" : "ad-music-task-shell";
    if (task.status === "completed" && hasTaskResult(task)) {
      return <article data-task-id={task.id} onContextMenu={(event) => openMenu(event, task)} data-task-status={task.status} className={shellClass}>{children}</article>;
    }
    return <article data-task-id={task.id} onContextMenu={(event) => openMenu(event, task)} data-task-status={task.status} className={shellClass}>
      <div className="ad-music-state-result">
        <div className={cn("ad-music-state-icon", statusColor)}><Icon className={cn(spinning && "animate-spin")} aria-hidden="true" /></div>
        <div className="ad-music-state-copy">
          <h4 title={summary || task.title}>{presentation === "speech" && summary ? summary : task.title}</h4>
          <p className={statusColor} role="status">
            {active && task.textResult ? task.textResult : `${taskStatusLabel(task.status)}${task.error ? ` · ${task.error}` : ""}`}
          </p>
        </div>
        <div className="ad-music-state-actions">
          {!active && ["failed", "cancelled", "interrupted"].includes(task.status) && <Button variant="ghost" size="icon" title="重试" aria-label="重试" onClick={() => onRetry(task)}><RotateCcw /></Button>}
          {!active && onReuse && task.snapshot && <Button variant="ghost" size="icon" title="复用参数" aria-label="复用参数" onClick={() => onReuse(task)}><CornerUpLeft /></Button>}
          {active && <Button variant="ghost" size="icon" title="取消任务" aria-label="取消任务" disabled={task.status === "cancelling"} onClick={() => queue.requestCancel(task.id)}><X /></Button>}
          {!active && <Button variant="ghost" size="icon" title="删除结果记录" aria-label="删除结果记录" onClick={() => {
            void queue.remove(task.id).catch((error) => resultActionError(error, onNotice));
          }}><X /></Button>}
        </div>
      </div>
    </article>;
  }

  return (
    <article
      data-task-id={task.id} onContextMenu={(event) => openMenu(event, task)}
      data-task-status={task.status}
      className="grid min-w-0 gap-1.5 rounded-[10px] border border-border/80 bg-card px-3 py-2.5 shadow-xs transition-shadow hover:shadow-md"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
        <h4 className="min-w-0 break-words text-[13px] font-medium leading-snug">{task.title}</h4>
        <div className="flex shrink-0 items-center gap-1">
          <span className={cn("inline-flex shrink-0 items-center gap-1 text-[12px]", statusColor)} role="status">
            <Icon className={cn("size-3.5", spinning && "animate-spin")} aria-hidden="true" />
            {taskStatusLabel(task.status)}
          </span>
          {!active && (
            <button
              type="button"
              className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
              title="删除结果记录"
              aria-label="删除结果记录"
              onClick={() => void queue.remove(task.id).catch((error) => resultActionError(error, onNotice))}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      {summary && <p className="line-clamp-2 break-words text-[12px] leading-relaxed text-secondary" title={summary}>{summary}</p>}
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[12px] leading-snug text-muted-foreground">
        {model && <span className="min-w-0 truncate" title={model}>{model}</span>}
        {model && !Number.isNaN(time.getTime()) && <span aria-hidden="true">·</span>}
        {!Number.isNaN(time.getTime()) && (
          <time dateTime={task.createdAt} className="tabular-nums">
            {time.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })}
          </time>
        )}
        {task.elapsedMs != null && <span aria-hidden="true">·</span>}
        {task.elapsedMs != null && <span className="tabular-nums">用时 {formatDuration(task.elapsedMs)}</span>}
      </p>
      {active && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
        <p className="text-[12px] text-muted-foreground">
          {task.status === "queued" ? "等待前面的任务完成" : task.status === "cancelling" ? "等待引擎结束当前请求" : task.status === "loading" ? "正在加载所选模型" : task.status === "saving" ? "正在保存结果" : (task.kind === "music" || task.kind === "sfx") && task.textResult ? task.textResult : task.kind === "asr" ? "正在转录音频" : task.kind === "music" || task.kind === "sfx" || ["tts", "clone", "design"].includes(task.kind) ? "正在生成音频" : "正在处理音频"}
        </p>
        <Button variant="outline" size="sm" disabled={task.status === "cancelling"} onClick={() => queue.requestCancel(task.id)}>
          {task.status === "cancelling" ? "取消中…" : "取消任务"}
        </Button>
      </div>}
      {(task.error || task.status === "interrupted") && <p className="select-text break-words text-[12px] text-destructive" role="status">{task.error || "上次退出时任务中断，可重新执行"}</p>}
      <TaskWarnings warnings={task.warnings} />
      {task.historyError && <p className="select-text break-words text-[12px] text-warning" role="status">{task.historyError}</p>}
      {children}
      {!active && (["failed", "cancelled", "interrupted"].includes(task.status) || (onReuse && task.snapshot)) && <div className="flex flex-wrap gap-2">
        {task.saveError && task.pendingDir && <Button variant="outline" size="sm" disabled={resaving} onClick={() => void saveAgain()}>{resaving ? "正在保存…" : "重新保存"}</Button>}
        {["failed", "cancelled", "interrupted"].includes(task.status) && <Button variant="outline" size="sm" onClick={() => onRetry(task)}>重试</Button>}
        {onReuse && task.snapshot && <Button variant="outline" size="sm" onClick={() => onReuse(task)}>复用</Button>}
      </div>}
    </article>
  );
}
