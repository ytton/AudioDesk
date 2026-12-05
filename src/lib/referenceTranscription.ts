import { recommendedPackage } from "./catalog";
import { loadDraft } from "./db";
import { packageIsInstalled } from "./engineApi";
import { modelsForOperation, operationPackage, orderedModelPackages } from "./modelDefaults";
import { AppError } from "./native";
import type { Settings } from "./types";

export async function referenceTranscriptionModel(settings: Settings) {
  const available = modelsForOperation("asr");
  const configuredId = settings.modelDefaults?.asr;
  if (configuredId) {
    const hit = operationPackage(available, configuredId);
    if (!hit) throw new AppError({ category: "operational", code: "model", message: "默认转录模型已不可用，请在设置中重新选择。", operation: "referenceTranscription" });
    return { ...hit, installed: await packageIsInstalled(settings.paths.modelsRoot, hit.pkg) };
  }
  const draft = await loadDraft("audio", "asr");
  const recentFamily = available.find(family => family.family === draft?.data.familyId);
  const recentId = String(draft?.data.packageId || (recentFamily ? recommendedPackage(recentFamily)?.id : "") || "");
  for (const hit of orderedModelPackages(available, recentId)) {
    if (await packageIsInstalled(settings.paths.modelsRoot, hit.pkg)) return { ...hit, installed: true };
  }
  return undefined;
}
