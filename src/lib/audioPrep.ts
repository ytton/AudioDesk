import { AppError, native } from "./native";
import { bytesToBase64, encodePcm16Wav, encodePcm16WavChannels, resampleLinear } from "./record";

export const AUDIO_EXTS = ["wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "wma", "mp4", "mov"];

export function hasAudioExt(path: string, exts: string[] = AUDIO_EXTS) {
  const m = /\.([a-zA-Z0-9]+)$/.exec(path);
  return !!m && exts.includes(m[1].toLowerCase());
}

/**
 * 保证模型拿到可用的 WAV：指定 targetRate 时（如 ASR 要求 16kHz）总是解码并重采样，
 * 否则 WAV 直接透传、其他格式解码为原采样率单声道。解码用 webview AudioContext。
 */
export async function ensureMonoWav(file: string, pending: string, targetRate: number | null): Promise<string> {
  if (/\.wav$/i.test(file) && targetRate === null) return file;
  const b64 = await native.readMediaBase64(file);
  if (!b64) {
    throw new AppError({
      category: "operational",
      code: "input",
      message: "源文件过大或无法读取，请先转换为 WAV 后重试",
      operation: "ensureMonoWav",
    });
  }
  let context: AudioContext | undefined;
  let dest = "";
  try {
    context = new AudioContext();
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const audio = await context.decodeAudioData(bytes.buffer);
    if (!audio.length) {
      throw new AppError({ category: "operational", code: "input", message: "源文件中没有有效声音", operation: "ensureMonoWav" });
    }
    const mono = new Float32Array(audio.length);
    for (let channel = 0; channel < audio.numberOfChannels; channel++) {
      const samples = audio.getChannelData(channel);
      for (let i = 0; i < mono.length; i++) mono[i] += samples[i] / audio.numberOfChannels;
    }
    const rate = targetRate ?? audio.sampleRate;
    const resampled = resampleLinear(mono, audio.sampleRate, rate);
    dest = `${pending}\\source_converted.wav`;
    await native.writeBytes(dest, bytesToBase64(encodePcm16Wav(resampled, rate)));
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError({
      category: "operational",
      code: "input",
      message: `无法解码源音频：${err instanceof Error ? err.message : String(err)}`,
      operation: "ensureMonoWav",
    });
  } finally {
    if (context && context.state !== "closed") void context.close();
  }
  return dest;
}

/**
 * 分离类模型会按训练采样率校验输入（RoFormer 系列是 44.1kHz），而素材常见 48kHz，
 * 引擎直接回「sample rate mismatch: expected 44100, got 48000」。
 * 从报错里取回模型真正要的采样率，重采样后重试一次，比在代码里写死 44100 安全：
 * htdemucs / mossformer2 / tf_gridnet 的期望值各不相同。
 */
export function expectedSampleRate(err: unknown): number | null {
  const text = err instanceof Error ? `${err.message} ${JSON.stringify((err as { payload?: unknown }).payload ?? "")}` : String(err);
  if (!/sample rate/i.test(text)) return null;
  const hit = /expected\s+(\d+)/i.exec(text);
  const rate = hit ? Number(hit[1]) : 0;
  return Number.isFinite(rate) && rate >= 8000 && rate <= 192000 ? rate : null;
}

/** 分离类接口只收 WAV，FLAC / MP3 会被回「input is FLAC, not WAV; … -ar 44100 …」，报错里带着建议采样率。 */
export function needsWavConversion(err: unknown): { rate: number | null } | null {
  const text = err instanceof Error ? `${err.message} ${JSON.stringify((err as { payload?: unknown }).payload ?? "")}` : String(err);
  if (!/\bnot (?:a )?WAV\b/i.test(text)) return null;
  const rate = Number(/-ar\s+(\d+)/.exec(text)?.[1] ?? 0);
  return { rate: rate >= 8000 && rate <= 192000 ? rate : null };
}

/** 转成引擎能读的 WAV，保留左右声道；重采样由解码器完成。 */
async function convertToWav(file: string, pending: string, rate: number | null): Promise<string> {
  const b64 = await native.readMediaBase64(file);
  if (!b64) {
    throw new AppError({ category: "operational", code: "input", message: "源文件过大或无法读取，请先转换为 WAV 后重试", operation: "convertToWav" });
  }
  const context = new AudioContext(rate ? { sampleRate: rate } : undefined);
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const audio = await context.decodeAudioData(bytes.buffer);
    const channels = Array.from({ length: Math.min(2, audio.numberOfChannels) }, (_, c) => audio.getChannelData(c));
    const dest = `${pending}\\source_${audio.sampleRate}.wav`;
    await native.writeBytes(dest, bytesToBase64(encodePcm16WavChannels(channels, audio.sampleRate)));
    return dest;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError({
      category: "operational",
      code: "input",
      message: `无法解码源音频：${err instanceof Error ? err.message : String(err)}`,
      operation: "convertToWav",
    });
  } finally {
    if (context.state !== "closed") void context.close();
  }
}

/** 先用原文件跑；引擎明确说格式或采样率不对时，才转码重试（两种问题可能先后出现）。 */
export async function withSampleRateRetry<T>(
  file: string,
  pending: string,
  audioPath: string,
  run: (audioPath: string) => Promise<T>,
): Promise<T> {
  let current = audioPath;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(current);
    } catch (err) {
      const want = expectedSampleRate(err);
      const format = want ? null : needsWavConversion(err);
      if (attempt >= 2 || (!want && !format)) throw err;
      const next = await convertToWav(file, pending, want ?? format?.rate ?? null);
      if (next === current) throw err;
      current = next;
    }
  }
}
