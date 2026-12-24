import { AppError, native } from "./native";
import type { ModelFamily, ModelPackage, ServiceStatus } from "./types";
import { modelFileUrl, packageById, packageLocalDir } from "./catalog";
import { requiredLocalFiles, localFileName } from "./packages";
import { packageDependencyIds } from "./modelDependencies";

export async function engineGet<T = unknown>(path: string): Promise<T> {
  const res = await native.engineJson({ method: "GET", path });
  return res.json as T;
}

export async function enginePost<T = unknown>(path: string, body?: unknown, timeoutMs?: number): Promise<T> {
  const res = await native.engineJson({ method: "POST", path, body, timeoutMs });
  return res.json as T;
}

/**
 * 跑一次通用任务，音频由后端写进 `${pending}\\engine`，页面只拿到路径。
 * 整首歌的 Base64 音频动辄上百 MB，不要再走 enginePost 传给页面。
 */
export async function engineRun<T = unknown>(body: unknown, pending: string, timeoutMs?: number): Promise<T> {
  const res = await native.engineJson({ method: "POST", path: "/v1/tasks/run", body, timeoutMs, audioDir: engineAudioDir(pending) });
  return res.json as T;
}

export function engineAudioDir(pending: string) {
  return `${pending}\\engine`;
}

export async function health() {
  return engineGet<{ status?: string; models?: number; backend?: string; ui_management?: boolean }>("/health");
}

export async function listModels() {
  return engineGet<{ data?: Array<{ id: string; owned_by?: string }> }>("/v1/models?include_params=true");
}

export async function loadModel(body: Record<string, unknown>) {
  return enginePost("/v1/models/load", body, 180_000);
}

const loadedSessionKeys = new Map<string, string>();

