import { ArrowRight, ListChecks, LoaderCircle, Play, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { FloatingPopover } from "@/components/ui/floating-popover";
import { kindMeta } from "@/lib/kinds";
import { clockTime, isPlayableWork, workTitle, workTracks } from "@/lib/library";
import { player } from "@/lib/player";
import { queue } from "@/lib/queue";
import { isTaskActive, taskStatusLabel } from "@/lib/taskResults";
import type { AppTask } from "@/lib/types";
import { useWorkMenu } from "@/lib/workMenu";
import { formatDuration } from "@/lib/utils";

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** 走带条右端的任务入口：不用切页就能看进度、取消、试听刚完成的作品。 */
export function TaskTray(props: { tasks: AppTask[]; onOpenLibrary: () => void }) {
  const [open, setOpen] = useState(false);
  const openMenu = useWorkMenu();
  const anchor = useRef<HTMLButtonElement>(null);
  const active = props.tasks.filter(isTaskActive);
  const recent = props.tasks.filter((task) => !isTaskActive(task)).slice(0, 5);
  const running = active.find((task) => task.status !== "queued") ?? active[0];
  const now = useNow(active.length > 0);
  const percent = running?.downloadPercent;

  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={`sd-tray-button${active.length ? " is-active" : ""}`}
        aria-expanded={open}
        title={active.length ? `${active.length} 个任务进行中` : "任务"}
        onClick={() => setOpen((value) => !value)}
      >
        {active.length ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <ListChecks aria-hidden="true" />}
        <span>{active.length ? `${active.length} 个进行中` : "任务"}</span>
        {percent != null && <span className="sd-mono">{Math.round(percent)}%</span>}
      </button>
      <FloatingPopover open={open} anchor={anchor.current} onClose={() => setOpen(false)} width={360} gap={10}>
        <div className="sd-tray-head">
          <strong>任务</strong>
          <button type="button" className="sd-link" onClick={() => { setOpen(false); props.onOpenLibrary(); }}>
            查看全部 <ArrowRight aria-hidden="true" />
          </button>
        </div>
        <div className="tool-scroll sd-tray-list">
          {!active.length && !recent.length && <p className="sd-tray-empty">还没有任务。提交一次生成后，进度会显示在这里。</p>}
          {active.map((task) => {
            const meta = kindMeta(task.kind);
            const elapsed = task.startedAt ? now - new Date(task.startedAt).getTime() : 0;
            return (
              <div key={task.id} className="sd-tray-row" onContextMenu={(event) => openMenu(event, task)} style={{ "--tone": `var(--${meta.tone})` } as React.CSSProperties}>
                <span className="sd-kind-icon"><meta.icon aria-hidden="true" /></span>
                <div className="sd-tray-copy">
                  <p title={workTitle(task)}>{workTitle(task)}</p>
                  <span>
                    {task.downloadMessage || (task.kind !== "asr" && task.textResult) || taskStatusLabel(task.status)}
                    {elapsed > 0 && <em className="sd-mono"> · {formatDuration(elapsed)}</em>}
                  </span>
                  <i className={`sd-progress${task.downloadPercent == null ? " is-indeterminate" : ""}${task.status === "queued" ? " is-queued" : ""}`}>
                    <b style={task.downloadPercent != null ? { width: `${task.downloadPercent}%` } : undefined} />
                  </i>
                </div>
                <button type="button" className="ad-tone-btn" title="取消任务" aria-label="取消任务" disabled={task.status === "cancelling"} onClick={() => queue.requestCancel(task.id)}>
                  <X className="size-3.5" />
                </button>
              </div>
            );
          })}
          {recent.length > 0 && <p className="sd-tray-label">最近</p>}
          {recent.map((task) => {
            const meta = kindMeta(task.kind);
            const track = isPlayableWork(task) ? workTracks(task)[0] : undefined;
            const failed = task.status === "failed" || task.status === "interrupted";
            return (
              <div key={task.id} className="sd-tray-row" onContextMenu={(event) => openMenu(event, task)} style={{ "--tone": `var(--${meta.tone})` } as React.CSSProperties}>
                <span className="sd-kind-icon"><meta.icon aria-hidden="true" /></span>
                <div className="sd-tray-copy">
                  <p title={workTitle(task)}>{workTitle(task)}</p>
                  <span className={failed ? "text-destructive" : undefined}>{meta.label} · {taskStatusLabel(task.status)} · {clockTime(task.createdAt)}</span>
                </div>
                {track && (
                  <button type="button" className="ad-tone-btn" title="试听" aria-label="试听" onClick={() => player.toggle({ src: track.url, title: workTitle(task), kind: task.kind, path: track.path })}>
                    <Play className="size-3.5" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </FloatingPopover>
    </>
  );
}
