import { ensureMonoWav, withSampleRateRetry } from "./audioPrep";
import { resolveBuiltinVoice } from "./builtinVoices";
import { families, familyById, packageById } from "./catalog";
import { ensureEngineReady, ensureLoaded, engineAudioDir, enginePost, engineRun, packageIsInstalled, winToPosix, withEngineSession } from "./engineApi";
import { AppError, isCancelled, native } from "./native";
import { acceptsSpeechReference, audioTask, requestOptions } from "./modelOptions";
import { createPending, persistOutputs, taskFromSave, type OutputFile } from "./results";
import { buildGenericRunBody, parseGenericRun, trackFile } from "./runProtocol";
import { extractAbcScore, SHEETSAGE2_PACKAGE_ID, yue2StylePrompt, YUE2_DEFAULT_GGUF, YUE2_VAE_PACKAGE_ID, yue2UsesSidecars } from "./musicCover";
import {
  estimateLyricsTimeline,
  formatLyricsToLrc,
  isNonChineseLyrics,
  musicTaskTitle,
  syncMusicLyricsWithinSession,
  translateLyricsToChinese,
} from "./musicLyricsSync";
import { ensureMusicCompanions, waitForMusicCompanions } from "./musicCompanions";
import { queue } from "./queue";
import { matchCueToVoiceTake, planSpeechSegments } from "./speechCues";
import { resolveVoiceTake } from "./voiceCard";
import { instrumentalizeYue2Abc, stripYue2Chords, type Yue2VoiceName } from "./yue2Abc";
import type { AppTask, ModelFamily, ModelPackage, Settings, SyncedLyricsData, VoiceEntry } from "./types";

function throwOp(code: string, message: string, operation: string): never {
  throw new AppError({ category: "operational", code, message, operation });
}

export async function requirePackage(packageId: string, modelsRoot: string): Promise<{ family: ModelFamily; pkg: ModelPackage }> {
  const hit = packageById(packageId);
  if (!hit) throwOp("model", `未找到模型包 ${packageId}`, "requirePackage");
  if (!(await packageIsInstalled(modelsRoot, hit.pkg))) {
    throwOp("model", `模型包 ${hit.pkg.display_name || hit.pkg.id} 尚未完整安装`, "requirePackage");
  }
  return hit;
}

function manifestBase(task: AppTask, settings: Settings, extra: Record<string, unknown>) {
  return {
    id: task.id,
    kind: task.kind,
    engineVersion: settings.engine.activeVersionDir,
    params: task.snapshot,
    ...extra,
  };
}

export function extractMusicCoverScore(...args: Parameters<typeof extractMusicCoverScoreJob>) {
  return withEngineSession(() => extractMusicCoverScoreJob(...args));
}

