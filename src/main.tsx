import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { FaultDialog } from "@/components/FaultDialog";
import { ContextMenuHost } from "@/components/ui/context-menu";
import { Toaster } from "@/components/shell/Toaster";
import { setupDevPreview } from "@/dev/preview";
import { installGlobalFaultHandlers } from "@/lib/faults";
import { syncEngineCatalog } from "@/lib/engineCatalog";
import { loadLocalModels } from "@/lib/localModels";
import { suppressBrowserMenu } from "@/lib/contextMenu";
import { initTheme } from "@/lib/theme";
import { trackInputModality } from "@/lib/inputModality";
import "./index.css";
import "./styles/studio.css";

// 主窗口和播放器窗口共用一个入口，但各自只加载自己那份代码
const App = lazy(() => import("./App"));
const MusicPlayerWindow = lazy(() => import("@/components/MusicPlayerWindow").then((m) => ({ default: m.MusicPlayerWindow })));

// 浏览器预览用的假 IPC 只在开发时存在，不打进正式包
if (import.meta.env.DEV) setupDevPreview();
installGlobalFaultHandlers();
initTheme();
trackInputModality();
suppressBrowserMenu();

const isMusicPlayerWindow = new URLSearchParams(window.location.search).get("window") === "music-player";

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
        <Suspense fallback={null}>{isMusicPlayerWindow ? <MusicPlayerWindow /> : <App />}</Suspense>
      </ErrorBoundary>
      <Toaster />
      <ContextMenuHost />
      <FaultDialog />
    </StrictMode>,
  );
}

// 引擎自带的新模型和本地微调模型要在第一帧之前并进 catalog：页面里模型选择器、安装检测都直接读 families。
// 读文件失败或 IPC 还没就绪都不该拖住启动，1.5 秒兜底直接渲染。
const bootstrap = Promise.race([
  Promise.all([syncEngineCatalog(), loadLocalModels()]),
  new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
]);
void bootstrap.catch(() => undefined).finally(render);
