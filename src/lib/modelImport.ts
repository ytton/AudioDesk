import { packageLocalDir } from "./catalog";
import { localFileName } from "./packages";
import type { ModelFamily, ModelPackage } from "./types";

/** 用户选中的来源文件（来自扫描目录或多选文件对话框）。 */
export interface SourceFile {
  path: string;
  /** 相对扫描根目录的路径，`\` 分隔；单选文件时就是文件名。 */
  rel: string;
  name: string;
  size: number;
}

/** 一个待复制的文件：从哪来、落到模型目录的哪个位置。 */
export interface PlannedFile {
  from: string;
  to: string;
  /** 目标目录内的相对路径，例如 `config\auk-base.yaml`。 */
  rel: string;
  size: number;
}

export interface ImportCandidate {
  family: ModelFamily;
  pkg: ModelPackage;
  /** 模型目录 */
  dir: string;
  files: PlannedFile[];
  /** 还缺的文件（相对路径）；为空说明文件齐全，可以导入。 */
  missing: string[];
  complete: boolean;
  /** 已匹配到的文件总大小 */
  sizeBytes: number;
}

export function baseNameOf(rel: string): string {
  const parts = rel.split(/[\\/]/);
  return parts[parts.length - 1] ?? rel;
}

function segments(rel: string): number {
  return rel.split(/[\\/]/).filter(Boolean).length;
}

/**
 * 同名文件出现多次时挑一个：
 * 优先路径结尾和目标相对路径完全一致的那份（仓库里的 config/tokenizer.json
 * 不会顶替根目录的 tokenizer.json），否则取层级最浅的。
 */
function pickSource(sources: SourceFile[], rel: string): SourceFile | undefined {
  if (!sources.length) return undefined;
  const want = rel.replace(/\//g, "\\").toLowerCase();
  const exact = sources.find((source) => source.rel.replace(/\//g, "\\").toLowerCase().endsWith(`\\${want}`));
  if (exact) return exact;
  return [...sources].sort((a, b) => segments(a.rel) - segments(b.rel))[0];
}

/**
 * 拿用户选中的文件去和模型目录里的包比对。
 *
 * 判定只看文件名——用户从 HuggingFace 手下的仓库结构和本地缓存目录结构往往不一样，
 * 但 `.gguf` 之类的文件名是唯一的。匹配到的文件会按 `target_directory` +
 * `strip_prefix` 算出的相对路径落位，所以多文件的包（config/、tokenizer/）也能对上。
 */
export function matchModelPackages(
  sources: SourceFile[],
  modelsRoot: string,
  families: ModelFamily[],
): ImportCandidate[] {
  const root = modelsRoot.replace(/[\\/]+$/, "");
  if (!root.trim() || sources.length === 0) return [];

  const byName = new Map<string, SourceFile[]>();
  for (const source of sources) {
    const key = source.name.toLowerCase();
    const list = byName.get(key);
    if (list) list.push(source);
    else byName.set(key, [source]);
  }

  const out: ImportCandidate[] = [];
  for (const family of families) {
    for (const pkg of family.packages) {
      const dir = packageLocalDir(root, pkg);
      const files: PlannedFile[] = [];
      const missing: string[] = [];
      for (const file of pkg.files) {
        const rel = localFileName(pkg, file);
        if (!rel) continue;
        const hit = pickSource(byName.get(baseNameOf(rel).toLowerCase()) ?? [], rel);
        if (!hit) {
          missing.push(rel);
          continue;
        }
        files.push({ from: hit.path, to: `${dir}\\${rel}`, rel, size: hit.size });
      }
      if (files.length === 0) continue;
      out.push({
        family,
        pkg,
        dir,
        files,
        missing,
        complete: missing.length === 0,
        sizeBytes: files.reduce((sum, row) => sum + row.size, 0),
      });
    }
  }

  return out.sort((a, b) => {
    if (a.complete !== b.complete) return a.complete ? -1 : 1;
    if (a.missing.length !== b.missing.length) return a.missing.length - b.missing.length;
    return b.sizeBytes - a.sizeBytes;
  });
}

/** 默认勾选：文件齐全、且还没装过的包。 */
export function defaultSelection(candidates: ImportCandidate[], installed: Set<string>): Set<string> {
  return new Set(
    candidates.filter((item) => item.complete && !installed.has(item.pkg.id)).map((item) => item.pkg.id),
  );
}

/** 选中的包需要复制哪些文件（按目标路径去重，避免多包共享文件被写两遍）。 */
export function planImport(candidates: ImportCandidate[], selected: Set<string>): PlannedFile[] {
  const seen = new Set<string>();
  const out: PlannedFile[] = [];
  for (const item of candidates) {
    if (!item.complete || !selected.has(item.pkg.id)) continue;
    for (const file of item.files) {
      const key = file.to.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(file);
    }
  }
  return out;
}
