import { useSyncExternalStore } from "react";
import { withBuiltinVoices } from "./builtinVoices";
import { families } from "./catalog";
import { applyLocalModelPackages, listLocalModels } from "./localModels";
import { isStandaloneYue2Gguf } from "./musicCover";
import { native } from "./native";
import type { ModelFamily, ModelPackage, ParamSpec } from "./types";

/**
 * 让模型目录跟着已安装的引擎走。
 *
 * catalog.json 是打包时的快照，引擎更新后支持的新模型不在里面。引擎目录自带 `model_specs/*.json`，
 * 这里把快照里没有的家族和版本补进来；快照里已有的保持不动，它们的参数经过取舍，页面逻辑也依赖它们。
 */

type Download = NonNullable<ModelPackage["download"]>;

interface EngineSpec {
  family?: string;
  display_name?: string;
  description?: string;
  category?: string;
  status?: string;
  tasks?: string[];
  modes?: string[];
  languages?: string[];
  capabilities?: ModelFamily["capabilities"];
  options?: Partial<Record<"request" | "session" | "load", ParamSpec[]>>;
  packages?: ModelPackage[];
  package_defaults?: { download?: Download };
  ui?: { recommended_package?: string; builtin_voices?: string[]; default_voice?: string };
}

/** 下载路径由引擎配置拼出来，不允许跳出模型目录 */
const isSafePath = (path: unknown) =>
  typeof path === "string" && path !== "" && !/^([\\/]|[a-z]:)/i.test(path) && !path.split(/[\\/]/).includes("..");

/** 只收能直接下载、本机引擎能加载的 GGUF；safetensors 要另外转换，rknn 是开发板用的。 */
function specPackages(spec: EngineSpec): ModelPackage[] {
  if (!Array.isArray(spec.packages)) return [];
  return spec.packages
    .map((pkg) => ({ ...pkg, download: { ...spec.package_defaults?.download, ...pkg.download } }))
    .filter((pkg) =>
      Boolean(pkg.id) && pkg.format === "gguf" && pkg.download.kind === "huggingface_snapshot" && Boolean(pkg.download.repo) &&
      isSafePath(pkg.target_directory) && Array.isArray(pkg.files) && pkg.files.length > 0 && pkg.files.every(isSafePath));
}

/**
 * 音乐、音效创作页只会给模型文字和歌词。要参考图、参考视频或旋律文件的（数字人口型、歌声合成等）
 * 引擎也标成 music / sfx，放进创作页只会报错。
 */
function needsExtraInput(spec: EngineSpec): boolean {
  const creative = (spec.tasks ?? []).filter((task) => task === "music" || task === "sfx");
  if (!creative.length) return false;
  if (creative.some((task) => { const caps = spec.capabilities?.[task]; return !Array.isArray(caps) || !caps.length; })) return true;
  return (spec.options?.request ?? []).some((param) =>
    param.required || ((param.type === "path" || /_file$/.test(param.name)) && !/^optional\b/i.test(param.description ?? "")));
}

export function familyFromSpec(spec: EngineSpec): ModelFamily | null {
  const packages = specPackages(spec);
  if (!spec.family || !Array.isArray(spec.tasks) || !packages.length) return null;
  const extraInput = needsExtraInput(spec);
  return withBuiltinVoices({
    family: spec.family,
    display_name: spec.display_name || spec.family,
    description: `${spec.description ?? ""}${extraInput ? "（需要额外的参考素材，音乐 / 音效创作页暂不支持）" : ""}`,
    category: spec.category || "community",
    status: spec.status || "experimental",
    tasks: spec.tasks,
    modes: spec.modes ?? [],
    languages: spec.languages ?? [],
    capabilities: spec.capabilities ?? {},
    options: { request: spec.options?.request ?? [], session: spec.options?.session ?? [], load: spec.options?.load ?? [] },
    packages,
    builtin_voices: spec.ui?.builtin_voices ?? [],
    default_voice: spec.ui?.default_voice ?? "",
    recommended_package: spec.ui?.recommended_package ?? "",
    needs_extra_input: extraInput,
  });
}

/** 多文件 YuE2（带 sidecars/）要按固定文件名加载；单文件自包含 GGUF（如 RS-FTW 4.6B / v2）直接按路径加载，可随引擎同步。 */
const FIXED_PACKAGES = new Set(["yue2"]);

const addedFamilies = new Set<string>();
const addedPackages = new Set<string>();

/** 用一份引擎配置更新目录（原地改）。换引擎时先撤掉上一个引擎补进来的内容。返回新增的数量。 */
export function applyEngineSpecs(specs: readonly EngineSpec[], target: ModelFamily[] = families) {
  for (let i = target.length - 1; i >= 0; i -= 1) {
    if (addedFamilies.has(target[i].family)) target.splice(i, 1);
    else target[i].packages = target[i].packages.filter((pkg) => !addedPackages.has(pkg.id));
  }
  addedFamilies.clear();
  addedPackages.clear();
  const known = new Set(target.flatMap((family) => family.packages.map((pkg) => pkg.id)));
  for (const spec of specs) {
    const family = familyFromSpec(spec);
    if (!family) continue;
    const existing = target.find((item) => item.family === family.family);
    const packages = family.packages.filter((pkg) =>
      !known.has(pkg.id) && !(existing && FIXED_PACKAGES.has(existing.family) && !(existing.family === "yue2" && isStandaloneYue2Gguf(pkg))));
    if (!packages.length) continue;
    for (const pkg of packages) {
      known.add(pkg.id);
      addedPackages.add(pkg.id);
    }
    if (existing) {
      // 快照里已经有推荐版本，补进来的不能再抢默认
      existing.packages = [...existing.packages, ...packages.map((pkg) => ({ ...pkg, default: false }))];
    } else {
      addedFamilies.add(family.family);
      target.push({ ...family, packages });
    }
  }
  return { families: addedFamilies.size, packages: addedPackages.size };
}

let version = 0;
let request = 0;
const listeners = new Set<() => void>();

/** 读取当前引擎自带的配置并更新目录；读不到就只用快照。 */
export async function syncEngineCatalog(): Promise<void> {
  const current = ++request;
  const specs = await native.readEngineModelSpecs().catch(() => []);
  if (current !== request) return;
  const before = [...addedPackages].join();
  applyEngineSpecs((Array.isArray(specs) ? specs : []) as EngineSpec[]);
  if ([...addedPackages].join() === before) return;
  // 本地导入的模型可能挂在刚补进来的家族上
  applyLocalModelPackages(listLocalModels());
  version += 1;
  for (const listener of listeners) listener();
}

/** 目录变化时让使用者重新渲染。 */
export function useCatalogVersion(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => version,
  );
}
