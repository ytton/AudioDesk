import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppTask, ServiceStatus, Settings } from "./types";

const events = vi.hoisted(() => ({ progress: undefined as undefined | ((event: { path: string; downloaded: number; total: number }) => void), unlisten: vi.fn() }));
vi.mock("./db", () => ({ saveHistory: vi.fn(async () => {}) }));
vi.mock("./engineApi", () => ({
  downloadPackageFiles: vi.fn(async () => ""),
  packageIsInstalled: vi.fn(async () => false),
  missingPackageFiles: vi.fn(async () => [] as string[]),
  installPackage: vi.fn(async () => ({})),
  installStatus: vi.fn(async () => ({ data: [] as Record<string, unknown>[] })),
  stopInstall: vi.fn(async () => ({})),
}));
vi.mock("./native", async original => ({
  ...await original<typeof import("./native")>(),
  native: { cancelDownload: vi.fn(async () => {}) },
  onEvent: vi.fn(async (_name, handler) => { events.progress = handler; return events.unlisten; }),
}));

import { families, packageLocalDir, recommendedPackage } from "./catalog";
import { downloadPackageFiles, installPackage, installStatus, missingPackageFiles, packageIsInstalled, stopInstall } from "./engineApi";
import { enqueueModelDownload } from "./modelDownloads";
import { AppError, native } from "./native";
import { queue } from "./queue";

const family = families.find(family => family.family === "mel_band_roformer")!;
const pkg = family.packages.find(pkg => pkg.id !== recommendedPackage(family)?.id)!;
const externalPkg = families.find(family => family.family === "moss_music_style")!.packages[0];
const settings = { paths: { modelsRoot: "C:\\models" } } as Settings;
const offline = { healthy: false, uiManagement: false } as ServiceStatus;
const managed = { healthy: true, uiManagement: true } as ServiceStatus;
const current = (task: AppTask) => queue.list().find(item => item.id === task.id)!;
const finished = (task: AppTask, status = "completed") => vi.waitFor(() => expect(current(task).status).toBe(status));

beforeEach(() => {
  vi.clearAllMocks();
  queue.restore([]);
  events.progress = undefined;
  vi.mocked(packageIsInstalled).mockResolvedValue(false);
  vi.mocked(missingPackageFiles).mockResolvedValue([]);
  vi.mocked(downloadPackageFiles).mockResolvedValue("");
});

