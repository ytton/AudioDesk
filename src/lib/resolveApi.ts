import { AppError, isCancelled, native } from "./native";
import { audioTask } from "./modelOptions";
import { engineAudioDir, engineRun, ensureLoaded, winToPosix, withEngineSession } from "./engineApi";
import { requirePackage } from "./jobs";
import { buildGenericRunBody, parseGenericRun, trackFile } from "./runProtocol";
import { ensureMonoWav, withSampleRateRetry } from "./audioPrep";
import { createPending, persistOutputs, taskFromSave, type OutputFile } from "./results";
import { downmix, loadMonoSamples, parseWav } from "./mediaAudio";
import {
  analyseAcousticWindows,
  analyzeMusic,
  buildLoopMarkers,
  buildLoopSrt,
  buildSectionSrt,
  describeSections,
  estimateTempo,
} from "./musicMap";
import {
  buildMusicWindows,
  buildStructureMessages,
  formatWindows,
  parseStructure,
  structureToMap,
} from "./musicSemantics";
import { chatComplete, resolveEffectiveAi } from "./llm";
import { queue } from "./queue";
import { bytesToBase64, encodePcm16Wav } from "./record";
import type { AppTask, Settings } from "./types";

export interface ResolveClipInfo {
  name: string;
  path: string;
  start: number;
  clipEnd: number;
  leftOffset: number;
}

export interface ResolveTrackInfo {
  index: number;
  name: string;
  clips: ResolveClipInfo[];
}

export interface ResolveTimelineInfo {
  ok: boolean;
  error?: string;
  name?: string;
  projectName?: string;
  fps?: number;
  startFrame?: number;
  endFrame?: number;
  audioTracks?: ResolveTrackInfo[];
}

function throwOp(code: string, message: string, operation: string): never {
  throw new AppError({ category: "operational", code, message, operation });
}

export async function resolveTimelineInfo(): Promise<ResolveTimelineInfo> {
  return native.resolveCall<ResolveTimelineInfo>("GetTimelineInfo", {});
}

