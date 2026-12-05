import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { AudioLines, Bot } from "lucide-react";
import { useEffect, useState } from "react";

export function Titlebar(props: { onToggleAi?: () => void } = {}) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    const sync = async () => setMaximized(await win.isMaximized());
    void sync();
    const un = win.onResized(() => void sync());
    return () => {
      void un.then((f) => f());
    };
  }, []);

  const win = getCurrentWindow();

  return (
    <header className="titlebar flex h-12 shrink-0 items-center overflow-hidden border-b border-border bg-chrome">
      <div className="no-drag flex items-center gap-2 pl-2.5 pr-2">
        <span className="flex size-6 items-center justify-center rounded-[7px] bg-primary text-white">
          <AudioLines className="size-3.5" />
        </span>
        <span className="text-[14px] font-medium">AudioDesk</span>
      </div>
      <div className="drag-region h-full min-w-0 flex-1" data-tauri-drag-region />
      <div className="no-drag flex">
        <button
          type="button"
          className="titlebar-btn"
          aria-label="AI 助手"
          title="AI 助手"
          onClick={() => {
            if (props.onToggleAi) props.onToggleAi();
            else void emit("toggle-ai", null);
          }}
        >
          <Bot />
        </button>
        <button type="button" className="titlebar-btn" aria-label="最小化" onClick={() => void win.minimize()}>
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <rect x="2" y="5.5" width="8" height="1" fill="currentColor" />
          </svg>
        </button>
        <button
          type="button"
          className="titlebar-btn"
          aria-label={maximized ? "还原" : "最大化"}
          onClick={() => void win.toggleMaximize()}
        >
          {maximized ? (
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <rect x="3.2" y="2.2" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1" />
              <rect x="2.2" y="3.8" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1" />
            </svg>
          ) : (
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <rect x="2.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1" />
            </svg>
          )}
        </button>
        <button type="button" className="titlebar-btn close" aria-label="关闭" onClick={() => void win.close()}>
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M3 3 L9 9 M9 3 L3 9" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
      </div>
    </header>
  );
}
