import { families } from "./catalog";
import { native } from "./native";
import type { ModelFamily, ModelPackage } from "./types";

/**
 * 本地微调模型：用户自己训练 / 从别处拿到的 GGUF，不在 catalog 里，
 * 引擎却能直接按「家族 + 文件路径」加载（`/v1/models/load` 的 id 是调用方随便起的）。
 *
 * 做法是把文件收进 `<modelsRoot>\Local-Models\<id>\`，然后把它**登记成该家族的一个包**。
 * 这样安装检测、模型选择器、任务执行、删除全都沿用现有链路，不需要任何特例分支。
 */

/** 本地包 id 前缀，用来区分注入的包和 catalog 里的官方包。 */
export const LOCAL_ID_PREFIX = "local_";
/** 模型目录下放本地模型的子目录。 */
export const LOCAL_DIR = "Local-Models";

export interface LocalModelRecord {
  /** 同时作为引擎里的 model id */
  id: string;
  /** 家族 id，决定用哪套推理链路 */
  family: string;
  displayName: string;
  /** 文件在 `Local-Models/<id>/` 下的文件名 */
  fileName: string;
  sizeBytes: number;
  precision: string;
  tensors: number;
  /** 导入前的路径，仅用于说明来源 */
  source?: string;
  addedAt: string;
}

interface StoredFile {
  schema_version: number;
  models: LocalModelRecord[];
}

const STORAGE_NAME = "local-models.json";

let cache: LocalModelRecord[] = [];

export function trimRoot(modelsRoot: string) {
  return modelsRoot.replace(/[\\/]+$/, "");
}

export function localModelDir(modelsRoot: string, rec: Pick<LocalModelRecord, "id">) {
  return `${trimRoot(modelsRoot)}\\${LOCAL_DIR}\\${rec.id}`;
}

export function localModelFilePath(modelsRoot: string, rec: LocalModelRecord) {
  return `${localModelDir(modelsRoot, rec)}\\${rec.fileName}`;
}

/** 合成一个和 catalog 里结构一致的包，落位路径与导入时一致。 */
export function localModelPackage(rec: LocalModelRecord): ModelPackage {
  const target = `${LOCAL_DIR}/${rec.id}`;
  return {
    id: rec.id,
    display_name: rec.displayName,
    format: "gguf",
    precision: rec.precision,
    target_directory: target,
    files: [`${target}/${rec.fileName}`],
    strip_prefix: target,
    download: {
      kind: "unsupported",
      reason: "本地导入的微调模型（文件在模型目录的 Local-Models 下，不走下载）",
    },
  };
}

export function listLocalModels(): LocalModelRecord[] {
  return cache;
}

export function localModelRecord(id: string): LocalModelRecord | undefined {
  return cache.find((item) => item.id === id);
}

export function isLocalModelId(id: string): boolean {
  return id.startsWith(LOCAL_ID_PREFIX);
}

/** 把记录灌进 families（原地改，页面下一帧就能看到）。 */
export function applyLocalModelPackages(records: LocalModelRecord[], target: ModelFamily[] = families) {
  for (const family of target) {
    family.packages = family.packages.filter((pkg) => !isLocalModelId(pkg.id));
  }
  for (const rec of records) {
    const family = target.find((item) => item.family === rec.family);
    if (!family) continue;
    family.packages.push(localModelPackage(rec));
  }
}

export function parseLocalModelsJson(text: string): LocalModelRecord[] {
  const parsed = JSON.parse(text) as Partial<StoredFile> | LocalModelRecord[];
  const rows = Array.isArray(parsed) ? parsed : parsed?.models;
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (row): row is LocalModelRecord =>
      Boolean(row) &&
      typeof row.id === "string" &&
      typeof row.family === "string" &&
      typeof row.fileName === "string" &&
      row.id.startsWith(LOCAL_ID_PREFIX),
  );
}

function slug(text: string, max = 28): string {
  const out = text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return out.slice(0, max);
}

function hash36(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(6, "0").slice(-6);
}

