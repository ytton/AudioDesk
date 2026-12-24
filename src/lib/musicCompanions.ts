import { packageById } from "./catalog";
import { isActiveModelDownload, enqueueModelDownload, modelDownloadKey } from "./modelDownloads";
import { modelsForOperation } from "./modelDefaults";
import { LYRIC_VOCAL_SEP_PACKAGE_ID, resolveVocalSeparationModel } from "./musicAnalysis";
import { RECOMMENDED_TIMELINE_ASR_PACKAGE_ID, selectLyricSyncModel } from "./musicLyricsSync";
import { native } from "./native";
import { queue } from "./queue";
import type { ModelPackage, Settings } from "./types";

/**
 * 每首带人声的歌生成后都会先分离人声、再识别歌词时间线，
 * 所以这两个模型算音乐模型的配套，缺了就自动装，不用用户自己去模型目录里找。
 */
async function missingMusicCompanions(settings: Settings): Promise<ModelPackage[]> {
  const missing: ModelPackage[] = [];
  const separator = await resolveVocalSeparationModel(settings, LYRIC_VOCAL_SEP_PACKAGE_ID);
  if (separator && !separator.installed) missing.push(separator.pkg);
  const lyrics = await selectLyricSyncModel(settings, false);
  if (lyrics?.kind !== "moss" && lyrics?.kind !== "timeline_asr") {
    const recommended = packageById(RECOMMENDED_TIMELINE_ASR_PACKAGE_ID);
    if (recommended) missing.push(recommended.pkg);
  }
  return missing;
}

/** 后台补装缺少的配套模型，返回正在下载的包。用户取消或暂停过的不再自动加回来。 */
export async function ensureMusicCompanions(settings: Settings): Promise<ModelPackage[]> {
  if (!settings.paths.modelsRoot.trim()) return [];
  const missing = await missingMusicCompanions(settings);
  if (!missing.length) return [];
  const status = await native.serviceStatus();
  const started: ModelPackage[] = [];
  for (const pkg of missing) {
    const key = modelDownloadKey(settings.paths.modelsRoot, pkg);
    const declined = queue.list().some((task) =>
      task.kind === "download" && task.snapshot.downloadKey === key &&
      ["pausing", "paused", "cancelling", "cancelled"].includes(task.status));
    if (declined) continue;
    enqueueModelDownload(pkg, settings, status);
    started.push(pkg);
  }
  return started;
}

/** 下载的是音乐生成模型时，顺带装好配套模型。 */
export async function ensureCompanionsForModel(pkg: ModelPackage, settings: Settings): Promise<ModelPackage[]> {
  const isMusic = modelsForOperation("music").some((family) => family.packages.some((item) => item.id === pkg.id));
  return isMusic ? ensureMusicCompanions(settings) : [];
}

export function companionNotice(packages: ModelPackage[]): string {
  return `正在后台安装歌词识别用的模型：${packages.map((pkg) => pkg.display_name || pkg.id).join("、")}。`;
}

/** 歌先生成完、配套模型还没下完时等一会儿；超时就先交付音乐，之后可在播放器里重新识别。 */
export async function waitForMusicCompanions(
  settings: Settings,
  signal: { cancelled: () => boolean },
  onStage: (message: string) => void,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!signal.cancelled() && Date.now() < deadline) {
    const missing = new Set((await missingMusicCompanions(settings)).map((pkg) => pkg.id));
    if (!missing.size) return;
    const active = queue.list().find((task) => isActiveModelDownload(task) && missing.has(String(task.snapshot.packageId)));
    if (!active) return;
    const percent = active.downloadPercent != null ? ` ${Math.round(active.downloadPercent)}%` : "";
    onStage(`音乐已生成，正在等歌词识别模型下载完成${percent}…`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