describe("model downloads", () => {
  it("downloads the selected quantization and merges repeated requests while running", async () => {
    let release = () => {};
    const hold = new Promise<string>(resolve => { release = () => resolve(""); });
    vi.mocked(downloadPackageFiles).mockReturnValueOnce(hold);
    const task = enqueueModelDownload(pkg, settings, offline);
    expect(enqueueModelDownload(pkg, settings, offline).id).toBe(task.id);
    await vi.waitFor(() => expect(downloadPackageFiles).toHaveBeenCalledOnce());
    expect(enqueueModelDownload(pkg, settings, offline).id).toBe(task.id);
    expect(downloadPackageFiles).toHaveBeenCalledWith(pkg, settings.paths.modelsRoot, expect.any(Function), expect.any(Function));
    expect(task.snapshot.packageId).toBe(pkg.id);
    expect(task.snapshot.packageId).not.toBe(recommendedPackage(family)?.id);
    expect(queue.list()).toHaveLength(1);
    release();
    await finished(task);
    expect(current(task).resultDir).toBe(packageLocalDir(settings.paths.modelsRoot, pkg));
  });

  it("keeps file progress on the task, ignores another package's events, and releases its listener", async () => {
    let release = () => {};
    vi.mocked(downloadPackageFiles).mockReturnValueOnce(new Promise(resolve => { release = () => resolve(""); }));
    const task = enqueueModelDownload(pkg, settings, offline);
    await vi.waitFor(() => expect(downloadPackageFiles).toHaveBeenCalledOnce());
    events.progress?.({ path: "C:\\models\\other\\weights.gguf", downloaded: 50, total: 100 });
    expect(current(task).downloadPercent).toBeUndefined();
    events.progress?.({ path: `${packageLocalDir(settings.paths.modelsRoot, pkg)}\\weights.gguf`, downloaded: 50, total: 100 });
    expect(current(task).downloadPercent).toBe(50);
    expect(current(task).downloadMessage).toContain("当前文件 weights.gguf");
    release();
    await finished(task);
    expect(events.unlisten).toHaveBeenCalledOnce();
  });

  it("allows a fresh download after a network failure", async () => {
    vi.mocked(downloadPackageFiles).mockRejectedValueOnce(new AppError({ category: "operational", code: "network", message: "connection lost", operation: "download" }));
    const first = enqueueModelDownload(pkg, settings, offline);
    await finished(first, "failed");
    const retry = enqueueModelDownload(pkg, settings, offline);
    expect(retry.id).not.toBe(first.id);
    await finished(retry);
    expect(events.unlisten).toHaveBeenCalledTimes(2);
  });

  it("resumes an interrupted download through the partial-file downloader", async () => {
    const interrupted = {
      id: "old-download",
      kind: "download",
      title: `下载 ${pkg.id}`,
      status: "interrupted",
      createdAt: new Date(0).toISOString(),
      snapshot: {
        packageId: pkg.id,
        downloadKey: packageLocalDir(settings.paths.modelsRoot, pkg).replace(/\\/g, "/").toLowerCase(),
      },
    } as AppTask;
    queue.restore([interrupted]);

    const retry = enqueueModelDownload(pkg, settings, managed, { resume: true });
    expect(retry.id).not.toBe(interrupted.id);
    expect(queue.list()[0].id).toBe(retry.id);
    await finished(retry);
    expect(downloadPackageFiles).toHaveBeenCalledOnce();
    expect(installPackage).not.toHaveBeenCalled();
    expect(current(retry).snapshot.resume).toBe(true);
  });

  it("downloads a multi-upstream package directly even when the engine model manager is available", async () => {
    const task = enqueueModelDownload(externalPkg, settings, managed);
    await finished(task);
    expect(downloadPackageFiles).toHaveBeenCalledWith(
      externalPkg,
      settings.paths.modelsRoot,
      expect.any(Function),
      expect.any(Function),
    );
    expect(installPackage).not.toHaveBeenCalled();
    expect(stopInstall).not.toHaveBeenCalled();
  });

  it("pauses a direct download, keeps it resumable, and continues through the partial-file downloader", async () => {
    let release = () => undefined as void;
    vi.mocked(downloadPackageFiles).mockReturnValueOnce(new Promise(resolve => { release = () => resolve(""); }));
    const task = enqueueModelDownload(pkg, settings, offline);
    await vi.waitFor(() => expect(downloadPackageFiles).toHaveBeenCalledOnce());
    queue.requestPause(task.id);
    expect(current(task).status).toBe("pausing");
    expect(native.cancelDownload).toHaveBeenCalledWith(pkg.id);
    release();
    await finished(task, "paused");
    expect(missingPackageFiles).not.toHaveBeenCalled();

    vi.mocked(downloadPackageFiles).mockClear();
    const resumed = enqueueModelDownload(pkg, settings, managed, { resume: true });
    await finished(resumed);
    expect(resumed.id).not.toBe(task.id);
    expect(downloadPackageFiles).toHaveBeenCalledOnce();
    expect(installPackage).not.toHaveBeenCalled();
  });

  it("stops a managed install when it is paused", async () => {
    let release = () => undefined as void;
    vi.mocked(installPackage).mockReturnValueOnce(new Promise(resolve => {
      release = () => resolve({ id: pkg.id, state: "running", message: "" });
    }));
    const task = enqueueModelDownload(pkg, settings, managed);
    await vi.waitFor(() => expect(installPackage).toHaveBeenCalledWith(pkg.id));
    queue.requestPause(task.id);
    await vi.waitFor(() => expect(stopInstall).toHaveBeenCalledWith(pkg.id));
    release();
    await finished(task, "paused");
    expect(native.cancelDownload).toHaveBeenCalledWith(pkg.id);
  });

  it("reuses a cancelling task until its worker stops", async () => {
    let release = () => {};
    vi.mocked(downloadPackageFiles).mockReturnValueOnce(new Promise(resolve => { release = () => resolve(""); }));
    const task = enqueueModelDownload(pkg, settings, offline);
    await vi.waitFor(() => expect(downloadPackageFiles).toHaveBeenCalledOnce());
    queue.requestCancel(task.id);
    expect(current(task).status).toBe("cancelling");
    expect(enqueueModelDownload(pkg, settings, offline).id).toBe(task.id);
    expect(native.cancelDownload).toHaveBeenCalledWith(pkg.id);
    release();
    await finished(task, "cancelled");
    expect(missingPackageFiles).not.toHaveBeenCalled();
  });

  it("uses the exact package with the service and fills dependencies missing from the managed install", async () => {
    vi.mocked(installStatus).mockResolvedValueOnce({ data: [{ id: pkg.id, state: "complete", message: "", downloaded_bytes: 100, total_bytes: 100, progress_percent: 100 }] });
    vi.mocked(missingPackageFiles).mockResolvedValueOnce(["C:\\models\\missing.gguf"]);
    const task = enqueueModelDownload(pkg, settings, managed);
    await finished(task);
    expect(installPackage).toHaveBeenCalledWith(pkg.id);
    expect(downloadPackageFiles).toHaveBeenCalledWith(pkg, settings.paths.modelsRoot, expect.any(Function), expect.any(Function));
  });

  it("rejects an installation that is still incomplete after dependency fallback", async () => {
    vi.mocked(installStatus).mockResolvedValueOnce({ data: [{ id: pkg.id, state: "complete", message: "", downloaded_bytes: 100, total_bytes: 100, progress_percent: 100 }] });
    vi.mocked(missingPackageFiles).mockResolvedValue(["C:\\models\\missing.gguf"]);
    const task = enqueueModelDownload(pkg, settings, managed);
    await finished(task, "failed");
    expect(downloadPackageFiles).toHaveBeenCalledOnce();
    expect(current(task).error).toContain("missing.gguf");
  });

  it("skips network downloads if the files were installed before the queued job starts", async () => {
    vi.mocked(packageIsInstalled).mockResolvedValueOnce(true);
    const task = enqueueModelDownload(pkg, settings, offline);
    await finished(task);
    expect(downloadPackageFiles).not.toHaveBeenCalled();
    expect(installPackage).not.toHaveBeenCalled();
  });

  it("prefers direct mirror-capable file downloads when preferChinaMirror is enabled", async () => {
    const mirrorSettings = { ...settings, preferChinaMirror: true } as Settings;
    const task = enqueueModelDownload(pkg, mirrorSettings, managed);
    await finished(task);
    expect(downloadPackageFiles).toHaveBeenCalledOnce();
    expect(installPackage).not.toHaveBeenCalled();
  });
});