/** 同一个来源文件重复导入会算出同一个 id，直接覆盖旧记录，不会越导越多。 */
export function localModelId(family: string, fileName: string, sourcePath: string): string {
  const base = slug(fileName.replace(/\.gguf$/i, "")) || "model";
  const fam = slug(family, 16) || "model";
  return `${LOCAL_ID_PREFIX}${fam}_${base}_${hash36(`${family}|${sourcePath.toLowerCase()}`)}`;
}

async function storagePath(): Promise<string> {
  const info = await native.getAppInfo();
  const paths = info.paths as Record<string, string>;
  const configFile = paths.configFile || paths.config_file || "";
  const dir =
    paths.appData ||
    paths.app_data ||
    configFile.replace(/[\\/][^\\/]+$/, "") ||
    paths.modelsRoot ||
    paths.models_root ||
    "";
  if (!dir) return "";
  return `${dir.replace(/[\\/]+$/, "")}\\${STORAGE_NAME}`;
}

/** 启动时读一次，把本地模型挂回 catalog；读不到就当没有（首次运行）。 */
export async function loadLocalModels(): Promise<LocalModelRecord[]> {
  try {
    const path = await storagePath();
    if (!path || !(await native.pathExists(path))) {
      cache = [];
    } else {
      cache = parseLocalModelsJson(await native.readText(path));
    }
  } catch {
    cache = [];
  }
  applyLocalModelPackages(cache);
  return cache;
}

async function persist(records: LocalModelRecord[]) {
  cache = records;
  applyLocalModelPackages(records);
  try {
    const path = await storagePath();
    if (!path) return;
    const body: StoredFile = { schema_version: 1, models: records };
    await native.writeText(path, JSON.stringify(body, null, 2));
  } catch {
    /* 记录只丢「下次启动还在」，本次会话里仍然可用 */
  }
}

export interface RegisterItem {
  sourcePath: string;
  fileName: string;
  sizeBytes: number;
  family: string;
  displayName: string;
  precision: string;
  tensors: number;
}

/**
 * 收文件 + 登记。文件已经就在目标目录里（之前导入过）时只更新记录。
 * 进度事件沿用「导入本地模型」那条 `model-import` 通道。
 */
export async function registerLocalModels(input: {
  modelsRoot: string;
  items: RegisterItem[];
  jobId: string;
  moveSource?: boolean;
}): Promise<{ records: LocalModelRecord[]; added: number; replaced: number }> {
  const root = trimRoot(input.modelsRoot);
  if (!root) throw new Error("还没有设置模型目录");

  const next = [...cache];
  const planned: { src: string; dest: string }[] = [];
  const incoming: LocalModelRecord[] = [];
  let replaced = 0;

  for (const item of input.items) {
    const id = localModelId(item.family, item.fileName, item.sourcePath);
    const rec: LocalModelRecord = {
      id,
      family: item.family,
      displayName: item.displayName.trim() || item.fileName.replace(/\.gguf$/i, ""),
      fileName: item.fileName,
      sizeBytes: item.sizeBytes,
      precision: item.precision,
      tensors: item.tensors,
      source: item.sourcePath,
      addedAt: new Date().toISOString(),
    };
    incoming.push(rec);
    const dest = localModelFilePath(root, rec);
    if (dest.toLowerCase() !== item.sourcePath.toLowerCase()) planned.push({ src: item.sourcePath, dest });
  }

  if (planned.length) {
    await native.importModelFiles(input.jobId, planned, Boolean(input.moveSource));
  }

  for (const rec of incoming) {
    const index = next.findIndex((row) => row.id === rec.id);
    if (index >= 0) {
      next[index] = { ...rec, addedAt: next[index].addedAt };
      replaced += 1;
    } else {
      next.push(rec);
    }
  }
  await persist(next);
  return { records: incoming, added: incoming.length - replaced, replaced };
}

export async function unregisterLocalModel(id: string): Promise<void> {
  const next = cache.filter((row) => row.id !== id);
  if (next.length === cache.length) return;
  await persist(next);
}

export function localModelSizeFor(id: string): number | undefined {
  return localModelRecord(id)?.sizeBytes;
}