function sessionOptionsSignature(opts?: Record<string, string>): string {
  if (!opts) return "";
  return Object.entries(opts)
    .filter(([, v]) => v !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

export async function unloadAll() {
  const errors: string[] = [];
  loadedSessionKeys.clear();
  try {
    await enginePost("/v1/tasks/unload_all_models", {});
    return;
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  try {
    await enginePost("/v1/models/unload", { id: "*" });
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    throw new AppError({
      category: "operational",
      code: "unload",
      message: `释放模型失败：${errors.join("；")}`,
      operation: "unloadAll",
    });
  }
}

export async function installPackage(id: string) {
  return enginePost<{ id: string; state: string; message: string }>("/v1/ui/models/install", { id }, 10_000);
}

export async function stopInstall(id: string) {
  return enginePost("/v1/ui/models/install/stop", { id });
}

export async function installStatus() {
  return engineGet<{ data?: Array<{ id: string; state: string; message: string; downloaded_bytes: number; total_bytes: number; progress_percent: number }> }>(
    "/v1/ui/models/install-status",
  );
}

export async function packageSizes() {
  return engineGet<{ data?: Array<{ id: string; installed: boolean; size_bytes: number | null; message: string; version_state: string }> }>(
    "/v1/ui/models/package-sizes",
  );
}

export async function deletePackage(id: string) {
  return enginePost("/v1/ui/models/delete", { id });
}

export function modelPathFor(modelsRoot: string, pkg: ModelPackage) {
  // Multi-component families such as YuE2 resolve sidecars and component GGUFs
  // relative to the package root. Passing the first sidecar would make the
  // runtime append "sidecars" twice.
  if (pkg.files.some((file) => file.replace(/\\/g, "/").startsWith("sidecars/"))) {
    return packageLocalDir(modelsRoot, pkg);
  }
  return requiredLocalFiles(modelsRoot, pkg)[0] || packageLocalDir(modelsRoot, pkg);
}

export async function ensureLoaded(
  family: ModelFamily,
  pkg: ModelPackage,
  modelsRoot: string,
  task: string,
  sessionOptions?: Record<string, string>,
) {
  const cleanSession = sessionOptions
    ? Object.fromEntries(Object.entries(sessionOptions).filter(([, v]) => v.trim() !== ""))
    : {};
  const nextSig = sessionOptionsSignature(cleanSession);
  const prevSig = loadedSessionKeys.get(pkg.id);
  // LoRA 等 session_options 发生变更（或清空恢复原版底模）时先卸载旧会话，保证重新挂载权重生效
  if (prevSig !== undefined && prevSig !== nextSig) {
    await unloadAll();
  }
  modelUseRevision += 1;
  const path = modelPathFor(modelsRoot, pkg).replace(/\\/g, "/");
  const payload: Record<string, unknown> = {
    id: pkg.id,
    path,
    family: family.family,
    task,
    mode: "offline",
  };
  if (Object.keys(cleanSession).length > 0) {
    payload.session_options = cleanSession;
  }
  await loadModel(payload);
  loadedSessionKeys.set(pkg.id, nextSig);
}

let modelUseRevision = 0;
let sessionTail: Promise<void> = Promise.resolve();

/** Keep all segments of one operation together, then release its model before the next operation. */
export async function withEngineSession<T>(work: () => Promise<T>): Promise<T> {
  const previous = sessionTail;
  let release!: () => void;
  sessionTail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  const revision = modelUseRevision;
  try {
    return await work();
  } finally {
    try {
      if (modelUseRevision !== revision) await unloadAll();
    } catch (error) {
      // A cleanup failure must not discard audio that has already been generated.
      const message = error instanceof Error ? error.message : String(error);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("model-release-warning", { detail: message }));
      }
      console.warn("任务结束后释放模型失败", error);
    } finally {
      release();
    }
  }
}

const STARTING_WAIT_TIMEOUT_MS = 90_000;

async function waitHealthy(signal?: { cancelled: () => boolean }): Promise<ServiceStatus> {
  const deadline = Date.now() + STARTING_WAIT_TIMEOUT_MS;
  for (;;) {
    if (signal?.cancelled()) {
      throw new AppError({ category: "cancelled", code: "cancelled", message: "操作已取消", operation: "ensureEngineReady" });
    }
    const st = await native.serviceStatus();
    if (st.healthy) return st;
    if (Date.now() > deadline) {
      throw new AppError({
        category: "operational",
        code: "not_ready",
        message: "等待引擎服务就绪超时，请到设置页查看服务状态与日志。",
        operation: "ensureEngineReady",
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * 确保引擎服务就绪：未启动时自动拉起并等待健康。
 * 任务执行前调用，避免"模型已安装但服务未运行"直接失败；
 * 对 AI 助手 / MCP 外部提交的任务同样生效。
 */
export async function ensureEngineReady(signal?: { cancelled: () => boolean }): Promise<ServiceStatus> {
  const st = await native.serviceStatus();
  if (st.healthy) return st;
  if (st.lifecycle === "starting") return waitHealthy(signal);
  await native.startService();
  const after = await native.serviceStatus();
  return after.healthy ? after : waitHealthy(signal);
}

/** 目录没列出、但仓库里确实带有 config.json 的模型。其他模型不去试探，免得白等几个源挨个返回 404 */
const PACKAGES_WITH_CONFIG = new Set(["sopro_v2_turbo_f16", "vibeasr_bitnet_i2_s", "vietneu_tts_v3_turbo_q8_0"]);

export async function downloadPackageFiles(
  pkg: ModelPackage,
  modelsRoot: string,
  onFile?: (file: string) => void,
  cancelled?: () => boolean,
) {
  const visited = new Set<string>();
  await downloadPackageWithDependencies(pkg, modelsRoot, pkg.id, visited, onFile, cancelled);
  return packageLocalDir(modelsRoot, pkg);
}

async function downloadPackageWithDependencies(
  pkg: ModelPackage,
  modelsRoot: string,
  downloadId: string,
  visited: Set<string>,
  onFile?: (file: string) => void,
  cancelled?: () => boolean,
) {
  if (visited.has(pkg.id)) return;
  visited.add(pkg.id);
  const destDir = packageLocalDir(modelsRoot, pkg);
  await native.ensureDir(destDir);
  const extras = PACKAGES_WITH_CONFIG.has(pkg.id) ? ["config.json"] : [];
  const listed = pkg.files.length ? pkg.files : [];
  const files = [...new Set([...listed, ...extras.map((f) => `${pkg.strip_prefix ? pkg.strip_prefix + "/" : ""}${f}`)])];
  for (const file of files) {
    if (cancelled?.()) {
      throw new AppError({
        category: "cancelled",
        code: "cancelled",
        message: "操作已取消",
        operation: "download",
      });
    }
    const name = localFileName(pkg, file);
    const dest = `${destDir}\\${name}`;
    if (await native.fileSize(dest)) continue;
    onFile?.(file);
    const url = modelFileUrl(pkg, file);
    try {
      await native.downloadUrl(url, dest, "model-progress", downloadId);
    } catch (err) {
      // 附带文件不是必需的，下载失败不影响已经下好的模型
      const wasCancelled = err instanceof AppError && err.payload.category === "cancelled";
      if (!pkg.files.includes(file) && !wasCancelled) continue;
      throw err;
    }
  }
  for (const dependency of packageDependencies(pkg)) {
    await downloadPackageWithDependencies(dependency, modelsRoot, downloadId, visited, onFile, cancelled);
  }
}

export function winToPosix(path: string) {
  return path.replace(/\\/g, "/");
}

export async function packageIsInstalled(modelsRoot: string, pkg: ModelPackage): Promise<boolean> {
  const files = requiredFilesWithDependencies(modelsRoot, pkg);
  if (!files.length) return false;
  for (const file of files) {
    if (!(await native.fileSize(file))) return false;
  }
  return true;
}

export async function collectInstalledIds(modelsRoot: string, packages: ModelPackage[]): Promise<Set<string>> {
  const found = new Set<string>();
  const batch = 32;
  for (let i = 0; i < packages.length; i += batch) {
    const slice = packages.slice(i, i + batch);
    const flags = await Promise.all(slice.map((pkg) => packageIsInstalled(modelsRoot, pkg)));
    slice.forEach((pkg, index) => {
      if (flags[index]) found.add(pkg.id);
    });
  }
  return found;
}

export async function missingPackageFiles(modelsRoot: string, pkg: ModelPackage): Promise<string[]> {
  const missing: string[] = [];
  for (const file of requiredFilesWithDependencies(modelsRoot, pkg)) {
    if (!(await native.fileSize(file))) missing.push(file);
  }
  return missing;
}

function packageDependencies(pkg: ModelPackage): ModelPackage[] {
  return packageDependencyIds(pkg).map((id) => {
    const hit = packageById(id);
    if (!hit) {
      throw new AppError({
        category: "fault",
        code: "model_dependency",
        message: `模型依赖不存在：${pkg.id} -> ${id}`,
        operation: "modelDependency",
      });
    }
    return hit.pkg;
  });
}

function requiredFilesWithDependencies(modelsRoot: string, pkg: ModelPackage): string[] {
  const files: string[] = [];
  const seenPackages = new Set<string>();
  const seenFiles = new Set<string>();
  const visit = (current: ModelPackage) => {
    if (seenPackages.has(current.id)) return;
    seenPackages.add(current.id);
    for (const file of requiredLocalFiles(modelsRoot, current)) {
      const key = file.replace(/\\/g, "/").toLowerCase();
      if (!seenFiles.has(key)) {
        seenFiles.add(key);
        files.push(file);
      }
    }
    packageDependencies(current).forEach(visit);
  };
  visit(pkg);
  return files;
}
