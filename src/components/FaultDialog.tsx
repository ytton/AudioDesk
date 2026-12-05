import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { closeFault, formatFaultCopy, subscribeFaults, type FaultRecord } from "@/lib/faults";

export function FaultDialog() {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState<FaultRecord | null>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);

  useEffect(
    () =>
      subscribeFaults((o, c) => {
        if (o && !openRef.current) {
          const active = document.activeElement;
          lastFocus.current = active instanceof HTMLElement ? active : null;
        }
        openRef.current = o;
        setOpen(o);
        setCurrent(c);
      }),
    [],
  );

  return (
    <Dialog
      modal
      open={open && !!current}
      onOpenChange={(next) => {
        if (!next) closeFault();
      }}
    >
      <DialogContent
        aria-describedby="fault-desc"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          const prev = lastFocus.current;
          if (prev && prev.isConnected && typeof prev.focus === "function" && !prev.closest("[data-tauri-drag-region]")) {
            prev.focus();
            return;
          }
          document.querySelector<HTMLElement>(".titlebar-btn")?.focus();
        }}
      >
        {current && (
          <>
            <DialogTitle className="pr-8 text-[15px] font-medium">软件遇到问题</DialogTitle>
            <DialogDescription id="fault-desc" className="text-[13px] text-foreground">
              {current.message}
            </DialogDescription>
            <p className="text-[12px] text-muted-foreground">
              {current.source} · {new Date(current.lastSeenAt).toLocaleString()}
              {current.count > 1 ? ` · 重复 ${current.count} 次` : ""}
              {current.operation ? ` · ${current.operation}` : ""}
            </p>
            {(current.stack || current.details) && (
              <pre className="tool-scroll max-h-[min(240px,40vh)] whitespace-pre-wrap rounded-[6px] bg-muted p-2 text-[11px] text-secondary">
                {current.details || current.stack}
              </pre>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  void navigator.clipboard.writeText(formatFaultCopy(current));
                }}
              >
                复制日志
              </Button>
              <Button onClick={closeFault}>关闭</Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
