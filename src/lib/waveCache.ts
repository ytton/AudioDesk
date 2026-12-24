import { sampleWaveform } from "./audioWaveform";

export interface WaveData {
  bars: number[];
  duration: number;
}

export const WAVE_BARS = 96;
const MAX_ENTRIES = 160;
const MAX_PARALLEL = 2;

const cache = new Map<string, WaveData>();
const inflight = new Map<string, Promise<WaveData>>();
const waiting: (() => void)[] = [];
let running = 0;

export function cachedWave(src: string) {
  return cache.get(src);
}

function remember(src: string, data: WaveData) {
  cache.delete(src);
  cache.set(src, data);
  // Map 保持插入顺序，超限时淘汰最早的一条
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
}

async function acquire() {
  if (running < MAX_PARALLEL) {
    running += 1;
    return;
  }
  // 名额由 release 直接移交，running 不变
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function release() {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}

/**
 * 取一段音频的波形。
 *
 * 解码整段音频很贵（四分钟的歌约占 80 MB），过去每个播放器各解一遍，切页回来又重来。
 * 这里按地址缓存、合并并发请求，并限制同时解码的数量。
 */
export function loadWave(src: string): Promise<WaveData> {
  const hit = cache.get(src);
  if (hit) return Promise.resolve(hit);
  const pending = inflight.get(src);
  if (pending) return pending;
  const job = (async () => {
    await acquire();
    try {
      const response = await fetch(src);
      if (!response.ok) throw new Error(`waveform request failed: ${response.status}`);
      // 只解码不出声，OfflineAudioContext 不占用声卡，也没有 AudioContext 的数量上限
      const context = new OfflineAudioContext(1, 1, 44_100);
      const buffer = await context.decodeAudioData(await response.arrayBuffer());
      const data = { bars: sampleWaveform(buffer.getChannelData(0), WAVE_BARS), duration: buffer.duration };
      remember(src, data);
      return data;
    } finally {
      release();
      inflight.delete(src);
    }
  })();
  inflight.set(src, job);
  return job;
}