async function extractMusicCoverScoreJob(
  source: string,
  settings: Settings,
  signal: { cancelled: () => boolean } = { cancelled: () => false },
  pendingDir?: string,
): Promise<string> {
  if (!source) throwOp("input", "缺少需要提取乐谱的原曲音频", "extractMusicCoverScore");
  await ensureEngineReady(signal);
  const transcriber = await requirePackage(SHEETSAGE2_PACKAGE_ID, settings.paths.modelsRoot);
  const workingDir = pendingDir ?? await createPending(`cover-score-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    await ensureLoaded(transcriber.family, transcriber.pkg, settings.paths.modelsRoot, "midi");
    const input = await ensureMonoWav(source, workingDir, null);
    const scoreJson = await withSampleRateRetry(source, workingDir, input, audio =>
      enginePost("/v1/tasks/run", buildGenericRunBody({ model: transcriber.pkg.id, audio: winToPosix(audio) }), 900_000),
    );
    const score = extractAbcScore(scoreJson);
    if (!score) throwOp("protocol", "SheetSage2 没有返回可用于翻唱的 ABC 旋律谱", "extractMusicCoverScore");
    return score;
  } finally {
    if (!pendingDir) await native.removePath(workingDir).catch(() => undefined);
  }
}

export function executeMusic(...args: Parameters<typeof executeMusicJob>) {
  return withEngineSession(() => executeMusicJob(...args));
}

export function executeScoreTranscription(...args: Parameters<typeof executeScoreTranscriptionJob>) {
  return withEngineSession(() => executeScoreTranscriptionJob(...args));
}

async function executeScoreTranscriptionJob(
  task: AppTask,
  signal: { cancelled: () => boolean },
  settings: Settings,
): Promise<Partial<AppTask>> {
  if (signal.cancelled()) return { status: "cancelled" };
  const source = String(task.snapshot.file || task.snapshot.sourceAudio || "");
  if (!source) throwOp("input", "缺少需要转谱的输入音频", "executeScoreTranscription");
  const pendingDir = await createPending(task.id);
  queue.update(task.id, { textResult: "正在使用 SheetSage2 提取原曲 ABC 旋律与和弦谱…" });
  const rawScore = await extractMusicCoverScoreJob(source, settings, signal, pendingDir);
  if (signal.cancelled()) return { status: "cancelled" };

  const warnings: string[] = [];
  let finalScore = rawScore;
  const files: OutputFile[] = [];
  const stripChords = Boolean(task.snapshot.stripChords);
  const instrumentalize = Boolean(task.snapshot.instrumentalize);
  const keepVoice = (String(task.snapshot.keepVoice || "both") as "both" | Yue2VoiceName);

  if (instrumentalize) {
    try {
      const converted = instrumentalizeYue2Abc(rawScore, { keepChords: !stripChords });
      files.push({ name: "raw-score.abc", text: rawScore });
      finalScore = converted.abc;
    } catch (err) {
      warnings.push(`转谱后自动 Vocal→Ins 移轨失败，已返回原始 ABC：${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (stripChords) {
    try {
      files.push({ name: "raw-score.abc", text: rawScore });
      finalScore = stripYue2Chords(rawScore, keepVoice);
    } catch (err) {
      warnings.push(`转谱后去和弦失败，已返回原始 ABC：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  files.push({ name: "score.abc", text: finalScore });
  const saved = await persistOutputs({
    resultsDir: settings.paths.resultsDir,
    taskId: task.id,
    files,
    pendingDir,
    manifest: manifestBase(task, settings, {
      model: SHEETSAGE2_PACKAGE_ID,
      family: "sheetsage2",
      sourceAudio: source,
    }),
  });
  return taskFromSave(saved, {
    status: "completed",
    textResult: finalScore,
    warnings: warnings.length ? warnings : undefined,
  });
}

async function executeMusicJob(task: AppTask, signal: { cancelled: () => boolean }, settings: Settings): Promise<Partial<AppTask>> {
  if (signal.cancelled()) return { status: "cancelled" };
  await ensureEngineReady(signal);
  const packageId = String(task.snapshot.packageId || "");
  const { family, pkg } = await requirePackage(packageId, settings.paths.modelsRoot);
  const isYue2 = family.family === "yue2";
  const yue2Cover = isYue2 && task.snapshot.mode === "cover";
  const instrumental = Boolean(task.snapshot.instrumental);
  const snapshotOptions = (task.snapshot.options as Record<string, unknown>) ?? {};
  const prompt = String(task.snapshot.prompt || "");
  const lyrics = String(task.snapshot.lyrics || "");
  const source = String(task.snapshot.sourceAudio || "");
  const cachedScoreSource = String(task.snapshot.coverScoreSource || "");
  const explicitAbc = String(task.snapshot.abc || snapshotOptions.abc || "").trim();
  const requestedCot = String(task.snapshot.cot || snapshotOptions.cot || "").trim();
  const stopAfter = String(task.snapshot.stopAfter || snapshotOptions.stop_after || "audio").trim();
  const keepHarmony = task.snapshot.keepHarmony !== false;
  const keepVoice = (String(task.snapshot.keepVoice || "both") as "both" | Yue2VoiceName);
  const preWarnings: string[] = [];

  let coverScore = cachedScoreSource === source ? String(task.snapshot.coverScore || "").trim() : "";
  let rawPlannedScore = "";
  let pendingDir: string | undefined;
  let effectiveCot: string | undefined = requestedCot || undefined;

  if (yue2Cover) {
    if (!source && !explicitAbc) throwOp("input", "YuE2 翻唱缺少原曲音频", "executeMusic");
    if (yue2UsesSidecars(pkg)) {
      await requirePackage(YUE2_VAE_PACKAGE_ID, settings.paths.modelsRoot);
    }
    if (!coverScore && !explicitAbc) {
      pendingDir = await createPending(task.id);
      coverScore = await extractMusicCoverScoreJob(source, settings, signal, pendingDir);
    }
    if (signal.cancelled()) return { status: "cancelled" };
  }

  let activeScore = explicitAbc || coverScore;
  if (yue2Cover && activeScore) {
    if (instrumental && task.snapshot.instrumentalTransfer !== false) {
      try {
        const converted = instrumentalizeYue2Abc(activeScore, { keepChords: keepHarmony });
        rawPlannedScore = activeScore;
        activeScore = converted.abc;
        effectiveCot = keepHarmony ? "full" : "melody";
      } catch (err) {
        preWarnings.push(`翻奏谱未能自动 Vocal→Ins 移轨，已直接使用原提取谱：${err instanceof Error ? err.message : String(err)}`);
        effectiveCot = effectiveCot || (keepHarmony ? "full" : "melody");
      }
    } else if (!keepHarmony) {
      try {
        const stripped = stripYue2Chords(activeScore, keepVoice);
        rawPlannedScore = activeScore;
        activeScore = stripped;
        effectiveCot = "melody";
      } catch (err) {
        preWarnings.push(`翻唱谱去和弦失败，已退回带和弦条件：${err instanceof Error ? err.message : String(err)}`);
        effectiveCot = effectiveCot || "full";
      }
    } else {
      effectiveCot = effectiveCot || "full";
    }
  }

  // 组装 LoRA 等模型级 session_options（audio.cpp 在 /v1/models/load 加载会话时应用）
  const sessionOptions: Record<string, string> = {};
  if (isYue2) {
    // 多文件 YuE2（含 sidecars/）按目录加载，不指明文件时总是取 Q8；单文件自包含 GGUF 直接按文件路径加载
    if (yue2UsesSidecars(pkg)) {
      const mainGguf = pkg.files.find((file) => /\.gguf$/i.test(file) && !/vae/i.test(file));
      if (mainGguf && mainGguf !== YUE2_DEFAULT_GGUF) sessionOptions["yue2.model_gguf"] = mainGguf;
    }
    const arLora = String(task.snapshot.arLora || "").trim();
    const narLora = String(task.snapshot.narLora || "").trim();
    const arScale = task.snapshot.arLoraScale != null && String(task.snapshot.arLoraScale).trim() !== ""
      ? Number(task.snapshot.arLoraScale)
      : 1;
    const narScale = task.snapshot.narLoraScale != null && String(task.snapshot.narLoraScale).trim() !== ""
      ? Number(task.snapshot.narLoraScale)
      : 1;
    if (arLora) {
      sessionOptions["yue2.ar_lora"] = winToPosix(arLora);
      if (Number.isFinite(arScale)) sessionOptions["yue2.ar_lora_scale"] = String(arScale);
    }
    if (narLora) {
      sessionOptions["yue2.nar_lora"] = winToPosix(narLora);
      if (Number.isFinite(narScale)) sessionOptions["yue2.nar_lora_scale"] = String(narScale);
    }
  } else {
    const genericLora = String(task.snapshot.lora || "").trim();
    const genericScale = task.snapshot.loraScale != null && String(task.snapshot.loraScale).trim() !== ""
      ? Number(task.snapshot.loraScale)
      : 1;
    if (genericLora && family.options.session.some((p) => p.name === "lora")) {
      sessionOptions[`${family.family}.lora`] = winToPosix(genericLora);
      if (Number.isFinite(genericScale)) sessionOptions[`${family.family}.lora_scale`] = String(genericScale);
    }
  }

  // Catalog uses "music" as the app-level operation, while audio.cpp exposes
  // every music/audio generation family through its canonical "gen" task.
  if (Object.keys(sessionOptions).length > 0) {
    await ensureLoaded(family, pkg, settings.paths.modelsRoot, "gen", sessionOptions);
  } else {
    await ensureLoaded(family, pkg, settings.paths.modelsRoot, "gen");
  }
  if (signal.cancelled()) return { status: "cancelled" };

  const resolvedStyle = isYue2
    ? yue2StylePrompt(snapshotOptions.style || prompt, lyrics, instrumental, yue2Cover)
    : snapshotOptions.style;

  // 官方纯音乐两阶段流程：先由 YuE2 规划原始 ABC，再按音符事件把 Vocal 全部移至 Ins，最后用纯器乐 ABC 渲染音频。
  if (
    isYue2 &&
    !yue2Cover &&
    instrumental &&
    task.snapshot.instrumentalTransfer === true &&
    !activeScore &&
    stopAfter === "audio"
  ) {
    const planCot = requestedCot === "melody" ? "melody" : "full";
    queue.update(task.id, { textResult: "阶段 1/2：正在用 YuE2 规划纯音乐原始 ABC 乐谱…" });
    const planBody = buildGenericRunBody({
      model: pkg.id,
      text: lyrics,
      options: requestOptions(family, {
        ...snapshotOptions,
        style: resolvedStyle,
        lyrics: lyrics || undefined,
        seed: task.snapshot.seed ? Number(task.snapshot.seed) : undefined,
        cot: planCot,
        stop_after: "abc",
      }),
    });
    const planJson = await enginePost("/v1/tasks/run", planBody, 600_000);
    if (signal.cancelled()) return { status: "cancelled" };
    const plannedAbc = extractAbcScore(planJson);
    if (plannedAbc) {
      rawPlannedScore = plannedAbc;
      try {
        const converted = instrumentalizeYue2Abc(plannedAbc, { keepChords: planCot !== "melody" });
        activeScore = converted.abc;
        effectiveCot = planCot;
      } catch (err) {
        preWarnings.push(`纯音乐规划谱未能自动执行 Vocal→Ins 移轨，已退回标准生成：${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      preWarnings.push("YuE2 规划阶段未返回 ABC 乐谱，已退回标准纯音乐生成。");
    }
  }

  const body = buildGenericRunBody({
    model: pkg.id,
    // YuE2 treats the generic text field as lyrics and requires musical style
    // separately. Other music families continue to receive the prompt as text.
    text: isYue2 ? lyrics : prompt,
    audio: family.family === "ace_step" && task.snapshot.route !== "text2music" ? winToPosix(String(task.snapshot.sourceAudio || "")) : undefined,
    options: requestOptions(family, {
      ...snapshotOptions,
      style: resolvedStyle,
      lyrics: lyrics || undefined,
      seed: task.snapshot.seed ? Number(task.snapshot.seed) : undefined,
      duration_sec: task.snapshot.duration ? Number(task.snapshot.duration) : undefined,
      route: task.snapshot.route || undefined,
      language: task.snapshot.language || undefined,
      negative_prompt: task.snapshot.negativePrompt || undefined,
      bpm: task.snapshot.bpm ? Number(task.snapshot.bpm) : undefined,
      keyscale: task.snapshot.keyscale || undefined,
      timesignature: task.snapshot.timesignature || undefined,
      num_inference_steps: task.snapshot.steps ? Number(task.snapshot.steps) : undefined,
      guidance_scale: task.snapshot.guidance ? Number(task.snapshot.guidance) : snapshotOptions.guidance_scale,
      sampler_mode: task.snapshot.sampler || undefined,
      repainting_start: task.snapshot.repaintStart,
      repainting_end: task.snapshot.repaintEnd,
      abc: activeScore || undefined,
      cot: effectiveCot,
      stop_after: isYue2 && stopAfter !== "audio" ? stopAfter : undefined,
    }),
  });
  queue.update(task.id, {
    textResult: isYue2 && stopAfter === "abc"
      ? "正在使用 YuE2 规划 ABC 乐谱…"
      : rawPlannedScore && !yue2Cover
        ? "阶段 2/2：已完成 Vocal→Ins 移轨，正在渲染纯音乐音频…"
        : "正在生成音乐…",
  });
  pendingDir ??= await createPending(task.id);
  // 生成期间就把歌词识别要用的模型下好；装不上不影响出歌
  if (!instrumental && !(isYue2 && stopAfter === "abc")) {
    void ensureMusicCompanions(settings).catch((err) => console.warn("自动安装配套模型失败", err));
  }
  const json = await engineRun(body, pendingDir, 900_000);

  // 仅规划 ABC 乐谱模式（stop_after="abc"）：保存 score.abc 并直接返回乐谱文本，供后续人工/Agent 审谱与改谱
  if (isYue2 && stopAfter === "abc") {
    const plannedAbc = extractAbcScore(json) || activeScore;
    if (!plannedAbc) {
      throwOp("protocol", "YuE2 乐谱规划未返回有效的 ABC 乐谱。", "executeMusic");
    }
    const files: OutputFile[] = [
      { name: "score.abc", text: plannedAbc },
      { name: "result.json", text: JSON.stringify(json, null, 2) },
    ];
    const saved = await persistOutputs({
      resultsDir: settings.paths.resultsDir,
      taskId: task.id,
      files,
      pendingDir,
      manifest: manifestBase(task, settings, {
        model: pkg.id,
        family: family.family,
        precision: pkg.precision,
        stopAfter: "abc",
        cot: effectiveCot || "full",
        result: json,
      }),
    });
    return taskFromSave(saved, {
      status: "completed",
      textResult: plannedAbc,
      warnings: preWarnings.length ? preWarnings : undefined,
    });
  }

  const parsed = parseGenericRun(json, "music.wav");
  if (!parsed.tracks.length) {
    throwOp(
      "protocol",
      "音乐接口没有返回可保存的音频。通用任务返回 JSON Base64 WAV，不会改走语音合成接口。",
      "executeMusic",
    );
  }
  const returnedAbc = isYue2 ? extractAbcScore(json) : "";
  const files: OutputFile[] = parsed.tracks.map(trackFile);
  if (yue2Cover && activeScore) {
    files.push({ name: "cover-score.abc", text: activeScore });
  } else if (returnedAbc || activeScore) {
    files.push({ name: "score.abc", text: returnedAbc || activeScore });
  }
  if (rawPlannedScore && rawPlannedScore !== activeScore) {
    files.push({ name: "planned-score.abc", text: rawPlannedScore });
  }
  files.push({ name: "result.json", text: JSON.stringify(parsed.json, null, 2) });
  const saved = await persistOutputs({
    resultsDir: settings.paths.resultsDir,
    taskId: task.id,
    files,
    primaryAudio: parsed.tracks[0]?.name,
    pendingDir,
    manifest: manifestBase(task, settings, {
      model: pkg.id,
      family: family.family,
      precision: pkg.precision,
      coverTranscriber: coverScore ? SHEETSAGE2_PACKAGE_ID : undefined,
      result: parsed.json,
    }),
  });

  // 后处理：MOSS 歌词时间线识别 + 非中文自动双语翻译。
  // 任一步失败均记为软警告，不影响音乐生成任务本身的成功状态。
  const warnings: string[] = [...preWarnings];
  let lyricSync: SyncedLyricsData | undefined;

  if (!instrumental && saved.audioPath) {
    if (signal.cancelled()) {
      warnings.push("音乐已保存，已跳过后续歌词时间线识别与翻译");
    } else {
      const durationSec = (await native.wavDuration(saved.audioPath).catch(() => null)) ?? 180;
      const latestSettings = await native.getSettings().catch(() => settings);

      // 阶段 2：优先用 MOSS-Transcribe-Diarize 提取整曲歌词时间线（加载前释放音乐模型显存防止显存不足）
      try {
        await waitForMusicCompanions(latestSettings, signal, (message) => queue.update(task.id, { textResult: message }));
        queue.update(task.id, { textResult: "音乐已生成，正在识别歌词时间线…" });
        lyricSync = await syncMusicLyricsWithinSession({
          audioPath: saved.audioPath,
          rawLyrics: lyrics,
          durationSec,
          settings: latestSettings,
          signal,
          unloadBeforeLoad: true,
          onStage: (message) => queue.update(task.id, { textResult: message }),
        });
      } catch (err) {
        if (isCancelled(err) || signal.cancelled()) {
          warnings.push("已取消歌词时间线识别（音乐结果已保留）");
        } else {
          const reason = err instanceof Error ? err.message : String(err);
          warnings.push(`歌词时间线识别失败（不影响音乐结果）：${reason}`);
        }
        if (lyrics.trim()) {
          lyricSync = estimateLyricsTimeline(lyrics, durationSec, { coverScore: coverScore || undefined });
        }
      }

      // 阶段 3：若歌词为非中文，自动调用设置的 AI 模型生成中文双语译文
      if (lyricSync?.lines.length && isNonChineseLyrics(lyricSync.lines)) {
        if (signal.cancelled()) {
          warnings.push("已取消中文双语歌词翻译");
        } else {
          try {
            queue.update(task.id, { textResult: "检测到非中文歌词，正在用 AI 生成中文双语歌词…" });
            const translated = await translateLyricsToChinese({
              lines: lyricSync.lines,
              title: musicTaskTitle(task),
              style: prompt,
              settings: latestSettings,
              signal,
              onStage: (message) => queue.update(task.id, { textResult: message }),
            });
            if (translated.translatedCount > 0) {
              lyricSync = {
                ...lyricSync,
                lines: translated.lines,
                translationModel: translated.model,
                updatedAt: new Date().toISOString(),
              };
            }
          } catch (err) {
            if (isCancelled(err) || signal.cancelled()) {
              warnings.push("已取消中文双语歌词翻译（音乐结果已保留）");
            } else {
              const reason = err instanceof Error ? err.message : String(err);
              warnings.push(`中文双语翻译失败（不影响音乐结果）：${reason}`);
            }
          }
        }
      }

      // 将同步/双语歌词保存为同目录 lyrics.lrc，打开播放器直接生效
      if (lyricSync?.lines.length && saved.directory) {
        const lrc = formatLyricsToLrc(lyricSync.lines, {
          title: musicTaskTitle(task),
          artist: family.display_name || "AudioDesk",
          includeTranslation: true,
        });
        await native.writeText(`${saved.directory}\\lyrics.lrc`, lrc).catch(() => undefined);
      }
    }
  }

  return taskFromSave(saved, {
    status: "completed",
    lyricSync,
    warnings: warnings.length ? warnings : undefined,
    textResult: undefined,
  });
}

export function executeSfx(...args: Parameters<typeof executeSfxJob>) {
  return withEngineSession(() => executeSfxJob(...args));
}

async function executeSfxJob(task: AppTask, signal: { cancelled: () => boolean }, settings: Settings): Promise<Partial<AppTask>> {
  if (signal.cancelled()) return { status: "cancelled" };
  await ensureEngineReady(signal);
  const packageId = String(task.snapshot.packageId || "");
  const { family, pkg } = await requirePackage(packageId, settings.paths.modelsRoot);
  const snapshotOptions = (task.snapshot.options as Record<string, unknown>) ?? {};
  const prompt = String(task.snapshot.prompt || "").trim();
  const videoFile = String(task.snapshot.videoFile || "").trim();
  const sourceAudio = String(task.snapshot.sourceAudio || "").trim();
  if (!prompt && !(family.family === "controlfoley" && videoFile)) {
    throwOp("input", family.family === "controlfoley" ? "请填写音效描述或选择参考视频。" : "请填写音效描述。", "executeSfx");
  }

  await ensureLoaded(family, pkg, settings.paths.modelsRoot, "gen");
  if (signal.cancelled()) return { status: "cancelled" };

  const rawSeed = task.snapshot.seed;
  const seed = rawSeed !== undefined && String(rawSeed).trim() !== "" ? Number(rawSeed) : undefined;
  const rawDuration = task.snapshot.duration;
  const duration = rawDuration !== undefined && String(rawDuration).trim() !== "" ? Number(rawDuration) : undefined;
  const rawSteps = task.snapshot.steps;
  const steps = rawSteps !== undefined && String(rawSteps).trim() !== "" ? Number(rawSteps) : undefined;
  const rawGuidance = task.snapshot.guidance;
  const guidance = rawGuidance !== undefined && String(rawGuidance).trim() !== "" ? Number(rawGuidance) : undefined;
  const rawNoise = task.snapshot.initNoiseLevel;
  const initNoiseLevel = rawNoise !== undefined && String(rawNoise).trim() !== "" ? Number(rawNoise) : undefined;

  const body = buildGenericRunBody({
    model: pkg.id,
    text: prompt || undefined,
    audio: sourceAudio ? winToPosix(sourceAudio) : undefined,
    options: requestOptions(family, {
      ...snapshotOptions,
      duration_sec: duration,
      num_inference_steps: steps,
      guidance_scale: guidance,
      negative_prompt: String(task.snapshot.negativePrompt || "").trim() || undefined,
      sampler_mode: String(task.snapshot.sampler || "").trim() || undefined,
      seed,
      video_file: videoFile ? winToPosix(videoFile) : undefined,
      mask_away_clip: task.snapshot.maskAwayClip === true ? true : undefined,
      audio_input_kind: sourceAudio ? String(task.snapshot.audioInputKind || "init_audio") : undefined,
      init_noise_level: sourceAudio ? initNoiseLevel : undefined,
      return_video: family.family === "minimax_h3" ? false : undefined,
    }),
  });

  queue.update(task.id, { textResult: "正在生成音效…" });
  const pendingDir = await createPending(task.id);
  const json = await engineRun(body, pendingDir, 900_000);
  const parsed = parseGenericRun(json, "sfx.wav");
  if (!parsed.tracks.length) {
    throwOp("protocol", "音效接口没有返回可保存的音频。", "executeSfx");
  }
  const files: OutputFile[] = [
    ...parsed.tracks.map(trackFile),
    { name: "result.json", text: JSON.stringify(parsed.json, null, 2) },
  ];
  const saved = await persistOutputs({
    resultsDir: settings.paths.resultsDir,
    taskId: task.id,
    files,
    primaryAudio: parsed.tracks[0]?.name,
    pendingDir,
    manifest: manifestBase(task, settings, {
      model: pkg.id,
      family: family.family,
      precision: pkg.precision,
      videoFile: videoFile || undefined,
      sourceAudio: sourceAudio || undefined,
      result: parsed.json,
    }),
  });
  return taskFromSave(saved, { status: "completed", textResult: undefined });
}

export function executeSpeech(...args: Parameters<typeof executeSpeechJob>) {
  return withEngineSession(() => executeSpeechJob(...args));
}

async function executeSpeechJob(
  task: AppTask,
  signal: { cancelled: () => boolean },
  settings: Settings,
  voices: VoiceEntry[],
): Promise<Partial<AppTask>> {
  if (signal.cancelled()) return { status: "cancelled" };
  await ensureEngineReady(signal);
  const { family, pkg } = await requirePackage(String(task.snapshot.packageId || ""), settings.paths.modelsRoot);
  const mode = String(task.snapshot.mode || task.kind);
  const genericDesign = mode === "design" && family.family === "moss_voicegen";
  const sharedVoice = String(task.snapshot.sharedVoice || "");
  const referenceSource = String(task.snapshot.referenceSource || (sharedVoice || mode === "clone" ? "library" : "builtin"));
  // 内置音色只用于配音：设计声音靠描述，音色库和临时音频靠参考录音，带上反而会盖过它们
  const voice = mode !== "design" && referenceSource === "builtin" ? resolveBuiltinVoice(family, String(task.snapshot.voice || "")) : "";
  let referenceAudio = "";
  let referenceText = "";
  let libraryVoiceEntry: VoiceEntry | null = null;
  let libraryActiveLang = "";
  // 音色卡试听：快照里带着某一段 take 的音频和转录词，它们必须成对使用。
  const cardTake = task.snapshot.cardTake as { source?: string; tone?: string; promptText?: string } | null | undefined;
  if (mode === "clone" && cardTake?.source) {
    if (!acceptsSpeechReference(family, pkg)) throwOp("voice", "当前模型包不支持参考音频，请选择支持声音克隆的模型包。", "executeSpeech");
    referenceAudio = String(cardTake.source);
    referenceText = String(cardTake.promptText || "").trim();
    if (!(await native.fileSize(referenceAudio))) throwOp("voice", "这段语气的音频不存在或为空，请重新选择。", "executeSpeech");
  } else if (mode !== "design" && referenceSource === "temporary") {
    if (!acceptsSpeechReference(family, pkg)) throwOp("voice", "当前模型包不支持参考音频，请选择支持声音克隆的模型包。", "executeSpeech");
    referenceAudio = String(task.snapshot.referenceAudio || "");
    referenceText = String(task.snapshot.referenceText || "").trim();
    if (!referenceAudio || !(await native.fileSize(referenceAudio))) throwOp("voice", "临时参考音频不存在或为空，请重新选择。", "executeSpeech");
  } else if (mode === "clone" || (mode !== "design" && referenceSource === "library" && acceptsSpeechReference(family, pkg))) {
    const entry = voices.find(v => v.id === sharedVoice);
    if (!entry) throwOp("voice", "请选择有效的参考音色。", "executeSpeech");
    libraryVoiceEntry = entry;
    // 优先用用户指定的语种与语气 take；未指定语种时如合成目标语言在角色卡中有对应配音则自动匹配。
    const wantedTone = String(task.snapshot.sharedTake || "");
    const wantedLang = String(task.snapshot.sharedLanguage || task.snapshot.language || "");
    const take = resolveVoiceTake(entry, wantedLang, wantedTone);
    libraryActiveLang = take?.language || wantedLang;
    referenceAudio = take?.wavPath || entry.wavPath;
    // 转录词必须与实际用的那段音频逐字对应，否则克隆会明显变差。
    referenceText = String(take?.promptText || task.snapshot.refText || entry.promptText || "").trim();
  }
  const requiresRefText = family.options.request.some(option => option.name === "reference_text" && option.required);
  if (referenceAudio && !referenceText && requiresRefText) {
    throwOp("input", "当前模型需要参考文本，请填写参考录音中实际说出的内容。", "executeSpeech");
  }
  const planned = planSpeechSegments(String(task.snapshot.text || ""));
  if (!planned.length) throwOp("input", "请输入要合成的文本", "executeSpeech");
  await ensureLoaded(family, pkg, settings.paths.modelsRoot, genericDesign ? "vdes" : "tts");
  if (signal.cancelled()) return { status: "cancelled" };
  const pending = await createPending(task.id);
  queue.update(task.id, { pendingDir: pending });
  type Segment = {
    index: number;
    text: string;
    path: string;
    ok: boolean;
    error?: string;
    cue?: string;
    takeHint?: string;
    pauseBeforeMs?: number;
  };
  let previous: Segment[] = [];
  const resume = String(task.snapshot.resumeDir || "");
  if (resume) {
    const checkpoint = JSON.parse(await native.readText(`${resume}\\segments.json`)) as { segments: Segment[] };
    if (!Array.isArray(checkpoint.segments) || checkpoint.segments.length !== planned.length || checkpoint.segments.some((s, i) => s.text !== planned[i].text)) {
      throwOp("input", "分段恢复记录与当前文本不一致，请使用复用参数重新生成。", "executeSpeech");
    }
    previous = checkpoint.segments;
  }
  const segStatus: Segment[] = planned.map((plan, index) => ({
    index,
    text: plan.text,
    path: `${pending}\\seg_${String(index + 1).padStart(2, "0")}.wav`,
    ok: false,
    ...(plan.cue ? { cue: plan.cue, takeHint: plan.takeHint } : {}),
    ...(plan.pauseBeforeMs ? { pauseBeforeMs: plan.pauseBeforeMs } : {}),
  }));
  const checkpoint = () => native.writeText(`${pending}\\segments.json`, JSON.stringify({ segments: segStatus }, null, 2));
  await checkpoint();
  const emotionEnumSpec = family.options.request.find((spec) => spec.name === "emotion" && spec.values?.length);
  let lastFile: { wallMs?: string; rtf?: string } | undefined;
  for (const segment of segStatus) {
    if (signal.cancelled()) break;
    const old = previous[segment.index];
    if (old?.ok && await native.pathExists(old.path)) {
      await native.copyPath(old.path, segment.path);
      segment.ok = true;
      await checkpoint();
      continue;
    }
    // 句内多语气混排：若该段带 {{语气}}，优先匹配角色卡同名真实语气录音，同时以模型情绪参数驱动
    let segRefAudio = referenceAudio;
    let segRefText = referenceText;
    if (segment.cue && libraryVoiceEntry) {
      const matchedTake = matchCueToVoiceTake(libraryVoiceEntry, libraryActiveLang, segment.takeHint);
      if (matchedTake?.wavPath && (!requiresRefText || matchedTake.promptText.trim())) {
        segRefAudio = matchedTake.wavPath;
        segRefText = matchedTake.promptText.trim() || segRefText;
      }
    }
    const segEmotionEnum = segment.cue && emotionEnumSpec?.values
      ? emotionEnumSpec.values.find((v) => v === segment.takeHint || v === segment.cue)
      : undefined;
    const options = requestOptions(family, {
      voice_id: segRefAudio ? undefined : voice,
      language: task.snapshot.language, speed: task.snapshot.speed, speaking_rate: task.snapshot.speed,
      seed: task.snapshot.seed,
      // instruct 在 design 模式是「声音描述」，其余模式是「语气描述」，两者走同一个参数。
      instruct: mode === "design" ? (task.snapshot.instruct || undefined) : (segment.cue || task.snapshot.instruct || undefined),
      // 语气控制：只有模型声明了同名参数时 requestOptions 才会采信。
      emotion: segEmotionEnum || task.snapshot.emotion || undefined,
      emotion_text: segment.cue || task.snapshot.emotionText || undefined,
      emotion_vector: segment.cue ? undefined : (task.snapshot.emotionVector || undefined),
      emotion_alpha: segment.cue ? (task.snapshot.emotionAlpha || "0.85") : (task.snapshot.emotionAlpha || undefined),
      use_emotion_text: segment.cue ? true : (task.snapshot.useEmotionText ? true : undefined),
    });
    const body: Record<string, unknown> = { model: pkg.id, input: segment.text, response_format: "wav", options };
    if (segRefAudio) {
      body.voice_ref = winToPosix(segRefAudio);
      if (segRefText) body.reference_text = segRefText;
    } else if (mode !== "design" && referenceSource === "library" && sharedVoice) {
      const v = voices.find((x) => x.id === sharedVoice);
      if (!v) throwOp("voice", `共享音色 ${sharedVoice} 已不存在，请重新选择。`, "executeSpeech");
      body.voice = v.id;
    } else if (voice) body.voice = voice;
    try {
      if (genericDesign) {
        const json = await enginePost("/v1/tasks/run", buildGenericRunBody({ model: pkg.id, text: segment.text, options }), 600_000);
        const audio = parseGenericRun(json).tracks[0];
        if (!audio) throwOp("protocol", "声音设计没有返回有效音频", "executeSpeech");
        if (!audio.base64) throwOp("protocol", "声音设计没有返回有效音频", "executeSpeech");
        await native.writeBytes(segment.path, audio.base64);
      } else {
        lastFile = await native.engineBytes({ method: "POST", path: "/v1/audio/speech", body, timeoutMs: 600_000 }, segment.path);
      }
      segment.ok = true;
    } catch (err) {
      if (!(err instanceof AppError) || err.payload.category === "fault") throw err;
      segment.error = err.message;
    }
    await checkpoint();
  }
  const succeeded = segStatus.filter((s) => s.ok);
  const failed = segStatus.filter((s) => !s.ok);
  const dest = `${pending}\\speech.wav`;
  if (succeeded.length === 1) await native.copyPath(succeeded[0].path, dest);
  else if (succeeded.length > 1) {
    const gapsMs = succeeded.slice(1).map((s) => s.pauseBeforeMs ?? 0);
    if (gapsMs.some((g) => g > 0)) await native.concatWav(succeeded.map(s => s.path), dest, gapsMs);
    else await native.concatWav(succeeded.map(s => s.path), dest);
  }

  // 试听：只要一个能立刻播的临时文件，不进结果目录、不写历史。
  // 产物在 cacheDir 的 pending 里，由清理逻辑统一回收。
  if (task.snapshot.previewOnly === true) {
    if (!succeeded.length) {
      const reason = failed[0]?.error || "试听未产生音频";
      throwOp("preview", reason, "executeSpeech");
    }
    return { status: "completed", resultPath: dest, audioUrl: dest, wallMs: lastFile?.wallMs, rtf: lastFile?.rtf };
  }

  const files: OutputFile[] = [{ name: "segments.json", text: JSON.stringify({ segments: segStatus }, null, 2) }];
  if (succeeded.length) files.push({ name: "speech.wav", srcPath: dest });
  for (const segment of succeeded) files.push({ name: `seg_${String(segment.index + 1).padStart(2, "0")}.wav`, srcPath: segment.path });
  const cancelled = signal.cancelled();
  const hasCues = planned.some((p) => Boolean(p.cue || p.pauseBeforeMs));
  const saved = await persistOutputs({
    resultsDir: settings.paths.resultsDir, taskId: task.id, files, pendingDir: pending,
    primaryAudio: succeeded.length ? "speech.wav" : null,
    manifest: manifestBase(task, settings, { model: pkg.id, family: family.family, precision: pkg.precision,
      wallMs: lastFile?.wallMs, rtf: lastFile?.rtf, voice: referenceAudio || (referenceSource === "library" ? sharedVoice : voice),
      partial: failed.length > 0, cancelled, segments: segStatus,
    }),
  });
  return taskFromSave(saved, {
    status: cancelled ? "cancelled" : failed.length ? "failed" : "completed",
    error: !cancelled && failed.length ? `有 ${failed.length}/${planned.length} 段失败，已保留成功片段，可重试失败段。` : undefined,
    wallMs: lastFile?.wallMs, rtf: lastFile?.rtf,
    textResult: failed.length
      ? `成功 ${succeeded.length} 段，待重试 ${failed.length} 段`
      : hasCues && planned.length > 1
        ? `已按多语气分段合成并拼接（${planned.length} 段）`
        : planned.length > 1
          ? `已合并 ${planned.length} 段`
          : undefined,
  });
}

export function executeAudio(...args: Parameters<typeof executeAudioJob>) {
  return withEngineSession(() => executeAudioJob(...args));
}

async function executeAudioJob(
  task: AppTask,
  signal: { cancelled: () => boolean },
  settings: Settings,
  voices: VoiceEntry[],
): Promise<Partial<AppTask>> {
  if (signal.cancelled()) return { status: "cancelled" };
  const tool = String(task.snapshot.tool || task.kind);
  const file = String(task.snapshot.file || "");
  if (!file) throwOp("input", "缺少输入音频", "executeAudio");

  if (tool === "enhance" && task.snapshot.builtin === true) {
    const pending = await createPending(task.id);
    await native.ensureDir(pending);
    const dest = `${pending}\\enhanced.wav`;
    await native.processWav(file, dest, "peak_normalize");
    const saved = await persistOutputs({
      resultsDir: settings.paths.resultsDir,
      taskId: task.id,
      files: [
        { name: "enhanced.wav", srcPath: dest },
        { name: "source.wav", srcPath: file },
      ],
      primaryAudio: "enhanced.wav",
      pendingDir: pending,
      manifest: manifestBase(task, settings, { tool: "enhance", builtin: "peak_normalize", input: file }),
    });
    return taskFromSave(saved, { textResult: "已使用内置峰值归一化处理" });
  }

  await ensureEngineReady(signal);
  const packageId = String(task.snapshot.packageId || "");
  const { family, pkg } = await requirePackage(packageId, settings.paths.modelsRoot);
  const taskName = audioTask(family, tool);
  await ensureLoaded(family, pkg, settings.paths.modelsRoot, taskName);
  if (signal.cancelled()) return { status: "cancelled" };

  if (tool === "asr") {
    // 转录模型普遍要求 16kHz 单声道；mp3/视频音轨等也在此统一解码
    const pending = await createPending(task.id);
    const wav = await ensureMonoWav(file, pending, 16000);
    const json = await native.transcribe(pkg.id, wav, String(task.snapshot.language || "") || undefined, true);
    const parsed = json as { text?: string; segments?: { start_sample: number; end_sample: number; text?: string }[]; sample_rate?: number };
    const text = String(parsed.text ?? JSON.stringify(json));
    const files: OutputFile[] = [
      { name: "transcript.txt", text },
      { name: "transcript.json", text: JSON.stringify(json, null, 2) },
    ];
    if (parsed.segments && parsed.sample_rate) {
      files.push({ name: "transcript.srt", text: toSrt(parsed.segments, parsed.sample_rate) });
    }
    const saved = await persistOutputs({
      resultsDir: settings.paths.resultsDir,
      taskId: task.id,
      files,
      manifest: manifestBase(task, settings, { model: pkg.id, family: family.family, precision: pkg.precision, input: file, result: json }),
    });
    return { ...taskFromSave(saved), textResult: text };
  }

  const makeBody = (audio: string) =>
    buildGenericRunBody({
      model: pkg.id,
      audio: winToPosix(audio),
      text: tool === "align" ? String(task.snapshot.knownText || "") : undefined,
      extra:
        tool === "vc"
          ? (() => {
              const id = String(task.snapshot.targetVoice || "");
              const v = voices.find((x) => x.id === id);
              if (!v) throwOp("voice", "声音转换需要有效的目标音色", "executeAudio");
              return { voice_ref: winToPosix(v.wavPath) };
            })()
          : undefined,
    });
  const pendingDir = await createPending(task.id);
  const workDir = engineAudioDir(pendingDir);
  // 分离模型对输入采样率有硬要求（见 withSampleRateRetry），其余任务保持原样透传。
  // 转码出的中间文件放工作子目录，不混进结果目录。
  if (tool === "separate") await native.ensureDir(workDir);
  const json =
    tool === "separate"
      ? await withSampleRateRetry(file, workDir, file, (audio) => engineRun(makeBody(audio), pendingDir, 600_000))
      : await engineRun(makeBody(file), pendingDir, 600_000);
  const parsed = parseGenericRun(json, `${tool}.wav`);
  if (["vc", "separate", "enhance"].includes(tool) && !parsed.tracks.length) {
    throwOp("protocol", "引擎没有返回可保存的音频，请检查任务参数与引擎日志后重试。", "executeAudio");
  }
  const files: OutputFile[] = [{ name: "result.json", text: JSON.stringify(parsed.json, null, 2) }];
  for (const track of parsed.tracks) files.push(trackFile(track));
  if (tool === "enhance") files.push({ name: "source.wav", srcPath: file });
  const saved = await persistOutputs({
    resultsDir: settings.paths.resultsDir,
    taskId: task.id,
    files,
    primaryAudio: parsed.tracks[0]?.name,
    pendingDir,
    manifest: manifestBase(task, settings, { model: pkg.id, family: family.family, precision: pkg.precision, input: file, result: parsed.json }),
  });
  return taskFromSave(saved, { textResult: parsed.text || (parsed.tracks.length ? `已保存 ${parsed.tracks.length} 条音轨` : JSON.stringify(parsed.json).slice(0, 500)) });
}

export function replayKind(task: AppTask): "speech" | "audio" | "music" | "sfx" | "download" | null {
  if (task.kind === "tts" || task.kind === "clone" || task.kind === "design") return "speech";
  if (task.kind === "music") return "music";
  if (task.kind === "sfx") return "sfx";
  if (["asr", "vc", "separate", "enhance", "align"].includes(task.kind)) return "audio";
  if (task.kind === "download" || task.kind === "engine") return "download";
  return null;
}

export function familyLabel(id: string) {
  return familyById(id)?.display_name || id;
}

export { families };

export function toSrt(segments: { start_sample: number; end_sample: number; text?: string }[], sampleRate: number) {
  const fmt = (sample: number) => {
    const ms = Math.round((sample / sampleRate) * 1000);
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const r = ms % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(r).padStart(3, "0")}`;
  };
  return segments.map((seg, i) => `${i + 1}\n${fmt(seg.start_sample)} --> ${fmt(seg.end_sample)}\n${seg.text ?? ""}\n`).join("\n");
}