/** 把源文件相对的字幕分段映射为时间线相对 SRT，只保留落在本片段内的分段 */
export function buildTimelineSrt(
  segments: { start_sample: number; end_sample: number; text?: string }[],
  sampleRate: number,
  clip: { fps: number; start: number; clipEnd: number; leftOffset: number },
): { srt: string; count: number } {
  const fmtMs = (ms: number) => {
    const clamped = Math.max(0, ms);
    const h = Math.floor(clamped / 3600000);
    const m = Math.floor((clamped % 3600000) / 60000);
    const s = Math.floor((clamped % 60000) / 1000);
    const r = clamped % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(r).padStart(3, "0")}`;
  };
  // 源内窗口：片段在源文件中的起止秒；时间线偏移：片段左缘在时间线上的秒
  const srcStart = (clip.leftOffset / clip.fps) * 1000;
  const srcEnd = srcStart + ((clip.clipEnd - clip.start) / clip.fps) * 1000;
  const timelineOffset = (clip.start / clip.fps) * 1000 - srcStart;
  const entries: string[] = [];
  let count = 0;
  for (const seg of segments) {
    const segStart = (seg.start_sample / sampleRate) * 1000;
    const segEnd = (seg.end_sample / sampleRate) * 1000;
    if (segEnd <= srcStart || segStart >= srcEnd) continue;
    count += 1;
    entries.push(
      `${count}\n${fmtMs(Math.max(segStart, srcStart) + timelineOffset)} --> ${fmtMs(Math.min(segEnd, srcEnd) + timelineOffset)}\n${(seg.text ?? "").trim()}\n`,
    );
  }
  return { srt: entries.join("\n"), count };
}

/** 达芬奇片段预处理：转录统一 16kHz，分离保留原采样率 */
async function ensureBridgeWav(file: string, pending: string, targetRate: number | null): Promise<string> {
  try {
    return await ensureMonoWav(file, pending, targetRate);
  } catch (err) {
    if (err instanceof AppError && err.payload.code === "input" && /过大|无法读取/.test(err.message)) {
      throwOp("input", "源文件过大或无法读取，请先在达芬奇中将该片段导出为 WAV 后重试", "ensureBridgeWav");
    }
    throw err;
  }
}

export interface ResolveTaskSnapshot {
  kind: "subtitle" | "separate" | "musicmap";
  file: string;
  clipName: string;
  fps: number;
  start: number;
  clipEnd: number;
  leftOffset: number;
  /** 原片段所在的音频轨序号（1 起），分离时用来把结果放回同一轨 */
  trackIndex?: number;
  /** 时间线起点帧：字幕时间按它折算，追加时也从它开始 */
  timelineStart?: number;
  asrPackageId?: string;
  sepPackageId?: string;
}

/** 生成字幕：转写片段源文件 → 按时间线偏移生成 SRT → 导入达芬奇字幕轨 */
export function runResolveSubtitle(...args: Parameters<typeof runResolveSubtitleJob>) {
  return withEngineSession(() => runResolveSubtitleJob(...args));
}

async function runResolveSubtitleJob(
  task: AppTask,
  signal: { cancelled: () => boolean },
  settings: Settings,
): Promise<Partial<AppTask>> {
  const snap = task.snapshot as unknown as ResolveTaskSnapshot;
  const pending = await createPending(task.id);
  await native.ensureDir(pending);
  // 转录模型普遍要求 16kHz 单声道，源 WAV 也统一解码重采样
  const wav = await ensureBridgeWav(snap.file, pending, 16000);
  if (signal.cancelled()) return { status: "cancelled" };

  const { family, pkg } = await requirePackage(String(snap.asrPackageId || ""), settings.paths.modelsRoot);
  const taskName = audioTask(family, "asr");
  await ensureLoaded(family, pkg, settings.paths.modelsRoot, taskName);
  if (signal.cancelled()) return { status: "cancelled" };

  const json = await native.transcribe(pkg.id, wav, undefined, true);
  const parsed = json as {
    text?: string;
    segments?: { start_sample: number; end_sample: number; text?: string }[];
    sample_rate?: number;
  };
  if (!parsed.segments?.length || !parsed.sample_rate) {
    throwOp("protocol", "转写结果缺少分段信息，无法生成时间线字幕", "runResolveSubtitle");
  }
  const { srt, count } = buildTimelineSrt(parsed.segments, parsed.sample_rate, snap);
  if (!count) {
    throwOp("input", "该片段时间范围内没有识别到语音", "runResolveSubtitle");
  }

  const files: OutputFile[] = [
    { name: "timeline.srt", text: srt },
    { name: "transcript.txt", text: String(parsed.text ?? "") },
    { name: "transcript.json", text: JSON.stringify(json, null, 2) },
  ];
  const saved = await persistOutputs({
    resultsDir: settings.paths.resultsDir,
    taskId: task.id,
    files,
    manifest: {
      id: task.id,
      kind: task.kind,
      params: snap,
      model: pkg.id,
      source: snap.file,
    },
  });

  let note = `已生成 ${count} 条字幕`;
  try {
    const r = await native.resolveCall<{ ok?: boolean; error?: string; placedAt?: number | null; timelineStart?: number | null }>("ImportSrt", {
      path: `${saved.directory}\\timeline.srt`,
    });
    if (r.ok === false) {
      note += `；导入达芬奇失败：${r.error || "未知错误"}（SRT 已保存，可手动导入）`;
    } else if (r.placedAt != null && r.timelineStart != null && r.placedAt > r.timelineStart) {
      note += `；字幕条落在时间线第 ${r.placedAt} 帧（未在起点），请在达芬奇中确认位置`;
    } else {
      note += "并导入时间线";
    }
  } catch (err) {
    note += `；导入达芬奇失败：${err instanceof Error ? err.message : String(err)}（SRT 已保存，可手动导入）`;
  }
  return taskFromSave(saved, { textResult: note });
}

/** 把一条分离音轨存成指定文件，并取回内容供分析。 */
async function storeStem(track: { base64?: string; path?: string }, dest: string): Promise<ArrayBuffer> {
  if (track.path) await native.copyPath(track.path, dest);
  else if (track.base64) await native.writeBytes(dest, track.base64);
  const data = track.base64 ?? (await native.readMediaBase64(dest));
  if (!data) throwOp("protocol", "分离出的音轨无法读取", "runResolveMusicMap");
  return base64ToArrayBuffer(data);
}

/** 从分离结果里挑出人声与伴奏：人声回填原轨，其余（伴奏/音乐）另起一轨 */
export function pickStems<T extends { name: string }>(tracks: T[]): { vocals?: T; music?: T } {
  const isMusic = (name: string) => /instrumental|accompaniment|no_?vocal|karaoke|伴奏|纯音乐|other/i.test(name);
  const isVocals = (name: string) => !isMusic(name) && /vocal|voice|人声|唱/i.test(name);
  const vocals = tracks.find((track) => isVocals(track.name))
    ?? tracks.find((track) => !isMusic(track.name))
    ?? tracks[0];
  const music = tracks.find((track) => track !== vocals);
  return { vocals, music };
}

/**
 * 把引擎给的文件名统一成中文的「人声 / 伴奏」。
 *
 * 引擎返回的是 vocals.wav / instrumental.wav 这类英文名，而达芬奇导入媒体池时
 * 是拿文件名当素材名的，不换的话用户在媒体池、时间线上看到的都是英文。
 */
export function nameStems<T extends { name: string }>(tracks: T[]): T[] {
  const { vocals, music } = pickStems(tracks);
  return tracks.map((track) => {
    if (track === vocals) return { ...track, name: "人声.wav" };
    if (track === music) return { ...track, name: "伴奏.wav" };
    return track;
  });
}

interface SeparateStemsResult {
  ok?: boolean;
  error?: string;
  replaced?: boolean;
  linked?: boolean;
  vocalsTrack?: number;
  musicTrack?: number | null;
  clamped?: boolean;
}

/** 分离人声：bs_roformer 分离片段音频 → 人声原位替换、伴奏落到下方新轨 */
export function runResolveSeparate(...args: Parameters<typeof runResolveSeparateJob>) {
  return withEngineSession(() => runResolveSeparateJob(...args));
}

async function runResolveSeparateJob(
  task: AppTask,
  signal: { cancelled: () => boolean },
  settings: Settings,
): Promise<Partial<AppTask>> {
  const snap = task.snapshot as unknown as ResolveTaskSnapshot;
  const pending = await createPending(task.id);
  await native.ensureDir(pending);
  // 分离保留原采样率（WAV 透传，其他格式解码为单声道）
  const wav = await ensureBridgeWav(snap.file, pending, null);
  if (signal.cancelled()) return { status: "cancelled" };

  const { family, pkg } = await requirePackage(String(snap.sepPackageId || ""), settings.paths.modelsRoot);
  const taskName = audioTask(family, "separate");
  await ensureLoaded(family, pkg, settings.paths.modelsRoot, taskName);
  if (signal.cancelled()) return { status: "cancelled" };

  const workDir = engineAudioDir(pending);
  await native.ensureDir(workDir);
  const json = await withSampleRateRetry(snap.file, workDir, wav, (audio) =>
    engineRun(buildGenericRunBody({ model: pkg.id, audio: winToPosix(audio) }), pending, 900_000),
  );
  const parsed = parseGenericRun(json, "人声.wav");
  if (!parsed.tracks.length) {
    throwOp("protocol", "分离任务没有返回音轨", "runResolveSeparate");
  }
  // 落盘前就改成中文名：媒体池素材名、结果目录文件名都跟着变成「人声 / 伴奏」
  const stems = nameStems(parsed.tracks);
  // 主线始终是人声，结果列表的默认播放也给它
  const primaryStem = stems.find((track) => track.name === "人声.wav") ?? stems[0];
  const files: OutputFile[] = [{ name: "result.json", text: JSON.stringify(parsed.json, null, 2) }];
  for (const track of stems) files.push(trackFile(track));
  const saved = await persistOutputs({
    resultsDir: settings.paths.resultsDir,
    taskId: task.id,
    files,
    primaryAudio: primaryStem?.name,
    manifest: {
      id: task.id,
      kind: task.kind,
      params: snap,
      model: pkg.id,
      source: snap.file,
    },
  });

  const { vocals, music } = pickStems(saved.tracks);
  let note = music ? "已分离出人声与伴奏" : "已分离出人声";
  const vocalsPath = vocals?.path ?? saved.tracks[0]?.path;
  if (vocalsPath) {
    try {
      const r = await native.resolveCall<SeparateStemsResult>("SeparateStems", {
        vocals: vocalsPath,
        music: music?.path ?? "",
        trackIndex: snap.trackIndex ?? 0,
        recordFrame: snap.start,
        sourceIn: snap.leftOffset,
        duration: snap.clipEnd - snap.start,
        fps: snap.fps,
        musicTrackName: "伴奏",
      });
      if (r.ok === false) {
        const reason = r.error || "未知错误";
        note += /未知指令|unknown/i.test(reason)
          ? `；桥接脚本还是旧版，请在达芬奇 Workspace → Scripts → Comp 里重新运行 AudioDesk Bridge，再点「更新脚本」后可重试`
          : `；写回达芬奇失败：${reason}（人声与伴奏已在「${saved.directory}」）`;
      } else {
        note += `；人声已替换 A${r.vocalsTrack ?? snap.trackIndex} 上的原片段`;
        note += r.musicTrack ? `，伴奏放到 A${r.musicTrack}` : "，伴奏已导入媒体池（未能新建轨道）";
        if (r.clamped) note += "；分离音轨短于原片段，尾部留空";
        if (r.linked) note += "；原片段与画面链接，若画面被一并移除可按 Ctrl+Z 撤销";
      }
    } catch (err) {
      note += `；写回达芬奇失败：${err instanceof Error ? err.message : String(err)}（人声与伴奏已在结果目录）`;
    }
  }
  return taskFromSave(saved, { textResult: note });
}


interface WriteMusicMapResult {
  ok?: boolean;
  reason?: string;
  count?: number;
  error?: string;
  createdTrack?: boolean;
  subtitleTrack?: number;
  subtitles?: number;
  markers?: number;
  skippedMarkers?: number;
  removedMarkers?: number;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/**
 * 音乐结构分析（模型驱动）：
 * 1. 本地分离模型拆出人声 / 伴奏，用能量比例判断「有没有人在唱」；
 * 2. 本地转写模型识别歌词与时间戳；
 * 3. 把逐段测量数据交给设置里的大模型，由它判断前奏/主歌/副歌/间奏/桥段/尾奏与 loop；
 * 4. 段落写入字幕轨，loop 写成带时长的紫色标记。
 * 大模型不可用时才退回纯声学特征，且在结果里明确标注。
 */
export function runResolveMusicMap(...args: Parameters<typeof runResolveMusicMapJob>) {
  return withEngineSession(() => runResolveMusicMapJob(...args));
}

async function runResolveMusicMapJob(
  task: AppTask,
  signal: { cancelled: () => boolean },
  settings: Settings,
): Promise<Partial<AppTask>> {
  const snap = task.snapshot as unknown as ResolveTaskSnapshot;
  const effectiveAi = await resolveEffectiveAi(settings);
  const sepPackageId = String(snap.sepPackageId || "");
  const asrPackageId = String(snap.asrPackageId || "");
  if (!sepPackageId || !asrPackageId) {
    throwOp("input", "请先在页面上选择「分离模型」和「字幕模型」", "runResolveMusicMap");
  }

  const pending = await createPending(task.id);
  await native.ensureDir(pending);
  const progress = (text: string) => queue.update(task.id, { textResult: text });

  progress("正在解码音频片段…");
  const decoded = await loadMonoSamples(snap.file, null, signal);
  if (signal.cancelled()) return { status: "cancelled" };
  const clipDuration = Math.max(0, (snap.clipEnd - snap.start) / snap.fps);
  if (clipDuration < 3 || !decoded.samples.length) {
    throwOp("input", "片段太短，至少需要 3 秒音乐才能分析结构", "runResolveMusicMap");
  }
  const sourceIn = Math.max(0, snap.leftOffset / snap.fps);
  const fromSample = Math.floor(sourceIn * decoded.sampleRate);
  const toSample = Math.min(
    decoded.samples.length,
    fromSample + Math.round(clipDuration * decoded.sampleRate),
  );
  const clipSamples = decoded.samples.subarray(fromSample, toSample);
  if (clipSamples.length < decoded.sampleRate * 3) {
    throwOp("input", "片段时间范围内音频不足 3 秒", "runResolveMusicMap");
  }
  const clipWav = `${pending}\\clip.wav`;
  await native.writeBytes(clipWav, bytesToBase64(encodePcm16Wav(clipSamples, decoded.sampleRate)));
  const duration = clipSamples.length / decoded.sampleRate;

  // ── 本地模型 1：人声分离 ──
  progress("本地模型 1/2：分离人声与伴奏…");
  const { family: sepFamily, pkg: sepPkg } = await requirePackage(sepPackageId, settings.paths.modelsRoot);
  await ensureLoaded(sepFamily, sepPkg, settings.paths.modelsRoot, audioTask(sepFamily, "separate"));
  if (signal.cancelled()) return { status: "cancelled" };
  const sepJson = await withSampleRateRetry(clipWav, pending, clipWav, (audio) =>
    engineRun(buildGenericRunBody({ model: sepPkg.id, audio: winToPosix(audio) }), pending, 900_000),
  );
  const parsed = parseGenericRun(sepJson, "人声.wav");
  if (!parsed.tracks.length) {
    throwOp("protocol", "分离模型没有返回音轨，无法判断人声分布", "runResolveMusicMap");
  }
  const stems = nameStems(parsed.tracks);
  const { vocals, music } = pickStems(stems);
  if (!vocals) {
    throwOp("protocol", "分离结果里没有可用的人声轨", "runResolveMusicMap");
  }
  const vocalsPath = `${pending}\\人声.wav`;
  const vocalsWav = parseWav(await storeStem(vocals, vocalsPath));
  const vocalsMono = downmix(vocalsWav.channels);
  let instrumentalMono: Float32Array = new Float32Array(vocalsMono.length);
  let stemRate = vocalsWav.sampleRate;
  if (music) {
    const instrumentalWav = parseWav(await storeStem(music, `${pending}\\伴奏.wav`));
    instrumentalMono = downmix(instrumentalWav.channels);
    stemRate = instrumentalWav.sampleRate;
  }

  // ── 本地模型 2：歌词转写 ──
  progress("本地模型 2/2：识别歌词与时间戳…");
  const vocals16 = await ensureMonoWav(vocalsPath, pending, 16000);
  const { family: asrFamily, pkg: asrPkg } = await requirePackage(asrPackageId, settings.paths.modelsRoot);
  await ensureLoaded(asrFamily, asrPkg, settings.paths.modelsRoot, audioTask(asrFamily, "asr"));
  if (signal.cancelled()) return { status: "cancelled" };
  let asrSegments: { start_sample: number; end_sample: number; text?: string }[] = [];
  let asrWarning = "";
  try {
    const chunkSource = await loadMonoSamples(vocals16, 16000);
    const rate = chunkSource.sampleRate;
    // 转写模型对整段长音频会撞 max_tokens，按 45s 切；失败再二分
    const transcribeRange = async (startSec: number, endSec: number, depth = 0): Promise<{ start: number; end: number; text: string }[]> => {
      const slice = chunkSource.samples.subarray(
        Math.floor(startSec * rate),
        Math.min(chunkSource.samples.length, Math.floor(endSec * rate)),
      );
      if (slice.length < rate * 0.5) return [];
      const chunkPath = `${pending}\\asr-${Math.round(startSec * 1000)}.wav`;
      await native.writeBytes(chunkPath, bytesToBase64(encodePcm16Wav(slice, rate)));
      try {
        const part = (await native.transcribe(asrPkg.id, chunkPath, undefined, true)) as {
          segments?: { start_sample: number; end_sample: number; text?: string }[];
          sample_rate?: number;
        };
        const partRate = part.sample_rate || rate;
        return (part.segments ?? []).map((segment) => ({
          start: startSec + segment.start_sample / partRate,
          end: startSec + segment.end_sample / partRate,
          text: (segment.text ?? "").trim(),
        }));
      } catch (err) {
        if (isCancelled(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        const retryable = /max_tokens/i.test(message) || /EOS/i.test(message);
        if (!retryable || depth >= 2 || endSec - startSec <= 10) throw err;
        const middle = (startSec + endSec) / 2;
        return [
          ...(await transcribeRange(startSec, middle, depth + 1)),
          ...(await transcribeRange(middle, endSec, depth + 1)),
        ];
      }
    };
    for (let start = 0; start < duration; start += 45) {
      if (signal.cancelled()) return { status: "cancelled" };
      const end = Math.min(duration, start + 45);
      try {
        const part = await transcribeRange(start, end);
        for (const segment of part) {
          if (!segment.text) continue;
          asrSegments.push({
            start_sample: Math.round(segment.start * rate),
            end_sample: Math.round(segment.end * rate),
            text: segment.text,
          });
        }
      } catch (err) {
        if (isCancelled(err)) throw err;
        asrWarning = `部分歌词识别失败（${err instanceof Error ? err.message : String(err)}）`;
      }
    }
  } catch (err) {
    if (isCancelled(err)) throw err;
    asrWarning = `歌词识别失败（${err instanceof Error ? err.message : String(err)}），仅按人声占比判断`;
  }

  progress("正在汇总本地模型的测量数据…");
  const tempo = estimateTempo(instrumentalMono, stemRate);
  const acoustic = analyseAcousticWindows(instrumentalMono, stemRate, 4);
  const windows = buildMusicWindows({
    duration,
    vocals: vocalsMono,
    instrumental: instrumentalMono,
    sampleRate: stemRate,
    asrSegments,
    asrSampleRate: 16000,
    acoustic,
  });

  // ── 大模型：结构判断 ──
  progress(`大模型 ${settings.ai.model}：正在判断段落与 loop…`);
  let map: ReturnType<typeof structureToMap>;
  let fallbackNote = "";
  try {
    const messages = buildStructureMessages({
      duration,
      bpm: tempo.bpm,
      barSeconds: tempo.barSeconds,
      windows,
    });
    let text = await chatComplete(effectiveAi, messages, signal);
    let structure;
    try {
      structure = parseStructure(text, { duration, barSeconds: tempo.barSeconds, windows });
    } catch {
      progress("大模型输出不是有效 JSON，重试一次…");
      text = await chatComplete(
        effectiveAi,
        [
          ...messages,
          { role: "assistant", content: text.slice(0, 2000) },
          { role: "user", content: "上面的输出不是有效 JSON。请只重新输出 JSON 对象本身，不要解释、不要 Markdown 代码块。" },
        ],
        signal,
      );
      structure = parseStructure(text, { duration, barSeconds: tempo.barSeconds, windows });
    }
    map = structureToMap({
      duration,
      bpm: tempo.bpm,
      barSeconds: tempo.barSeconds,
      sections: structure.sections,
      loops: structure.loops,
    });
  } catch (err) {
    if (isCancelled(err)) throw err;
    progress("大模型分析失败，改用本地声学特征兜底…");
    map = analyzeMusic(clipSamples, decoded.sampleRate);
    fallbackNote = `大模型分析失败（${err instanceof Error ? err.message : String(err)}），已用本地声学特征兜底；`;
  }

  const mapping = {
    clipStartFrame: snap.start,
    clipEndFrame: snap.clipEnd,
    sourceIn: 0,
    fps: snap.fps,
    timelineStartFrame: snap.timelineStart ?? 0,
  };
  const { srt, captions } = buildSectionSrt(map, mapping);
  if (!captions.length) {
    throwOp("input", "没有识别出有效段落", "runResolveMusicMap");
  }
  const markers = buildLoopMarkers(map, mapping);
  const loopSrt = buildLoopSrt(map, mapping);

  const files: OutputFile[] = [
    { name: "音乐结构.srt", text: srt },
    { name: "音乐循环.srt", text: loopSrt.srt },
    {
      name: "音乐分析.json",
      text: JSON.stringify(
        {
          map,
          clip: mapping,
          models: { separate: sepPkg.id, asr: asrPkg.id, llm: settings.ai.model },
          windows,
          notes: [fallbackNote, asrWarning].filter(Boolean),
          generatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    },
    {
      name: "测量数据.txt",
      text: [
        `时长 ${duration.toFixed(1)}s  BPM ${map.bpm ? Math.round(map.bpm) : "未知"}`,
        `分离模型 ${sepPkg.id} / 转写模型 ${asrPkg.id} / 大模型 ${settings.ai.model}`,
        "",
        formatWindows(windows),
      ].join("\n"),
    },
  ];
  const saved = await persistOutputs({
    resultsDir: settings.paths.resultsDir,
    taskId: task.id,
    files,
    manifest: {
      id: task.id,
      kind: task.kind,
      params: snap,
      source: snap.file,
      sections: map.sections.length,
      loops: map.loops.length,
      models: { separate: sepPkg.id, asr: asrPkg.id, llm: settings.ai.model },
    },
  });

  const offsetSeconds = snap.start / snap.fps;
  let note = `${fallbackNote}${asrWarning ? `${asrWarning}；` : ""}识别出 ${map.sections.length} 个段落、${map.loops.length} 组 loop`;
  if (map.bpm) note += `（${Math.round(map.bpm)} BPM）`;
  try {
    const result = await native.resolveCall<WriteMusicMapResult>("WriteMusicMap", {
      srt: `${saved.directory}\\音乐结构.srt`,
      timelineStart: snap.timelineStart ?? 0,
      trackName: "音乐结构",
      markers: markers.map((marker) => ({ ...marker, color: "Purple" })),
    });
    if (result.ok === false) {
      if (result.reason === "occupied") {
        note += `；时间线上已有 ${result.count ?? 0} 条字幕，Resolve 只能往同一条字幕轨追加，已跳过写入`;
      } else if (/未知指令|unknown/i.test(result.error ?? "")) {
        note += "；桥接脚本还是旧版，请在达芬奇 Workspace → Scripts → Comp 里重新运行 AudioDesk Bridge 后再试";
      } else {
        note += `；写入达芬奇失败：${result.error || "未知错误"}`;
      }
      note += `（结构已保存到「${saved.directory}」，可手动导入）`;
    } else {
      note += `；已写入字幕轨「音乐结构」${result.subtitles ?? captions.length} 条`;
      if (markers.length) note += `，并打了 ${result.markers ?? 0} 个紫色 loop 标记`;
      if (result.skippedMarkers) note += `（${result.skippedMarkers} 个超出片段范围已跳过）`;
      if (result.removedMarkers) note += `；已清理上次的 ${result.removedMarkers} 个标记`;
    }
  } catch (err) {
    note += `；写入达芬奇失败：${err instanceof Error ? err.message : String(err)}（结构已保存到结果目录）`;
  }

  const detail = describeSections(map, offsetSeconds);
  if (map.loops.length) {
    detail.push(`Loop：${map.loops.map((loop) => `${loop.name} ×${loop.occurrences.length}`).join("、")}`);
  }
  return taskFromSave(saved, { textResult: note, detail });
}
