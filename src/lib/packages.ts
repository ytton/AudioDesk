import type { ModelFamily, ModelPackage } from "./types";
import { packageLocalDir } from "./catalog";

export function normalizeFs(path: string) {
  return path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

export function localFileName(pkg: ModelPackage, file: string): string {
  let stripped = file;
  if (pkg.strip_prefix) {
    const prefix = pkg.strip_prefix.replace(/\\/g, "/");
    const posix = file.replace(/\\/g, "/");
    if (posix === prefix) stripped = "";
    else if (posix.startsWith(prefix + "/")) stripped = posix.slice(prefix.length + 1);
  }
  return stripped.replace(/\//g, "\\");
}

export function requiredLocalFiles(modelsRoot: string, pkg: ModelPackage): string[] {
  const dir = packageLocalDir(modelsRoot, pkg);
  return (pkg.files || []).map((file) => `${dir}\\${localFileName(pkg, file)}`).filter((p) => !p.endsWith("\\"));
}

export function isPackageComplete(exists: Set<string> | ((path: string) => boolean), modelsRoot: string, pkg: ModelPackage): boolean {
  const files = requiredLocalFiles(modelsRoot, pkg);
  if (files.length === 0) return false;
  const has =
    typeof exists === "function"
      ? exists
      : (path: string) => exists.has(normalizeFs(path)) || exists.has(path);
  return files.every((file) => has(file) || has(normalizeFs(file)));
}

export function packagesSharingDirectory(families: ModelFamily[], pkg: ModelPackage, modelsRoot: string): ModelPackage[] {
  const dir = normalizeFs(packageLocalDir(modelsRoot, pkg));
  const out: ModelPackage[] = [];
  for (const family of families) {
    for (const other of family.packages) {
      if (other.id === pkg.id) continue;
      if (normalizeFs(packageLocalDir(modelsRoot, other)) === dir) out.push(other);
    }
  }
  return out;
}

export function exclusiveOwnedFiles(families: ModelFamily[], pkg: ModelPackage, modelsRoot: string): string[] {
  const mine = requiredLocalFiles(modelsRoot, pkg);
  const shared = new Set<string>();
  for (const other of packagesSharingDirectory(families, pkg, modelsRoot)) {
    for (const file of requiredLocalFiles(modelsRoot, other)) shared.add(normalizeFs(file));
  }
  return mine.filter((file) => !shared.has(normalizeFs(file)));
}

export function canRemovePackageDirectory(families: ModelFamily[], pkg: ModelPackage, modelsRoot: string): boolean {
  return packagesSharingDirectory(families, pkg, modelsRoot).length === 0;
}

export async function removeExclusivePackageFiles(
  families: ModelFamily[],
  pkg: ModelPackage,
  modelsRoot: string,
  io: {
    removePath: (path: string) => Promise<void>;
    listDir: (path: string) => Promise<string[]>;
  },
): Promise<{ removed: string[]; directoryRemoved: boolean }> {
  const exclusive = exclusiveOwnedFiles(families, pkg, modelsRoot);
  const removed: string[] = [];
  for (const file of exclusive) {
    await io.removePath(file);
    removed.push(file);
  }
  let directoryRemoved = false;
  if (canRemovePackageDirectory(families, pkg, modelsRoot)) {
    const dir = packageLocalDir(modelsRoot, pkg);
    const names = await io.listDir(dir);
    const leftovers = names.filter((n) => n && n !== "." && n !== "..");
    if (leftovers.length === 0) {
      await io.removePath(dir);
      directoryRemoved = true;
    }
  }
  return { removed, directoryRemoved };
}

export function packageStatusLabel(installed: boolean, filesMissing: number) {
  if (installed) return "已安装";
  if (filesMissing > 0) return `不完整（缺 ${filesMissing} 个文件）`;
  return "未安装";
}
