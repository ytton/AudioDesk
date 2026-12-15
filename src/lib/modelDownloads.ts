import { packageLocalDir } from "./catalog";
import { downloadPackageFiles, installPackage, installStatus, missingPackageFiles, packageIsInstalled, stopInstall } from "./engineApi";
import { AppError, native, onEvent } from "./native";
import { queue } from "./queue";
import type { AppTask, ModelPackage, ServiceStatus, Settings } from "./types";
import { formatBytes } from "./utils";

export function modelDownloadKey(modelsRoot: string, pkg: ModelPackage) {
  return packageLocalDir(modelsRoot, pkg).replace(/\\/g, "/").toLowerCase();
}

export function isActiveModelDownload(task: AppTask) {
  return task.kind === "download" && ["queued", "running", "pausing", "cancelling"].includes(task.status);
}

export interface ModelDownloadOptions {
  resume?: boolean;
}

// Both the confirmation dialog and the catalog use this entry point. Enqueue
// synchronously so a second click always sees the first task, even before it runs.
export function enqueueModelDownload(
  pkg: ModelPackage,
  settings: Settings,
  status: ServiceStatus,
  options: ModelDownloadOptions = {},
): AppTask {
  const modelsRoot = settings.paths.modelsRoot;
  if (!modelsRoot.trim()) {
    throw new AppError({ category: "operational", code: "models_root", message: "请先在设置中选择模型目录。", operation: "downloadModel" });
  }
  const downloadKey = modelDownloadKey(modelsRoot, pkg);
  const existing = queue.list().find(task => isActiveModelDownload(task) &&
    task.snapshot.packageId === pkg.id && task.snapshot.downloadKey === downloadKey);
  if (existing) return existing;

  return queue.enqueue(
    "download",
    `下载 ${pkg.display_name || pkg.id}`,
    { id: pkg.id, packageId: pkg.id, downloadKey, resume: Boolean(options.resume) },
    async (task, signal) => {
      const stoppedStatus = () => signal.paused() ? "paused" as const : signal.cancelled() ? "cancelled" as const : null;
      const progress = (message: string, percent?: number) => queue.update(task.id, {
        downloadMessage: message,
        downloadPercent: percent != null && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : undefined,
      });
      async function downloadFiles() {
        let lastUpdate = 0;
        const unlisten = await onEvent<{ path: string; downloaded: number; total: number }>("model-progress", event => {
          if (!event.path.replace(/\\/g, "/").toLowerCase().startsWith(`${downloadKey}/`)) return;
          const now = Date.now();
          if (now - lastUpdate < 500 && event.downloaded !== event.total) return;
          lastUpdate = now;
          const file = event.path.split(/[\\/]/).pop();
          progress(`当前文件 ${file} · ${formatBytes(event.downloaded)}${event.total > 0 ? ` / ${formatBytes(event.total)}` : ""}`,
            event.total > 0 ? event.downloaded / event.total * 100 : undefined);
        });
        try {
          await downloadPackageFiles(pkg, modelsRoot, file => {
            lastUpdate = 0;
            progress(`正在下载 ${file}`);
          }, () => signal.cancelled());
        } finally {
          unlisten();
        }
      }

      const initialStop = stoppedStatus();
      if (initialStop) return { status: initialStop };
      if (await packageIsInstalled(modelsRoot, pkg)) return { resultDir: packageLocalDir(modelsRoot, pkg) };
      progress(options.resume ? "正在检查下载断点" : "正在准备下载");
      const useMirrorDirect = settings.preferChinaMirror === true;
      if (status.healthy && status.uiManagement && !options.resume && !useMirrorDirect && pkg.download?.kind !== "external_files") {
        try {
          const beforeInstall = stoppedStatus();
          if (beforeInstall) return { status: beforeInstall };
          await installPackage(pkg.id);
          let sawRow = false;
          for (let i = 0; i < 600; i++) {
            if (signal.paused()) return { status: "paused" };
            if (signal.cancelled()) {
              await stopInstall(pkg.id);
              return { status: "cancelled" };
            }
            const st = await installStatus();
            const row = (st.data ?? []).find(item => item.id === pkg.id);
            if (row) {
              sawRow = true;
              progress(row.message || "正在下载", row.progress_percent);
              if (row.state === "complete") break;
              if (row.state === "failed" || row.state === "cancelled") {
                throw new AppError({ category: row.state === "cancelled" ? "cancelled" : "operational", code: "install", message: row.message || row.state, operation: "installPackage" });
              }
            }
            if (i === 599) {
              throw new AppError({ category: "operational", code: "timeout", message: sawRow ? "安装超时，未收到完成状态" : "安装状态查询超时，未能确认安装结果", operation: "installPackage" });
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
          const missingAfterManagedInstall = await missingPackageFiles(modelsRoot, pkg);
          if (missingAfterManagedInstall.length) {
            progress("正在补齐模型依赖");
            await downloadFiles();
          }
        } catch (err) {
          if (err instanceof AppError && err.payload.category !== "cancelled" && /404|unavailable|disabled|network|timeout|connect|ssl|tls|reset|eof/i.test(err.message)) {
            await downloadFiles();
          } else {
            throw err;
          }
        }
      } else {
        await downloadFiles();
      }
      const finalStop = stoppedStatus();
      if (finalStop) return { status: finalStop };
      progress("正在检查模型文件");
      const missing = await missingPackageFiles(modelsRoot, pkg);
      if (missing.length) {
        throw new AppError({ category: "operational", code: "install", message: `安装结束但存在缺失或空文件：${missing.map(file => file.split(/[\\/]/).pop()).join("、")}`, operation: "installPackage" });
      }
      return { resultDir: packageLocalDir(modelsRoot, pkg), downloadMessage: "下载完成", downloadPercent: 100 };
    },
    {
      onCancel: async () => {
        await native.cancelDownload(pkg.id);
        if (status.healthy && status.uiManagement && !options.resume && pkg.download?.kind !== "external_files") await stopInstall(pkg.id);
      },
      onPause: async () => {
        await native.cancelDownload(pkg.id);
        if (status.healthy && status.uiManagement && !options.resume && pkg.download?.kind !== "external_files") await stopInstall(pkg.id);
      },
    },
  );
}
