import { families, recommendedPackage, supportsAudioTool, supportsMusic, supportsSfx, supportsSpeech } from "./catalog";
import { isComponentPackage, sfxPackages, speechPackages } from "./modelOptions";
import type { ModelFamily, ModelOperation, ModelPackage } from "./types";

export const MODEL_OPERATIONS: { id: ModelOperation; label: string }[] = [
  { id: "asr", label: "转录" },
  { id: "tts", label: "文字配音" },
  { id: "clone", label: "声音克隆" },
  { id: "design", label: "声音设计" },
  { id: "sfx", label: "音效创作" },
  { id: "vc", label: "声音转换" },
  { id: "separate", label: "分离" },
  { id: "enhance", label: "增强降噪" },
  { id: "align", label: "对齐与分析" },
  { id: "music", label: "音乐创作" },
];

const SFX_FAMILY_PRIORITY: Record<string, number> = {
  stable_audio: 0,
  controlfoley: 1,
  midashenglm_gen: 2,
  minimax_h3: 3,
};

export function modelsForOperation(operation: ModelOperation): ModelFamily[] {
  if (operation === "tts" || operation === "clone" || operation === "design") {
    return families.filter(family => supportsSpeech(family, operation))
      .map(family => ({ ...family, packages: speechPackages(family, operation) })).filter(family => family.packages.length > 0);
  }
  if (operation === "sfx") {
    return families
      .filter(supportsSfx)
      .map(family => ({
        ...family,
        packages: sfxPackages(family),
        ...(family.family === "stable_audio" ? { recommended_package: "stable_audio_3_small_sfx_q8_0" } : {}),
      }))
      .filter(family => family.packages.length > 0)
      .sort((a, b) => (SFX_FAMILY_PRIORITY[a.family] ?? 99) - (SFX_FAMILY_PRIORITY[b.family] ?? 99));
  }
  return families
    .filter(family => operation === "music" ? supportsMusic(family) : supportsAudioTool(family, operation))
    .map(family => family.packages.some(isComponentPackage)
      ? { ...family, packages: family.packages.filter(pkg => !isComponentPackage(pkg)) }
      : family)
    .filter(family => family.packages.length > 0);
}

export function operationPackage(available: ModelFamily[], packageId: string) {
  for (const family of available) {
    const pkg = family.packages.find(pkg => pkg.id === packageId);
    if (pkg) return { family, pkg };
  }
  return undefined;
}

export interface ModelSelection {
  familyId: string;
  packageId: string;
  modelDefault: string;
}

export function resolvePageModel(available: ModelFamily[], installed: Set<string>, selection: ModelSelection, configuredId: string) {
  const changed = selection.modelDefault !== configuredId;
  const preferred = operationPackage(available, configuredId);
  const selected = changed ? undefined : operationPackage(available, selection.packageId);
  const family = selected?.family ?? (!changed ? available.find(family => family.family === selection.familyId) : undefined)
    ?? preferred?.family ?? available.find(family => family.packages.some(pkg => installed.has(pkg.id))) ?? available[0];
  const recommended = family ? recommendedPackage(family) : undefined;
  const pkg = selected?.pkg ?? (preferred && preferred.family === family ? preferred.pkg : undefined)
    ?? (recommended && installed.has(recommended.id) ? recommended : undefined)
    ?? family?.packages.find(pkg => installed.has(pkg.id)) ?? recommended;
  return { family, pkg, changed };
}

export function orderedModelPackages(available: ModelFamily[], recentPackageId = ""): { family: ModelFamily; pkg: ModelPackage }[] {
  const recent = operationPackage(available, recentPackageId);
  const result = available.flatMap(family => {
    const recommended = recommendedPackage(family);
    return [...(recommended ? [recommended] : []), ...family.packages.filter(pkg => pkg.id !== recommended?.id)].map(pkg => ({ family, pkg }));
  });
  return recent ? [recent, ...result.filter(hit => hit.pkg.id !== recentPackageId)] : result;
}
