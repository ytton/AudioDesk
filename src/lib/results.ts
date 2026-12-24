import { convertFileSrc } from "@tauri-apps/api/core";
import { engineAudioDir } from "./engineApi";
import { AppError, native } from "./native";
import { releasePending } from "./pendingCleanup";
import type { AppTask } from "./types";

export interface OutputFile {
  name: string;
  base64?: string;
  text?: string;
  srcPath?: string;
}

export interface SavedOutputs {
  directory: string;
  pendingDir: string;
  manifestPath: string;
  audioPath?: string;
  tracks: { name: string; path: string; url: string }[];
}

export function pendingPath(resultsDir: string, taskId: string) {
  return `${resultsDir}\\.pending\\${taskId}`;
}

export async function createPending(taskId: string): Promise<string> {
  const info = await native.getAppInfo();
  const dir = pendingPath(info.paths.cacheDir, taskId);
  await native.ensureDir(dir);
  return dir;
}

export async function writePendingFiles(dir: string, files: OutputFile[]): Promise<string> {
  await native.ensureDir(dir);
  for (const file of files) {
    const dest = `${dir}\\${file.name}`;
    if (file.base64) await native.writeBytes(dest, file.base64);
    else if (file.text != null) await native.writeText(dest, file.text);
    else if (file.srcPath && file.srcPath.replace(/\\/g, "/").toLowerCase() !== dest.replace(/\\/g, "/").toLowerCase()) {
      await native.copyPath(file.srcPath, dest);
    }
  }
  return dir;
}

export async function commitOutputs(
  resultsDir: string,
  taskId: string,
  pendingDir: string,
  manifest: unknown,
  primaryAudio?: string | null,
): Promise<SavedOutputs> {
  try {
    const saved = await native.commitPending(pendingDir, taskId, manifest, primaryAudio ?? null, resultsDir);
    const tracks: SavedOutputs["tracks"] = [];
    if (saved.audioPath) {
      tracks.push({
        name: saved.audioPath.split(/[\\/]/).pop() || "audio.wav",
        path: saved.audioPath,
        url: convertFileSrc(saved.audioPath),
      });
    }
    for (const extra of saved.files ?? []) {
      if (tracks.some((t) => t.path === extra)) continue;
      if (!/\.(wav|mp3|flac)$/i.test(extra)) continue;
      tracks.push({
        name: extra.split(/[\\/]/).pop() || extra,
        path: extra,
        url: convertFileSrc(extra),
      });
    }
    return {
      directory: saved.directory,
      pendingDir,
      manifestPath: saved.manifestPath,
      audioPath: saved.audioPath,
      tracks,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new AppError({
      category: "operational",
      code: "save_result",
      message: `结果已保留在待提交目录，保存到结果目录失败：${message}`,
      operation: "commitOutputs",
      details: pendingDir,
    });
  }
}

export async function persistOutputs(opts: {
  resultsDir: string;
  taskId: string;
  files: OutputFile[];
  manifest: Record<string, unknown>;
  primaryAudio?: string | null;
  pendingDir?: string;
}): Promise<SavedOutputs> {
  const pendingDir = opts.pendingDir ?? await createPending(opts.taskId);
  try {
    await writePendingFiles(pendingDir, opts.files);
    // 音频已经复制成正式文件名，引擎写的那份和转码中间文件可以清掉
    const workDir = engineAudioDir(pendingDir);
    if (opts.files.some((file) => file.srcPath?.startsWith(`${workDir}\\`))) {
      await native.removePath(workDir).catch(() => undefined);
    }
    await native.writeText(`${pendingDir}\\recovery.json`, JSON.stringify({ manifest: opts.manifest, primaryAudio: opts.primaryAudio ?? null }));
    return await commitOutputs(opts.resultsDir, opts.taskId, pendingDir, opts.manifest, opts.primaryAudio);
  } catch (err) {
    if (err instanceof AppError && (err.payload.code === "save_result" || err.payload.category === "fault")) throw err;
    throw new AppError({
      category: "operational",
      code: "pending_write",
      message: `暂存写入未完成，请保留暂存目录并重试生成：${err instanceof Error ? err.message : String(err)}`,
      operation: "persistOutputs",
      details: pendingDir,
    });
  }
}

export function taskFromSave(saved: SavedOutputs, extra: Partial<AppTask> = {}): Partial<AppTask> {
  return {
    resultDir: saved.directory,
    resultPath: saved.audioPath,
    manifestPath: saved.manifestPath,
    audioUrl: saved.tracks[0]?.url,
    pendingDir: saved.pendingDir,
    tracks: saved.tracks,
    ...extra,
  };
}

export async function retryCommit(task: AppTask, resultsDir: string): Promise<Partial<AppTask>> {
  if (!task.pendingDir) {
    throw new AppError({
      category: "operational",
      code: "save_result",
      message: "没有可恢复的待保存结果",
      operation: "retryCommit",
    });
  }
  const recovery = JSON.parse(await native.readText(`${task.pendingDir}\\recovery.json`)) as {
    manifest: Record<string, unknown>; primaryAudio?: string;
  };
  if (!recovery.manifest) throw new AppError({ category: "operational", code: "save_result", message: "恢复清单不完整，请保留暂存目录并重试任务", operation: "retryCommit" });
  const saved = await commitOutputs(resultsDir, task.id, task.pendingDir, recovery.manifest, recovery.primaryAudio);
  const partial = recovery.manifest.partial === true;
  const cancelled = recovery.manifest.cancelled === true;
  const status = cancelled ? "cancelled" : partial ? "failed" : "completed";
  return releasePending({ ...taskFromSave(saved, { saveError: undefined, error: !cancelled && partial ? "部分片段仍需重试" : undefined }), status });
}
