import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { FaultDialog } from "@/components/FaultDialog";
import { MusicPlayerWindow } from "@/components/MusicPlayerWindow";
import { setupDevPreview } from "@/dev/preview";
import { installGlobalFaultHandlers } from "@/lib/faults";
import { loadLocalModels } from "@/lib/localModels";
import "./index.css";

setupDevPreview();
installGlobalFaultHandlers();

const isMusicPlayerWindow = new URLSearchParams(window.location.search).get("window") === "music-player";
if (isMusicPlayerWindow) {
  document.documentElement.classList.add("is-music-player-window");
}

function installScrollFade() {
  const timers = new WeakMap<EventTarget, number>();
  document.addEventListener(
    "scroll",
    (ev) => {
      const el = ev.target;
      if (!(el instanceof HTMLElement) || !el.classList.contains("tool-scroll")) return;
      el.classList.add("is-scrolling");
      const prev = timers.get(el);
      if (prev) window.clearTimeout(prev);
      timers.set(
        el,
        window.setTimeout(() => el.classList.remove("is-scrolling"), 800),
      );
    },
    true,
  );
}

installScrollFade();

function render() {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ErrorBoundary variant="shell">
        {isMusicPlayerWindow ? <MusicPlayerWindow /> : <App />}
      </ErrorBoundary>
      <FaultDialog />
    </StrictMode>,
  );
}

// 本地微调模型要在第一帧之前并进 catalog：页面里模型选择器、安装检测都直接读 families。
// 读文件失败或 IPC 还没就绪都不该拖住启动，1.5 秒兜底直接渲染。
const bootstrap = Promise.race([
  loadLocalModels(),
  new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
]);
void bootstrap.catch(() => undefined).finally(render);
