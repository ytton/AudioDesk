import { useEffect } from "react";
import { Markdown } from "@/components/Markdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { appUpdate, useAppUpdate } from "@/lib/appUpdate";

/** 软件更新：看更新内容 → 下载 → 没有任务在跑时安装并重启 */
export function AppUpdateDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; busy: boolean }) {
  const { phase, info, percent, error, wanted } = useAppUpdate();
  const waiting = phase === "ready" && wanted && props.busy;

  // 对话框关着也要继续：用户点了更新，任务一结束就装
  useEffect(() => {
    if (phase === "ready" && wanted && !props.busy) void appUpdate.install();
  }, [phase, wanted, props.busy]);

  if (!info) return null;
  const date = info.publishedAt ? new Date(info.publishedAt) : null;

  function close() {
    // 等任务结束时关掉对话框，更新照常进行；其余情况关掉就是先不装
    if (!waiting && phase !== "installing") appUpdate.postpone();
    props.onOpenChange(false);
  }

  return (
    <Dialog open={props.open} onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent>
        <DialogTitle>AudioDesk {info.version}</DialogTitle>
        <DialogDescription>
          当前版本 {info.currentVersion}
          {date && !Number.isNaN(date.getTime()) ? ` · ${date.toLocaleDateString("zh-CN")} 发布` : ""}
        </DialogDescription>
        {info.notes && <div className="ad-update-notes tool-scroll"><Markdown text={info.notes} /></div>}

        {(phase === "downloading" || phase === "installing") && (
          <div role="status">
            <p className="text-[12px] text-muted-foreground">
              {phase === "installing" ? "正在安装，软件会自动重新打开" : `正在下载${percent === null ? "…" : ` ${percent}%`}`}
            </p>
            <span className={`sd-progress${percent === null || phase === "installing" ? " is-indeterminate" : ""}`}>
              <b style={percent === null || phase === "installing" ? undefined : { width: `${percent}%` }} />
            </span>
          </div>
        )}
        {waiting && <p role="status" className="text-[12px] text-muted-foreground">已下载好。还有任务在进行，结束后会自动安装并重新打开。</p>}
        {error && <p role="alert" className="text-[12px] text-destructive">{error}</p>}

        <div className="flex justify-end gap-2">
          {waiting ? (
            <>
              <Button variant="outline" onClick={() => { appUpdate.postpone(); props.onOpenChange(false); }}>先不更新</Button>
              <Button onClick={() => props.onOpenChange(false)}>知道了</Button>
            </>
          ) : phase === "downloading" ? (
            <Button variant="outline" onClick={close}>后台下载，先不安装</Button>
          ) : phase === "installing" ? null : (
            <>
              <Button variant="outline" onClick={close}>以后再说</Button>
              <Button onClick={() => void appUpdate.download()}>{phase === "ready" ? "安装并重启" : error ? "重试" : "更新"}</Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
