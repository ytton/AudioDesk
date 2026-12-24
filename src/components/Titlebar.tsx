import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Bot, Moon, Search, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { toggleTheme, useResolvedTheme } from "@/lib/theme";

/** 标志：电平表的五根柱。中间一根用强调色，和走带条、波形是同一套语言。 */
export function Mark() {
  return (
    <svg viewBox="0 0 20 20" className="sd-mark" aria-hidden="true">
      {[[1.5, 7, 6], [5.5, 4, 12], [9.5, 1, 18], [13.5, 5, 10], [17.5, 8, 4]].map(([x, y, h]) => (
        <rect key={x} x={x - 1} y={y} width="2" height={h} rx="1" />
      ))}
    </svg>
  );
}

/** 最小化 / 最大化 / 关闭，主窗口和播放器窗口共用 */
export function WindowControls() {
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
    <>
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
    </>
  );
}

export function Titlebar(props: { onToggleAi?: () => void; aiOpen?: boolean; onOpenPalette?: () => void } = {}) {
  const dark = useResolvedTheme().startsWith("dark");
  return (
    <header className="titlebar flex h-11 shrink-0 items-center overflow-hidden">
      <div className="sd-brand" data-tauri-drag-region>
        <Mark />
        <span>AudioDesk</span>
      </div>
      <div className="drag-region h-full min-w-0 flex-1" data-tauri-drag-region />
      {props.onOpenPalette && (
        <button type="button" className="no-drag sd-search" onClick={props.onOpenPalette}>
          <Search aria-hidden="true" />
          <span>搜索页面、操作、作品</span>
          <kbd>Ctrl K</kbd>
        </button>
      )}
      <div className="drag-region h-full min-w-0 flex-1" data-tauri-drag-region />
      <div className="no-drag flex items-center">
        <button type="button" className="sd-title-tool" aria-label={dark ? "切换到浅色" : "切换到深色"} title={dark ? "切换到浅色" : "切换到深色"} onClick={toggleTheme}>
          {dark ? <Sun /> : <Moon />}
        </button>
        <button
          type="button"
          className={`sd-title-tool${props.aiOpen ? " is-on" : ""}`}
          aria-pressed={props.aiOpen}
          title="AI 助手（Ctrl+J）"
          onClick={() => {
            if (props.onToggleAi) props.onToggleAi();
            else void emit("toggle-ai", null);
          }}
        >
          <Bot />
          <span>助手</span>
        </button>
        <i className="sd-title-divider" aria-hidden="true" />
        <WindowControls />
      </div>
    </header>
  );
}
