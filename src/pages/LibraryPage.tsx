import { CornerUpLeft, FolderOpen, LibraryBig, RotateCcw, Save, Search, Star, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { SendToMenu } from "@/components/SendToMenu";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { AppSelect } from "@/components/ui/select";
import { useAppActions } from "@/lib/appActions";
import { replayKind } from "@/lib/jobs";
import { kindMeta } from "@/lib/kinds";
import {
  clearableTasks, clockTime, filterTasks, groupByDay, LIBRARY_GROUPS, LIBRARY_STATUSES, libraryStats, workModel, workTitle, workTracks,
  type LibraryGroup, type LibraryStatus,
} from "@/lib/library";
import { native } from "@/lib/native";
import { queue } from "@/lib/queue";
import { retryCommit } from "@/lib/results";
import { stripSpeechCues } from "@/lib/speechCues";
import { isTaskActive, resultActionError, taskStatusLabel } from "@/lib/taskResults";
import type { AppTask } from "@/lib/types";
import { useWorkMenu } from "@/lib/workMenu";
import { formatDuration } from "@/lib/utils";

const PAGE = 40;

export function LibraryPage(props: { tasks: AppTask[]; onNotice: (message: string) => void }) {
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<LibraryGroup>("all");
  const [status, setStatus] = useState<LibraryStatus>("all");
  const [limit, setLimit] = useState(PAGE);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState<AppTask[] | null>(null);
  const [deleting, setDeleting] = useState(false);

  const stats = useMemo(() => libraryStats(props.tasks), [props.tasks]);
  const found = useMemo(() => filterTasks(props.tasks, { query, group, status }), [props.tasks, query, group, status]);
  const days = useMemo(() => groupByDay(found.slice(0, limit)), [found, limit]);
  // 只对当前筛选里看得到的条目生效，避免删掉已被筛掉的选中项
  const picked = found.filter((task) => selected.has(task.id) && !isTaskActive(task));
  const filtered = Boolean(query.trim()) || group !== "all" || status !== "all";

  function resetPaging() {
    setLimit(PAGE);
    setSelected(new Set());
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  async function removeAll(tasks: AppTask[]) {
    setDeleting(true);
    let removed = 0;
    try {
      for (const task of tasks) if (await queue.remove(task.id)) removed += 1;
      props.onNotice(`已删除 ${removed} 条记录，音频文件仍在结果目录`);
    } catch (error) {
      resultActionError(error, props.onNotice);
    } finally {
      setDeleting(false);
      setConfirming(null);
      setSelected(new Set());
    }
  }

  const clearable = clearableTasks(found);

  return (
    <div className="sd-library">
      <div className="sd-library-bar">
        <label className="sd-library-search">
          <Search aria-hidden="true" />
          <input
            className="ad-bare-input"
            value={query}
            placeholder="搜索台词、歌词、描述、文件名或模型"
            aria-label="搜索作品与任务"
            onChange={(event) => { setQuery(event.target.value); resetPaging(); }}
          />
          {query && <button type="button" aria-label="清除搜索" onClick={() => { setQuery(""); resetPaging(); }}><X /></button>}
        </label>
        <AppSelect className="w-[132px] shrink-0" value={status} onValueChange={(value) => { setStatus(value as LibraryStatus); resetPaging(); }} items={LIBRARY_STATUSES.map((item) => ({ value: item.id, label: item.label }))} />
      </div>
      <div className="sd-library-bar">
        <div className="sd-filters" role="tablist" aria-label="作品类型">
          {LIBRARY_GROUPS.map((item) => {
            const count = item.kinds.length ? props.tasks.filter((task) => item.kinds.includes(task.kind)).length : props.tasks.length;
            return (
              <button key={item.id} type="button" role="tab" aria-selected={group === item.id} onClick={() => { setGroup(item.id); resetPaging(); }}>
                {item.label}<span className="sd-mono">{count}</span>
              </button>
            );
          })}
        </div>
        {picked.length > 0 ? (
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-[12px] text-muted-foreground">已选 {picked.length} 条</span>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>取消选择</Button>
            <Button size="sm" variant="outline" className="text-destructive" onClick={() => setConfirming(picked)}><Trash2 />删除记录</Button>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-3 text-[12px] text-muted-foreground">
            <span className="sd-library-stats">近 7 天 <b className="sd-mono text-foreground">{stats.week}</b> 件作品{stats.problems > 0 && <>，<b className="sd-mono text-destructive">{stats.problems}</b> 个失败</>}</span>
            {clearable.length > 0 && <Button size="sm" variant="ghost" title="收藏的和进行中的不会被清理" onClick={() => setConfirming(clearable)}><Trash2 />{filtered ? "清理筛选结果" : "清理记录"}</Button>}
          </div>
        )}
      </div>

      <div className="tool-scroll sd-library-list">
        {!found.length && (
          <div className="ad-empty h-full">
            <LibraryBig className="ad-empty-icon" />
            <p>{filtered ? "没有符合条件的记录" : "还没有作品"}</p>
            <p className="text-[12px]">{filtered ? "换个关键词，或放宽筛选条件" : "生成的声音、转录结果和下载任务都会按日期排在这里"}</p>
            {filtered && <Button size="sm" variant="outline" onClick={() => { setQuery(""); setGroup("all"); setStatus("all"); resetPaging(); }}>清除筛选</Button>}
          </div>
        )}
        {days.map((day) => (
          <section key={day.label}>
            <h2 className="sd-day">{day.label}<span className="sd-mono">{day.tasks.length}</span></h2>
            <div className="sd-day-list">
              {day.tasks.map((task) => (
                <LibraryRow key={task.id} task={task} selected={selected.has(task.id)} onToggle={() => toggle(task.id)} onNotice={props.onNotice} />
              ))}
            </div>
          </section>
        ))}
        {found.length > limit && (
          <div className="flex justify-center py-3">
            <Button size="sm" variant="outline" onClick={() => setLimit((value) => value + PAGE)}>再显示 {Math.min(PAGE, found.length - limit)} 条，还有 {found.length - limit} 条</Button>
          </div>
        )}
      </div>

      <Dialog open={Boolean(confirming)} onOpenChange={(open) => { if (!open && !deleting) setConfirming(null); }}>
        <DialogContent>
          <DialogTitle>删除 {confirming?.length ?? 0} 条记录？</DialogTitle>
          <DialogDescription>
            只删除 AudioDesk 里的历史记录，结果目录中的音频和文本文件会保留。记录删除后不能恢复，也无法再复用参数。
            {confirming?.some((task) => task.favorite) ? " 其中包含已收藏的记录。" : ""}
          </DialogDescription>
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={deleting} onClick={() => setConfirming(null)}>保留</Button>
            <Button variant="destructive" disabled={deleting} onClick={() => void removeAll(confirming ?? [])}>{deleting ? "正在删除…" : "删除记录"}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function LibraryRow({ task, selected, onToggle, onNotice }: { task: AppTask; selected: boolean; onToggle: () => void; onNotice: (message: string) => void }) {
  const actions = useAppActions();
  const [saving, setSaving] = useState(false);
  const openMenu = useWorkMenu();
  const meta = kindMeta(task.kind);
  const active = isTaskActive(task);
  const title = workTitle(task);
  const tracks = workTracks(task);
  const replay = replayKind(task);
  const problem = ["failed", "cancelled", "interrupted"].includes(task.status);
  const model = workModel(task);
  const failed = task.status === "failed" || task.status === "interrupted";
  const canReplay = Boolean(actions && replay && replay !== "download");

  async function saveAgain() {
    setSaving(true);
    try {
      const dir = await native.pickFolder("选择结果保存目录");
      if (!dir) return;
      queue.update(task.id, await retryCommit(task, dir));
      onNotice("结果已重新保存");
    } catch (error) {
      resultActionError(error, onNotice);
    } finally {
      setSaving(false);
    }
  }

  return (
    <article className={`sd-row${selected ? " is-selected" : ""}`} style={{ "--tone": `var(--${meta.tone})` } as React.CSSProperties} onContextMenu={(event) => openMenu(event, task)}>
      <label className="sd-row-pick" title={active ? "进行中的任务不能选择" : "选择"}>
        <input type="checkbox" checked={selected} disabled={active} aria-label={`选择 ${title}`} onChange={onToggle} />
        <span className="sd-kind-icon"><meta.icon aria-hidden="true" /></span>
      </label>
      <div className="sd-row-copy">
        <strong title={title}>{title}</strong>
        <p>
          <span>{meta.label}</span>
          {task.status !== "completed" && <span className={failed ? "text-destructive" : active ? "text-primary" : undefined}>{taskStatusLabel(task.status)}</span>}
          {model && <span className="truncate" title={model}>{model}</span>}
          <time className="sd-mono" dateTime={task.createdAt}>{clockTime(task.createdAt)}</time>
          {task.elapsedMs != null && <span className="sd-mono" title="处理用时">{formatDuration(task.elapsedMs)}</span>}
        </p>
        {task.error && <p className="sd-row-error" title={task.error}>{task.error}</p>}
      </div>
      <div className="sd-row-main">
        {tracks.length ? (
          <WaveformPlayer src={tracks[0].url} trackTitle={title} kind={task.kind} path={tracks[0].path} tone={meta.tone} compact />
        ) : task.textResult && !active ? (
          <p className="sd-row-text" title={task.textResult}>{task.textResult}</p>
        ) : active ? (
          <p className="sd-row-text">{task.downloadMessage || task.textResult || taskStatusLabel(task.status)}</p>
        ) : null}
        {tracks.length > 1 && <span className="sd-row-more">另有 {tracks.length - 1} 条音轨，在「{meta.label}」页查看</span>}
      </div>
      <div className="sd-row-tools">
        <button type="button" className={`ad-tone-btn sd-star${task.favorite ? " is-on" : ""}`} aria-pressed={Boolean(task.favorite)} aria-label={task.favorite ? "取消收藏" : "收藏"} title={task.favorite ? "取消收藏" : "收藏，清理记录时会保留"} onClick={() => queue.update(task.id, { favorite: !task.favorite })}><Star className="size-3.5" /></button>
        {tracks[0] && <SendToMenu payload={{ path: tracks[0].path, title, text: ["tts", "clone", "design"].includes(task.kind) ? stripSpeechCues(String(task.snapshot.text || "")) : undefined, language: String(task.snapshot.language || "") }} />}
        {task.saveError && task.pendingDir && <button type="button" className="ad-tone-btn" disabled={saving} aria-label="重新保存" title="重新保存到其他目录" onClick={() => void saveAgain()}><Save className="size-3.5" /></button>}
        {problem && canReplay && <button type="button" className="ad-tone-btn" aria-label="重试" title="按原参数重试" onClick={() => actions!.retry(task)}><RotateCcw className="size-3.5" /></button>}
        {!active && canReplay && <button type="button" className="ad-tone-btn" aria-label="复用参数" title="复用参数" onClick={() => actions!.reuse(task)}><CornerUpLeft className="size-3.5" /></button>}
        {(tracks[0] || task.resultDir) && <button type="button" className="ad-tone-btn" aria-label="打开文件所在位置" title="打开文件所在位置" onClick={() => void (tracks[0] ? native.revealPath(tracks[0].path) : native.openPath(task.resultDir!)).catch((error) => resultActionError(error, onNotice))}><FolderOpen className="size-3.5" /></button>}
        {active
          ? <button type="button" className="ad-tone-btn" aria-label="取消任务" title="取消任务" disabled={task.status === "cancelling"} onClick={() => queue.requestCancel(task.id)}><X className="size-3.5" /></button>
          : <button type="button" className="ad-tone-btn is-danger" aria-label="删除记录" title="删除记录，保留文件" onClick={() => void queue.remove(task.id).catch((error) => resultActionError(error, onNotice))}><Trash2 className="size-3.5" /></button>}
      </div>
    </article>
  );
}
