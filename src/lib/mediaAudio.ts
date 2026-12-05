import { convertFileSrc } from "@tauri-apps/api/core";
import { AppError, native } from "./native";

/** 分析统一用 22.05kHz 单声道，和 musicMap 内部的常量一致 */
export const ANALYSIS_RATE = 22050;

export interface DecodedAudio {
  samples: Float32Array;
  sampleRate: number;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/**
 * 读取媒体文件。优先走 asset 协议（不受 IPC base64 的体积限制），
 * 失败时回落到 read_media_base64（有 256MB 上限）。
 */
async function readBytes(path: string): Promise<ArrayBuffer> {
  try {
    const response = await fetch(convertFileSrc(path));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.arrayBuffer();
  } catch {
    const encoded = await native.readMediaBase64(path);
    if (!encoded) {
      throw new AppError({
        category: "operational",
        code: "input",
        message: "源文件超过 256MB 或无法读取，请先在达芬奇里导出音频后再分析",
        operation: "readMediaBytes",
      });
    }
    return base64ToArrayBuffer(encoded);
  }
}

interface WavData {
  channels: Float32Array[];
  sampleRate: number;
}

/** 解析 RIFF/WAVE：16/24/32 位 PCM、32/64 位浮点、以及 WAVE_FORMAT_EXTENSIBLE */
export function parseWav(buffer: ArrayBuffer): WavData {
  const view = new DataView(buffer);
  const text = (offset: number, length: number) =>
    String.fromCharCode(...new Uint8Array(buffer, offset, length));
  if (text(0, 4) !== "RIFF" || text(8, 4) !== "WAVE") {
    throw new Error("不是有效的 WAV 文件");
  }
  let pos = 12;
  let format = 1;
  let channels = 1;
  let sampleRate = 44100;
  let bits = 16;
  let dataOffset = -1;
  let dataLength = 0;
  while (pos + 8 <= buffer.byteLength) {
    const id = text(pos, 4);
    const size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (id === "fmt ") {
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true) || 1;
      sampleRate = view.getUint32(body + 4, true) || 44100;
      bits = view.getUint16(body + 14, true) || 16;
      if (format === 0xfffe && size >= 26) {
        format = view.getUint16(body + 24, true);
      }
    } else if (id === "data") {
      dataOffset = body;
      dataLength = Math.min(size, buffer.byteLength - body);
      break;
    }
    pos = body + size + (size % 2);
  }
  if (dataOffset < 0) throw new Error("WAV 里没有音频数据");
  const bytesPerSample = Math.max(1, Math.ceil(bits / 8));
  const frameBytes = bytesPerSample * channels;
  const frames = Math.floor(dataLength / frameBytes);
  const out: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame++) {
    const base = dataOffset + frame * frameBytes;
    for (let channel = 0; channel < channels; channel++) {
      const at = base + channel * bytesPerSample;
      let value = 0;
      if (format === 3 && bits === 32) value = view.getFloat32(at, true);
      else if (format === 3 && bits === 64) value = view.getFloat64(at, true);
      else if (bits === 8) value = (view.getUint8(at) - 128) / 128;
      else if (bits === 16) value = view.getInt16(at, true) / 32768;
      else if (bits === 24) {
        const raw = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16);
        value = (raw & 0x800000 ? raw - 0x1000000 : raw) / 8388608;
      } else if (bits === 32) value = view.getInt32(at, true) / 2147483648;
      out[channel][frame] = value;
    }
  }
  return { channels: out, sampleRate };
}

export function downmix(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const length = Math.min(...channels.map((channel) => channel.length));
  const mono = new Float32Array(length);
  for (const channel of channels) {
    for (let i = 0; i < length; i++) mono[i] += channel[i] / channels.length;
  }
  return mono;
}

function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to || samples.length === 0) return samples;
  const ratio = from / to;
  const out = new Float32Array(Math.max(1, Math.floor(samples.length / ratio)));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio;
    const index = Math.floor(pos);
    const next = Math.min(index + 1, samples.length - 1);
    const fraction = pos - index;
    out[i] = samples[index] * (1 - fraction) + samples[next] * fraction;
  }
  return out;
}

async function decodeWithAudioContext(buffer: ArrayBuffer, targetRate: number | null): Promise<DecodedAudio> {
  let context: AudioContext | undefined;
  try {
    context = targetRate ? new AudioContext({ sampleRate: targetRate }) : new AudioContext();
  } catch {
    context = new AudioContext();
  }
  try {
    const audio = await context.decodeAudioData(buffer);
    const channels: Float32Array[] = [];
    for (let i = 0; i < audio.numberOfChannels; i++) channels.push(audio.getChannelData(i));
    const mono = downmix(channels);
    const rate = targetRate ?? audio.sampleRate;
    return { samples: resample(mono, audio.sampleRate, rate), sampleRate: rate };
  } finally {
    if (context.state !== "closed") void context.close();
  }
}

/** 解码成单声道；targetRate 为 null 时保留源采样率（分离模型要原始采样率） */
export async function loadMonoSamples(
  path: string,
  targetRate: number | null = null,
  signal?: { cancelled: () => boolean },
): Promise<DecodedAudio> {
  const bytes = await readBytes(path);
  if (signal?.cancelled()) return { samples: new Float32Array(0), sampleRate: targetRate ?? 44100 };
  try {
    if (/\.wav$/i.test(path)) {
      const wav = parseWav(bytes);
      const mono = downmix(wav.channels);
      return {
        samples: targetRate ? resample(mono, wav.sampleRate, targetRate) : mono,
        sampleRate: targetRate ?? wav.sampleRate,
      };
    }
    return await decodeWithAudioContext(bytes, targetRate);
  } catch (error) {
    throw new AppError({
      category: "operational",
      code: "input",
      message: `无法解码音频：${error instanceof Error ? error.message : String(error)}`,
      operation: "loadMonoSamples",
    });
  }
}

/** 把时间线上的媒体解码成分析用的 22.05kHz 单声道 */
export async function loadAnalysisSamples(
  path: string,
  signal?: { cancelled: () => boolean },
): Promise<Float32Array> {
  const decoded = await loadMonoSamples(path, ANALYSIS_RATE, signal);
  return decoded.samples;
}
