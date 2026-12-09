import { AppError } from "./native";
import type { ModelFamily, ModelPackage, SpeechMode } from "./types";
import { recommendedPackage, supportsSpeech } from "./catalog";

export function installedFirst<T>(items: readonly T[], isInstalled: (item: T) => boolean): T[] {
  return [...items].sort((a, b) => Number(isInstalled(b)) - Number(isInstalled(a)));
}

function installationBadge(installed: boolean | undefined) {
  return installed === undefined ? undefined : { label: installed ? "已安装" : "未安装", tone: installed ? "success" as const : "muted" as const };
}

export function modelFamilyItems(available: ModelFamily[], installed?: ReadonlySet<string>) {
  const hasInstalledPackage = (family: ModelFamily) => family.packages.some(pkg => installed?.has(pkg.id));
  return installedFirst(available, hasInstalledPackage).map(family => ({
    value: family.family, label: family.display_name,
    badge: installationBadge(installed ? hasInstalledPackage(family) : undefined),
  }));
}

export function modelPackageItems(packages: ModelPackage[], installed?: ReadonlySet<string>) {
  return installedFirst(packages, pkg => installed?.has(pkg.id) ?? false).map(pkg => ({
    value: pkg.id, label: [pkg.display_name || pkg.id, pkg.precision || pkg.format].filter(Boolean).join(" · "),
    badge: installationBadge(installed ? installed.has(pkg.id) : undefined),
  }));
}

export function preferredInstalledPackage(family: ModelFamily, installed: ReadonlySet<string>) {
  const recommended = recommendedPackage(family);
  return recommended && installed.has(recommended.id) ? recommended : family.packages.find(pkg => installed.has(pkg.id)) ?? recommended;
}

export function acceptsSpeechReference(family: ModelFamily, pkg: ModelPackage): boolean {
  return supportsSpeech(family, "clone") && (family.family !== "qwen3_tts" || /_base_/.test(pkg.id));
}

export function requestOptions(family: ModelFamily, values: Record<string, unknown>) {
  const result: Record<string, unknown> = {};
  for (const spec of family.options.request) {
    const value = values[spec.name];
    if (value == null || value === "") continue;
    const number = spec.type === "int" || spec.type === "float" || spec.type === "number";
    const parsed = number ? Number(value) : spec.type === "bool" ? value === true || value === "true" : value;
    if ((number && (!Number.isFinite(parsed) || (spec.type === "int" && !Number.isInteger(parsed)))) ||
        (number && spec.min != null && Number(parsed) < spec.min) ||
        (number && spec.max != null && Number(parsed) > spec.max) ||
        (spec.values?.length && !spec.values.includes(String(parsed)))) {
      throw new AppError({ category: "operational", code: "input", message: `参数 ${spec.name} 的值无效，请检查范围和可选值。`, operation: "requestOptions" });
    }
    result[spec.name] = parsed;
  }
  return result;
}

export function speechPackages(family: ModelFamily, mode: SpeechMode): ModelPackage[] {
  if (family.family !== "qwen3_tts") return family.packages;
  return family.packages.filter((pkg) => mode === "clone" ? /_base_/.test(pkg.id) : mode === "design" ? /_voicedesign_/.test(pkg.id) : /_customvoice_/.test(pkg.id));
}

export function sfxPackages(family: ModelFamily): ModelPackage[] {
  if (family.family !== "stable_audio") return family.packages;
  const filtered = family.packages.filter((pkg) => !/_small_music_/.test(pkg.id));
  return [...filtered].sort((a, b) => Number(/_small_sfx_/.test(b.id)) - Number(/_small_sfx_/.test(a.id)));
}

export function audioTask(family: ModelFamily, tool: string): string {
  if (tool === "asr") return "asr";
  if (tool === "vc") return family.tasks.find((t) => ["vc", "svc", "voice_conversion"].includes(t)) || "vc";
  if (tool === "align") return family.tasks.find((t) => ["align", "forced_alignment", "vad", "diar", "classify", "turn", "wake_word"].includes(t)) || "align";
  return family.tasks[0] || tool;
}
