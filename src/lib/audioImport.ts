import { native } from "./native";
import { bytesToBase64, encodePcm16Wav } from "./record";

/**
 * 把用户选择的任意音频文件转成引擎能直接吃的 PCM16 单声道 WAV。
 *
 * 浏览器解出来的采样率保持不变，只做声道混和与位深转换；
 * 写入应用缓存的 `references` 目录，不碰用户原始文件。
 */
export async function importAudioFile(file: File, cacheDir: string): Promise<{ path: string; name: string }> {
  if (!cacheDir) throw new Error("音频缓存目录尚未就绪，请稍候重试");
  const context = new AudioContext();
  try {
    const audio = await context.decodeAudioData(await file.arrayBuffer());
    if (!audio.length) throw new Error("音频中没有有效声音");
    const mono = new Float32Array(audio.length);
    for (let channel = 0; channel < audio.numberOfChannels; channel++) {
      const samples = audio.getChannelData(channel);
      for (let i = 0; i < mono.length; i++) mono[i] += samples[i] / audio.numberOfChannels;
    }
    const path = `${cacheDir}\\ref_${crypto.randomUUID()}.wav`;
    await native.writeBytes(path, bytesToBase64(encodePcm16Wav(mono, audio.sampleRate)));
    return { path, name: file.name };
  } finally {
    if (context.state !== "closed") await context.close();
  }
}
