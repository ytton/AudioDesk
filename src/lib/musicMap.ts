/**
 * 音乐结构分析：不依赖模型，纯 DSP。
 *
 * 做法（参考 Foote 的 self-similarity + novelty 思路）：
 * 1. 单声道 22.05kHz，STFT（2048 / hop 512）取色度、对数梅尔、RMS、谱通量；
 * 2. 自相似矩阵（SSM）上用棋盘核求 novelty，峰值即段落边界；
 * 3. 段落之间按「和声 + 音色 + 能量」聚类，重复出现的簇结合能量高低判定主歌 / 副歌；
 * 4. 首尾单次段落按位置判前奏 / 尾奏，中间单次段落按「被副歌夹住 / 靠最后一遍副歌」判间奏 / 桥段；
 * 5. 同一张 SSM 上找长对角线（相似度持续高于阈值），得到重复出现的乐句，即 loop。
 *
 * 算法只需要采样点，因此可以放进 Web Worker，也方便用合成歌曲做单测。
 */

export type SectionLabel = "intro" | "verse" | "chorus" | "interlude" | "bridge" | "outro" | "section";

export const SECTION_TEXT: Record<SectionLabel, string> = {
  intro: "前奏",
  verse: "主歌",
  chorus: "副歌",
  interlude: "间奏",
  bridge: "桥段",
  outro: "尾奏",
  section: "段落",
};

export interface MusicSection {
  start: number;
  end: number;
  label: SectionLabel;
  number?: number;
  /** 段落响度（相对全曲最大值，0..1） */
  energy: number;
  cluster: number;
}

export interface LoopOccurrence {
  start: number;
  end: number;
}

export interface LoopGroup {
  name: string;
  start: number;
  end: number;
  bars: number | null;
  /** 连续重复次数（periodic 是周期重复几遍，section 是这段材料出现几次） */
  repeats?: number;
  /** section：整段材料重复出现；phrase：段落内部的小节循环 */
  kind: "section" | "phrase";
  occurrences: LoopOccurrence[];
}

export interface MusicMapResult {
  duration: number;
  bpm: number | null;
  barSeconds: number | null;
  sections: MusicSection[];
  loops: LoopGroup[];
}

export interface MusicAnalysisOptions {
  /** 最短段落，默认 6s */
  minSectionSeconds?: number;
  /** 判定同一段落的相似度阈值，默认 0.9 */
  sectionSimilarity?: number;
  /** loop 的最短长度，默认 2s */
  minLoopSeconds?: number;
  /** 最多输出几组 loop，默认 6 */
  maxLoopGroups?: number;
}

const ANALYSIS_RATE = 22050;
const FFT_SIZE = 2048;
const HOP = 512;
const MEL_BANDS = 40;
const FRAME_SECONDS = HOP / ANALYSIS_RATE;
const MIN_BPM = 60;
const MAX_BPM = 190;

/* ────────────────────────────── FFT ────────────────────────────── */

class Fft {
  private readonly rev: Uint32Array;
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;

  constructor(readonly n: number) {
    const levels = Math.round(Math.log2(n));
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let x = i;
      let r = 0;
      for (let j = 0; j < levels; j++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((-2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((-2 * Math.PI * i) / n);
    }
  }

  forward(re: Float32Array, im: Float32Array) {
    const n = this.n;
    for (let i = 0; i < n; i++) {
      const j = this.rev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let base = 0; base < n; base += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const c = this.cos[k];
          const s = this.sin[k];
          const a = base + j;
          const b = a + half;
          const tr = re[b] * c - im[b] * s;
          const ti = re[b] * s + im[b] * c;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  }
}

/* ──────────────────────── 特征提取 ──────────────────────── */

const hzToMel = (f: number) => 2595 * Math.log10(1 + f / 700);
const melToHz = (m: number) => 700 * (10 ** (m / 2595) - 1);

interface MelFilter {
  start: number;
  weights: Float32Array;
}

function melFilters(bands: number, fftSize: number, rate: number): MelFilter[] {
  const bins = fftSize / 2;
  const maxHz = Math.min(9000, rate / 2 - 1);
  const minMel = hzToMel(40);
  const maxMel = hzToMel(maxHz);
  const edges: number[] = [];
  for (let i = 0; i < bands + 2; i++) edges.push(melToHz(minMel + ((maxMel - minMel) * i) / (bands + 1)));
  const binHz = rate / fftSize;
  const filters: MelFilter[] = [];
  for (let b = 1; b <= bands; b++) {
    const left = edges[b - 1];
    const center = edges[b];
    const right = edges[b + 1];
    const start = Math.max(0, Math.floor(left / binHz));
    const end = Math.min(bins - 1, Math.ceil(right / binHz));
    const weights = new Float32Array(Math.max(0, end - start + 1));
    for (let k = start; k <= end; k++) {
      const hz = k * binHz;
      const w = hz <= center ? (hz - left) / Math.max(1e-9, center - left) : (right - hz) / Math.max(1e-9, right - center);
      weights[k - start] = Math.max(0, w);
    }
    filters.push({ start, weights });
  }
  return filters;
}

function chromaBins(fftSize: number, rate: number): Int8Array {
  const bins = fftSize / 2;
  const map = new Int8Array(bins);
  for (let k = 0; k < bins; k++) {
    const hz = (k * rate) / fftSize;
    if (hz < 55 || hz > 5000) {
      map[k] = -1;
      continue;
    }
    const midi = 69 + 12 * Math.log2(hz / 440);
    map[k] = ((Math.round(midi) % 12) + 12) % 12;
  }
  return map;
}

interface Features {
  frames: number;
  dim: number;
  /** 每帧一个 L2 归一化向量：色度 12 + 梅尔 40 + RMS 1 */
  vectors: Float32Array;
  rms: Float32Array;
  onset: Float32Array;
  /** 频谱重心（Hz），用来描述明亮度 */
  centroid: Float32Array;
}

function extractFeatures(samples: Float32Array, rate: number): Features {
  const frames = Math.max(1, Math.floor(Math.max(0, samples.length - FFT_SIZE) / HOP) + 1);
  const bins = FFT_SIZE / 2;
  const fft = new Fft(FFT_SIZE);
  const window = new Float32Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE);
  const filters = melFilters(MEL_BANDS, FFT_SIZE, rate);
  const chromaOf = chromaBins(FFT_SIZE, rate);
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const mag = new Float32Array(bins);
  const prevMag = new Float32Array(bins);
  const mel = new Float32Array(frames * MEL_BANDS);
  const chroma = new Float32Array(frames * 12);
  const rms = new Float32Array(frames);
  const onset = new Float32Array(frames);
  const centroid = new Float32Array(frames);

  for (let f = 0; f < frames; f++) {
    const offset = f * HOP;
    let energy = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const s = offset + i < samples.length ? samples[offset + i] : 0;
      energy += s * s;
      re[i] = s * window[i];
      im[i] = 0;
    }
    rms[f] = Math.sqrt(energy / FFT_SIZE);
    fft.forward(re, im);

    let flux = 0;
    let weighted = 0;
    let totalPower = 0;
    for (let k = 0; k < bins; k++) {
      const power = re[k] * re[k] + im[k] * im[k];
      mag[k] = Math.sqrt(power);
      const diff = mag[k] - prevMag[k];
      if (diff > 0) flux += diff;
      prevMag[k] = mag[k];
      weighted += ((k * rate) / FFT_SIZE) * power;
      totalPower += power;
    }
    onset[f] = flux / bins;
    centroid[f] = totalPower > 1e-12 ? weighted / totalPower : 0;

    for (let b = 0; b < MEL_BANDS; b++) {
      const filter = filters[b];
      let sum = 0;
      for (let k = 0; k < filter.weights.length; k++) {
        const v = mag[filter.start + k];
        const w = filter.weights[k];
        sum += v * v * w;
      }
      mel[f * MEL_BANDS + b] = Math.log(sum + 1e-9);
    }

    for (let k = 0; k < bins; k++) {
      const pc = chromaOf[k];
      if (pc >= 0) chroma[f * 12 + pc] += mag[k] * mag[k];
    }
  }

  // 梅尔按频带做 z-score，压掉整体响度差异，留下音色轮廓
  for (let b = 0; b < MEL_BANDS; b++) {
    let mean = 0;
    for (let f = 0; f < frames; f++) mean += mel[f * MEL_BANDS + b];
    mean /= frames;
    let variance = 0;
    for (let f = 0; f < frames; f++) {
      const d = mel[f * MEL_BANDS + b] - mean;
      variance += d * d;
    }
    const std = Math.sqrt(variance / frames) || 1;
    for (let f = 0; f < frames; f++) mel[f * MEL_BANDS + b] = (mel[f * MEL_BANDS + b] - mean) / std;
  }

  // 色度逐帧归一化；RMS 转 dB 后 z-score
  for (let f = 0; f < frames; f++) {
    let norm = 0;
    for (let c = 0; c < 12; c++) {
      const v = chroma[f * 12 + c];
      norm += v * v;
    }
    norm = Math.sqrt(norm);
    if (norm > 1e-9) for (let c = 0; c < 12; c++) chroma[f * 12 + c] /= norm;
  }
  const db = new Float32Array(frames);
  for (let f = 0; f < frames; f++) db[f] = 20 * Math.log10(rms[f] + 1e-6);
  let dbMean = 0;
  for (let f = 0; f < frames; f++) dbMean += db[f];
  dbMean /= frames;
  let dbVar = 0;
  for (let f = 0; f < frames; f++) dbVar += (db[f] - dbMean) ** 2;
  const dbStd = Math.sqrt(dbVar / frames) || 1;

  const dim = 12 + MEL_BANDS + 1;
  const vectors = new Float32Array(frames * dim);
  for (let f = 0; f < frames; f++) {
    let norm = 0;
    for (let c = 0; c < 12; c++) {
      const v = chroma[f * 12 + c];
      vectors[f * dim + c] = v;
      norm += v * v;
    }
    for (let b = 0; b < MEL_BANDS; b++) {
      const v = mel[f * MEL_BANDS + b] * 0.7;
      vectors[f * dim + 12 + b] = v;
      norm += v * v;
    }
    const e = ((db[f] - dbMean) / dbStd) * 1.4;
    vectors[f * dim + 12 + MEL_BANDS] = e;
    norm += e * e;
    norm = Math.sqrt(norm) || 1;
    for (let d = 0; d < dim; d++) vectors[f * dim + d] /= norm;
  }

  return { frames, dim, vectors, rms, onset, centroid };
}

/* ──────────────────────── 网格与相似度 ──────────────────────── */

interface Grid {
  hop: number;
  count: number;
  dim: number;
  vectors: Float32Array;
  rms: Float32Array;
}

function buildGrid(features: Features, binSeconds: number): Grid {
  const binFrames = Math.max(1, Math.round(binSeconds / FRAME_SECONDS));
  const count = Math.max(1, Math.ceil(features.frames / binFrames));
  const dim = features.dim;
  const vectors = new Float32Array(count * dim);
  const rms = new Float32Array(count);
  for (let b = 0; b < count; b++) {
    const from = b * binFrames;
    const to = Math.min(features.frames, from + binFrames);
    const n = Math.max(1, to - from);
    let rmsSum = 0;
    for (let f = from; f < to; f++) rmsSum += features.rms[f];
    rms[b] = rmsSum / n;
    let norm = 0;
    for (let d = 0; d < dim; d++) {
      let sum = 0;
      for (let f = from; f < to; f++) sum += features.vectors[f * dim + d];
      const v = sum / n;
      vectors[b * dim + d] = v;
      norm += v * v;
    }
    norm = Math.sqrt(norm) || 1;
    for (let d = 0; d < dim; d++) vectors[b * dim + d] /= norm;
  }
  return { hop: binSeconds, count, dim, vectors, rms };
}

function similarityMatrix(grid: Grid): Float32Array {
  const { count, dim, vectors } = grid;
  const matrix = new Float32Array(count * count);
  for (let i = 0; i < count; i++) {
    matrix[i * count + i] = 1;
    for (let j = i + 1; j < count; j++) {
      let dot = 0;
      const a = i * dim;
      const b = j * dim;
      for (let d = 0; d < dim; d++) dot += vectors[a + d] * vectors[b + d];
      matrix[i * count + j] = dot;
      matrix[j * count + i] = dot;
    }
  }
  return matrix;
}

function meanVector(vectors: Float32Array, dim: number, from: number, to: number): Float32Array {
  const out = new Float32Array(dim);
  if (to <= from) return out;
  for (let f = from; f < to; f++) for (let d = 0; d < dim; d++) out[d] += vectors[f * dim + d];
  let norm = 0;
  for (let d = 0; d < dim; d++) {
    out[d] /= to - from;
    norm += out[d] * out[d];
  }
  norm = Math.sqrt(norm) || 1;
  for (let d = 0; d < dim; d++) out[d] /= norm;
  return out;
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

/* ──────────────────────── 节拍 ──────────────────────── */

function estimateBeat(features: Features): { bpm: number | null; beatSeconds: number | null; phaseSeconds: number | null } {
  const { onset, frames } = features;
  if (frames < 32) return { bpm: null, beatSeconds: null, phaseSeconds: null };
  // 去掉慢变的整体起伏，只保留起音
  const smooth = new Float32Array(frames);
  const radius = Math.round(0.5 / FRAME_SECONDS);
  let running = 0;
  for (let i = 0; i < frames; i++) {
    running += onset[i];
    if (i >= radius * 2 + 1) running -= onset[i - radius * 2 - 1];
    smooth[i] = Math.max(0, onset[i] - running / Math.min(i + 1, radius * 2 + 1));
  }
  const minLag = Math.max(2, Math.round(60 / MAX_BPM / FRAME_SECONDS));
  const maxLag = Math.min(frames - 2, Math.round(60 / MIN_BPM / FRAME_SECONDS));
  if (maxLag <= minLag) return { bpm: null, beatSeconds: null, phaseSeconds: null };
  let bestLag = minLag;
  let best = -Infinity;
  let sum = 0;
  let count = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let score = 0;
    for (let i = 0; i + lag < frames; i++) score += smooth[i] * smooth[i + lag];
    score /= frames - lag;
    sum += score;
    count += 1;
    if (score > best) {
      best = score;
      bestLag = lag;
    }
  }
  const mean = sum / Math.max(1, count);
  if (!(best > mean * 1.15) || best <= 0) return { bpm: null, beatSeconds: null, phaseSeconds: null };
  let bpm = 60 / (bestLag * FRAME_SECONDS);
  while (bpm < 75) bpm *= 2;
  while (bpm > 165) bpm /= 2;
  const beatSeconds = 60 / bpm;
  // 用起音强度对齐拍点相位：同一首曲子里所有 loop 窗口共用这个相位
  const period = beatSeconds / FRAME_SECONDS;
  const steps = Math.max(1, Math.round(period));
  let phase = 0;
  let bestPhase = -Infinity;
  for (let offset = 0; offset < steps; offset++) {
    let score = 0;
    for (let t = offset; t < frames; t += period) {
      const center = Math.round(t);
      let local = 0;
      for (let k = -1; k <= 1; k++) {
        const idx = center + k;
        if (idx >= 0 && idx < frames) local = Math.max(local, smooth[idx]);
      }
      score += local;
    }
    if (score > bestPhase) {
      bestPhase = score;
      phase = offset;
    }
  }
  return { bpm: Math.round(bpm * 10) / 10, beatSeconds, phaseSeconds: phase * FRAME_SECONDS };
}

/* ──────────────────────── 段落边界 ──────────────────────── */

function noveltyCurve(grid: Grid, matrix: Float32Array): Float32Array {
  const n = grid.count;
  const novelty = new Float32Array(n);
  const half = 4;
  const sigma = 2;
  const kernel: number[] = [];
  let norm = 0;
  for (let a = -half; a <= half; a++) {
    for (let b = -half; b <= half; b++) {
      const k = Math.sign(a) * Math.sign(b) * Math.exp(-(a * a + b * b) / (2 * sigma * sigma));
      kernel.push(k);
      norm += Math.abs(k);
    }
  }
  for (let i = half; i < n - half; i++) {
    let sum = 0;
    let idx = 0;
    for (let a = -half; a <= half; a++) {
      for (let b = -half; b <= half; b++) {
        sum += kernel[idx++] * matrix[(i + a) * n + (i + b)];
      }
    }
    novelty[i] = sum / norm;
  }
  return novelty;
}

function pickPeaks(curve: Float32Array, minGapBins: number): number[] {
  const values = Array.from(curve);
  const mean = values.reduce((s, v) => s + v, 0) / Math.max(1, values.length);
  const std = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, values.length)) || 1e-9;
  const threshold = mean + std * 0.55;
  const peaks: number[] = [];
  for (let i = 1; i < curve.length - 1; i++) {
    if (curve[i] < threshold) continue;
    let isMax = true;
    for (let j = Math.max(0, i - minGapBins); j <= Math.min(curve.length - 1, i + minGapBins); j++) {
      if (curve[j] > curve[i]) {
        isMax = false;
        break;
      }
    }
    if (isMax) peaks.push(i);
  }
  return peaks;
}

interface RawSection {
  start: number;
  end: number;
  from: number;
  to: number;
  energy: number;
}

/**
 * novelty 峰值常常比真实换段点早半秒到两秒（棋盘核提前看到变化）。
 * 在峰值附近用「前后各 1 秒平均特征的差异」重新定位，能贴回鼓点/和弦切换处。
 */
function refineBoundary(grid: Grid, bin: number): number {
  const half = Math.max(1, Math.round(1 / grid.hop));
  const radius = Math.max(2, Math.round(2 / grid.hop));
  const from = Math.max(half, bin - radius);
  const to = Math.min(grid.count - half, bin + radius);
  let best = bin;
  let bestScore = -Infinity;
  for (let c = from; c <= to; c++) {
    const before = meanVector(grid.vectors, grid.dim, c - half, c);
    const after = meanVector(grid.vectors, grid.dim, c, c + half);
    const score = 1 - cosine(before, after);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

function buildSections(grid: Grid, novelty: Float32Array, minSeconds: number, duration: number): RawSection[] {
  const minGapBins = Math.max(2, Math.round(3 / grid.hop));
  const peaks = pickPeaks(novelty, minGapBins);
  const refined: number[] = [];
  const minGap = Math.max(2, Math.round(minSeconds / grid.hop));
  for (const peak of peaks.map((p) => refineBoundary(grid, p)).sort((a, b) => a - b)) {
    if (peak <= 0 || peak >= grid.count - 1) continue;
    if (refined.length && peak - refined[refined.length - 1] < minGap) {
      const prev = refined[refined.length - 1];
      refined[refined.length - 1] = novelty[peak] > novelty[prev] ? peak : prev;
    } else {
      refined.push(peak);
    }
  }
  const boundaries = [0, ...refined, grid.count - 1];
  const unique = Array.from(new Set(boundaries)).sort((a, b) => a - b);
  const sections: RawSection[] = [];
  let maxRms = 1e-9;
  for (const bin of unique) maxRms = Math.max(maxRms, grid.rms[Math.min(grid.count - 1, bin)]);
  for (let i = 0; i < unique.length - 1; i++) {
    const from = unique[i];
    const to = unique[i + 1];
    if (to <= from) continue;
    let rms = 0;
    for (let b = from; b < to; b++) rms += grid.rms[b];
    rms /= to - from;
    sections.push({
      start: from * grid.hop,
      end: Math.min(duration, to * grid.hop),
      from,
      to,
      energy: rms / maxRms,
    });
  }
  if (!sections.length) {
    sections.push({ start: 0, end: duration, from: 0, to: grid.count - 1, energy: 1 });
  }

  // 太短的段落并进更相似的邻居（而不是直接吞掉，避免边界漂移太多）
  let merged = true;
  while (merged && sections.length > 1) {
    merged = false;
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      if (s.end - s.start >= minSeconds) continue;
      const prev = sections[i - 1];
      const next = sections[i + 1];
      if (!prev && !next) break;
      const energyDiff = (o?: RawSection) => (o ? Math.abs(o.energy - s.energy) : Infinity);
      if (energyDiff(prev) <= energyDiff(next) && prev) {
        prev.end = s.end;
        prev.to = s.to;
        prev.energy = (prev.energy + s.energy) / 2;
      } else if (next) {
        next.start = s.start;
        next.from = s.from;
        next.energy = (next.energy + s.energy) / 2;
      }
      sections.splice(i, 1);
      merged = true;
      break;
    }
  }
  return sections;
}

/* ──────────────────────── 聚类与命名 ──────────────────────── */

interface SectionCluster {
  id: number;
  members: number[];
  energy: number;
  first: number;
}

function clusterSections(vectors: Float32Array[], energy: number[], threshold: number): { clusterOf: number[]; clusters: SectionCluster[] } {
  const parent = vectors.map((_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const pairs: { a: number; b: number; sim: number }[] = [];
  for (let a = 0; a < vectors.length; a++) {
    for (let b = a + 1; b < vectors.length; b++) {
      const e = Math.min(energy[a], energy[b]) / Math.max(1e-6, Math.max(energy[a], energy[b]));
      const sim = cosine(vectors[a], vectors[b]) * (0.85 + 0.15 * e);
      pairs.push({ a, b, sim });
    }
  }
  pairs.sort((x, y) => y.sim - x.sim);
  for (const p of pairs) {
    if (p.sim < threshold) break;
    const ra = find(p.a);
    const rb = find(p.b);
    if (ra !== rb) parent[rb] = ra;
  }
  const byRoot = new Map<number, number[]>();
  for (let i = 0; i < vectors.length; i++) {
    const r = find(i);
    const list = byRoot.get(r) ?? [];
    list.push(i);
    byRoot.set(r, list);
  }
  const clusterOf = new Array<number>(vectors.length).fill(0);
  const clusters: SectionCluster[] = [];
  let id = 0;
  for (const members of byRoot.values()) {
    members.sort((a, b) => a - b);
    const cluster: SectionCluster = {
      id,
      members,
      energy: members.reduce((s, i) => s + energy[i], 0) / members.length,
      first: members[0],
    };
    for (const m of members) clusterOf[m] = id;
    clusters.push(cluster);
    id += 1;
  }
  clusters.sort((a, b) => a.first - b.first);
  return { clusterOf, clusters };
}

/** 相邻且同簇的段落合并：一首歌里副歌内部常有 4/8 小节循环，不合并会被切成一堆副歌 */
function mergeAdjacent(sections: RawSection[], clusterOf: number[]): { sections: RawSection[]; clusterOf: number[] } {
  const out: RawSection[] = [];
  const ids: number[] = [];
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const last = out[out.length - 1];
    if (last && ids[ids.length - 1] === clusterOf[i] && section.start - last.end < 1.5) {
      const lastDur = Math.max(0.1, last.end - last.start);
      const dur = Math.max(0.1, section.end - section.start);
      last.energy = (last.energy * lastDur + section.energy * dur) / (lastDur + dur);
      last.end = section.end;
      last.to = section.to;
    } else {
      out.push({ ...section });
      ids.push(clusterOf[i]);
    }
  }
  return { sections: out, clusterOf: ids };
}

function rebuildClusters(sections: RawSection[], clusterOf: number[]): SectionCluster[] {
  const map = new Map<number, number[]>();
  clusterOf.forEach((id, index) => {
    const list = map.get(id) ?? [];
    list.push(index);
    map.set(id, list);
  });
  const clusters: SectionCluster[] = [];
  for (const [id, members] of map) {
    clusters.push({
      id,
      members,
      energy: members.reduce((sum, i) => sum + sections[i].energy, 0) / members.length,
      first: members[0],
    });
  }
  return clusters;
}

function assignLabels(
  sections: RawSection[],
  clusters: SectionCluster[],
  clusterOf: number[],
): MusicSection[] {
  const repeated = clusters.filter((c) => c.members.length >= 2);
  const chorus = (repeated.length ? repeated : clusters).slice().sort((a, b) => b.energy - a.energy)[0];
  // 除副歌外，重复出现的簇都按主歌处理（预副歌、post-chorus 归到主歌里，不硬造标签）
  const labels: (SectionLabel | null)[] = sections.map((_, i) => {
    const c = clusterOf[i];
    if (chorus && c === chorus.id) return "chorus";
    if (repeated.some((g) => g.id === c)) return "verse";
    return null;
  });

  if (labels.length) {
    // 首尾段响度明显低于主体时，优先当引子 / 尾奏；否则保留聚类结果（例如冷开场直接副歌）
    const body = sections.slice(1, -1).map((s) => s.energy).sort((a, b) => a - b);
    const median = body.length ? body[Math.floor(body.length / 2)] : 0;
    if (labels[0] === null || (labels[0] !== "chorus" && sections[0].energy < median * 0.85)) {
      labels[0] = "intro";
    }
    const last = labels.length - 1;
    if (last > 0 && (labels[last] === null || (labels[last] !== "chorus" && sections[last].energy < median * 0.85))) {
      labels[last] = "outro";
    }
  }

  const chorusIdx = labels.map((l, i) => (l === "chorus" ? i : -1)).filter((i) => i >= 0);
  const pending = labels.map((l, i) => (l === null ? i : -1)).filter((i) => i >= 0);
  const bridgeCandidate: number[] = [];
  const chorusEnergy = chorus?.energy ?? Math.max(...sections.map((s) => s.energy), 0.001);
  for (const i of pending) {
    const prev = labels[i - 1];
    const next = labels[i + 1];
    // 主歌 → 副歌 之间的单次段落多半是预副歌，归主歌
    if (prev === "verse" && next === "chorus") {
      labels[i] = "verse";
      continue;
    }
    // 响度接近副歌的单次段落通常是换了编曲的主歌，不硬标成间奏
    if (sections[i].energy >= chorusEnergy * 0.7) {
      labels[i] = "verse";
      continue;
    }
    const before = chorusIdx.filter((c) => c < i).pop();
    const after = chorusIdx.find((c) => c > i);
    // 被两遍副歌夹住、且前面已经唱过至少两遍副歌的，是桥段候选
    if (before !== undefined && after !== undefined && chorusIdx.filter((c) => c < i).length >= 2) {
      bridgeCandidate.push(i);
      continue;
    }
    // 只有紧跟在副歌后面的收尾段才叫间奏，其余低频段老实标「段落」，不硬凑标签
    labels[i] = prev === "chorus" ? "interlude" : "section";
  }
  // 桥段通常是整曲最「收」的那一段，候选里响度最低的算桥段，其余按间奏
  if (bridgeCandidate.length) {
    const bridge = bridgeCandidate.slice().sort((a, b) => sections[a].energy - sections[b].energy)[0];
    for (const i of bridgeCandidate) labels[i] = i === bridge ? "bridge" : "interlude";
  }

  const counters = new Map<SectionLabel, number>();
  return sections.map((s, i) => {
    const label = (labels[i] ?? "section") as SectionLabel;
    const numbered = label === "verse" || label === "chorus" || label === "interlude" || label === "bridge" || label === "section";
    let number: number | undefined;
    if (numbered) {
      const n = (counters.get(label) ?? 0) + 1;
      counters.set(label, n);
      number = n;
    }
    return { start: s.start, end: s.end, label, number, energy: s.energy, cluster: clusterOf[i] };
  });
}

/* ──────────────────────── Loop 检测 ──────────────────────── */

interface BarGrid {
  count: number;
  barSeconds: number;
  phase: number;
  vectors: Float32Array[];
}

/**
 * 按小节取平均特征。loop 的语义是「几小节反复」，所以比较单位是小节而不是固定秒数。
 * 这里色度权重 0.75、音色 0.25：同一段和弦进行换了唱法/配器时仍能对上。
 */
function buildBarGrid(grid: Grid, phase: number, barSeconds: number, duration: number): BarGrid {
  const vectors: Float32Array[] = [];
  const start = Math.max(0, phase);
  for (let t = start; t + barSeconds <= duration + 0.05; t += barSeconds) {
    const from = Math.floor(t / grid.hop);
    const to = Math.min(grid.count, Math.ceil((t + barSeconds) / grid.hop));
    if (to <= from) continue;
    const chroma = new Float32Array(12);
    const mel = new Float32Array(MEL_BANDS);
    for (let b = from; b < to; b++) {
      for (let c = 0; c < 12; c++) chroma[c] += grid.vectors[b * grid.dim + c];
      for (let m = 0; m < MEL_BANDS; m++) mel[m] += grid.vectors[b * grid.dim + 12 + m];
    }
    const vec = new Float32Array(13 + MEL_BANDS);
    let norm = 0;
    for (let c = 0; c < 12; c++) {
      vec[c] = (chroma[c] / (to - from)) * 0.75;
      norm += vec[c] * vec[c];
    }
    for (let m = 0; m < MEL_BANDS; m++) {
      vec[12 + m] = (mel[m] / (to - from)) * 0.25;
      norm += vec[12 + m] * vec[12 + m];
    }
    // 响度也参与：安静段与副歌即使在同一个和弦上，也不该被当成同一个 loop
    let loudness = 0;
    for (let b = from; b < to; b++) loudness += grid.vectors[b * grid.dim + 12 + MEL_BANDS];
    vec[12 + MEL_BANDS] = (loudness / (to - from)) * 0.45;
    norm += vec[12 + MEL_BANDS] * vec[12 + MEL_BANDS];
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;
    vectors.push(vec);
  }
  return { count: vectors.length, barSeconds, phase: start, vectors };
}

function windowSimilarity(bar: BarGrid, a: number, b: number, length: number): number {
  let sum = 0;
  for (let k = 0; k < length; k++) sum += cosine(bar.vectors[a + k], bar.vectors[b + k]);
  return sum / length;
}

interface LoopCandidate {
  start: number;
  end: number;
  bars: number;
  score: number;
}

/**
 * 找「同一个 p 小节周期在连续重复」的最大区间。
 * 与「任意两段相似」相比，这种做法更贴近音乐里的 loop：一段伴奏反复多少遍，
 * 而不是把同一段副歌的若干个 8 小节错位窗口都当成不同的 loop。
 */
function findPeriodicRegions(bar: BarGrid, minBars: number): LoopCandidate[] {
  const regions: LoopCandidate[] = [];
  for (const period of [8, 4, 2, 1]) {
    if (period < minBars || bar.count < period * 2) continue;
    const matches = new Uint8Array(bar.count);
    for (let i = 0; i + 2 * period <= bar.count; i++) {
      matches[i] = windowSimilarity(bar, i, i + period, period) >= 0.9 ? 1 : 0;
    }
    let i = 0;
    const lastStart = bar.count - 2 * period;
    while (i <= lastStart) {
      if (!matches[i]) {
        i += 1;
        continue;
      }
      const start = i;
      let score = 0;
      let matched = 0;
      while (i <= lastStart && matches[i]) {
        score += windowSimilarity(bar, i, i + period, period);
        matched += 1;
        i += 1;
      }
      const end = i - 1 + 2 * period;
      if (matched >= 1 && end - start >= period * 2) {
        regions.push({ start, end, bars: period, score: score / matched });
      }
    }
  }
  return regions;
}

function pickLoops(
  grid: Grid,
  phase: number | null,
  barSeconds: number | null,
  duration: number,
  minLoopSeconds: number,
  maxGroups: number,
  sections: { start: number; end: number }[],
): LoopGroup[] {
  if (phase === null || !barSeconds || barSeconds <= 0) return [];
  const bar = buildBarGrid(grid, phase, barSeconds, duration);
  const minBars = Math.max(2, Math.ceil(minLoopSeconds / barSeconds));
  const regions = findPeriodicRegions(bar, minBars)
    .map((r) => ({ ...r, seconds: (r.end - r.start) * barSeconds }))
    .sort((a, b) => b.bars * (b.end - b.start) - a.bars * (a.end - a.start) || b.score - a.score);

  const accepted: typeof regions = [];
  for (const region of regions) {
    // 4 小节周期与它内部 2 小节周期会落在同一段上，保留更长周期
    const duplicate = accepted.some((a) => {
      const overlap = Math.min(a.end, region.end) - Math.max(a.start, region.start);
      return overlap >= (region.end - region.start) * 0.75;
    });
    if (duplicate) continue;
    accepted.push(region);
    if (accepted.length >= maxGroups) break;
  }

  const loops = accepted.map((region): LoopGroup | null => {
    let start = bar.phase + region.start * barSeconds;
    let end = Math.min(duration, bar.phase + region.end * barSeconds);
    // 时间线剪辑上 loop 跨段落没有意义，裁剪到最近的段落边界
    const holder = sections.find((s) => start >= s.start - 1 && start < s.end);
    if (holder) {
      start = Math.max(start, holder.start);
      end = Math.min(end, holder.end);
    }
    if (end - start < barSeconds * region.bars * 1.5) return null;
    return {
      name: "",
      start,
      end,
      bars: region.bars,
      repeats: Math.round((region.end - region.start) / region.bars),
      kind: "phrase" as const,
      occurrences: [{ start, end }],
    };
  });

  const result = loops.filter((loop): loop is LoopGroup => loop !== null);
  result.sort((a, b) => a.start - b.start);
  result.forEach((loop, i) => {
    loop.name = `Loop ${String.fromCharCode(65 + (i % 26))}`;
  });
  return result;
}

/** 重复出现的整段材料（副歌 3 遍、主歌 2 遍）本身就是最实用的 loop 段 */
function buildSectionLoops(
  sections: MusicSection[],
  clusters: SectionCluster[],
  barSeconds: number | null,
  maxGroups: number,
): LoopGroup[] {
  const groups = clusters
    .map((c) => ({
      ...c,
      members: c.members.filter((i) => sections[i].label !== "intro" && sections[i].label !== "outro"),
    }))
    .filter((c) => c.members.length >= 2)
    .sort((a, b) => a.first - b.first)
    .slice(0, maxGroups);
  return groups.map((g, index) => {
    const occurrences = g.members.map((i) => ({ start: sections[i].start, end: sections[i].end }));
    const bars = barSeconds ? Math.max(1, Math.round((occurrences[0].end - occurrences[0].start) / barSeconds)) : null;
    return {
      name: `Loop ${String.fromCharCode(65 + (index % 26))}`,
      start: occurrences[0].start,
      end: occurrences[0].end,
      bars,
      repeats: occurrences.length,
      kind: "section" as const,
      occurrences,
    };
  });
}

export interface AcousticWindow {
  start: number;
  end: number;
  rmsDb: number;
  /** 每秒起音数，描述节奏密度 */
  onsetRate: number;
  /** 频谱重心（Hz），描述明亮度 */
  brightness: number;
  /** 12 个音级能量，已归一化 */
  chroma: number[];
  /** 与相隔至少 8 秒的窗口的最高相似度，0..1 */
  repetition: number;
  /** 与上一个窗口的差异，0..1 */
  change: number;
}

const PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

/** 从（分离后的）伴奏里量出节奏、亮度、和弦倾向与重复度，交给大模型判断结构 */
export function analyseAcousticWindows(
  samples: Float32Array,
  sampleRate: number,
  windowSeconds = 4,
): AcousticWindow[] {
  const mono = sampleRate === ANALYSIS_RATE ? samples : resampleLinear(samples, sampleRate, ANALYSIS_RATE);
  if (mono.length < ANALYSIS_RATE) return [];
  const features = extractFeatures(mono, ANALYSIS_RATE);
  const framesPerWindow = Math.max(1, Math.round(windowSeconds / FRAME_SECONDS));
  const count = Math.max(1, Math.ceil(features.frames / framesPerWindow));
  const vectors: Float32Array[] = [];
  const raw: Omit<AcousticWindow, "repetition" | "change">[] = [];
  for (let index = 0; index < count; index++) {
    const from = index * framesPerWindow;
    const to = Math.min(features.frames, from + framesPerWindow);
    if (to <= from) continue;
    let rmsSum = 0;
    let centroidSum = 0;
    let onsetSum = 0;
    let onsetPeaks = 0;
    const chroma = new Array(12).fill(0);
    const vector = new Float32Array(features.dim);
    for (let f = from; f < to; f++) {
      rmsSum += features.rms[f];
      centroidSum += features.centroid[f];
      onsetSum += features.onset[f];
      for (let c = 0; c < 12; c++) chroma[c] += features.vectors[f * features.dim + c];
      for (let d = 0; d < features.dim; d++) vector[d] += features.vectors[f * features.dim + d];
    }
    const frames = to - from;
    const meanOnset = onsetSum / frames;
    for (let f = from; f < to; f++) {
      const previous = f > from ? features.onset[f - 1] : 0;
      const next = f < to - 1 ? features.onset[f + 1] : 0;
      if (features.onset[f] > meanOnset * 1.5 && features.onset[f] >= previous && features.onset[f] >= next) onsetPeaks += 1;
    }
    let chromaNorm = 0;
    for (let c = 0; c < 12; c++) {
      chroma[c] /= frames;
      chromaNorm += chroma[c] * chroma[c];
    }
    chromaNorm = Math.sqrt(chromaNorm) || 1;
    for (let c = 0; c < 12; c++) chroma[c] /= chromaNorm;
    let vectorNorm = 0;
    for (let d = 0; d < features.dim; d++) {
      vector[d] /= frames;
      vectorNorm += vector[d] * vector[d];
    }
    vectorNorm = Math.sqrt(vectorNorm) || 1;
    for (let d = 0; d < features.dim; d++) vector[d] /= vectorNorm;
    vectors.push(vector);
    const seconds = (to - from) * FRAME_SECONDS;
    raw.push({
      start: (index * framesPerWindow) * FRAME_SECONDS,
      end: Math.min(features.frames * FRAME_SECONDS, (index * framesPerWindow + frames) * FRAME_SECONDS),
      rmsDb: 20 * Math.log10(rmsSum / frames + 1e-6),
      onsetRate: seconds > 0 ? onsetPeaks / seconds : 0,
      brightness: centroidSum / frames,
      chroma,
    });
  }
  return raw.map((window, index) => {
    let repetition = 0;
    for (let other = 0; other < vectors.length; other++) {
      if (Math.abs(other - index) * windowSeconds < 8) continue;
      repetition = Math.max(repetition, cosine(vectors[index], vectors[other]));
    }
    const previous = index > 0 ? cosine(vectors[index], vectors[index - 1]) : 1;
    return {
      ...window,
      repetition,
      change: 1 - Math.max(0, Math.min(1, previous)),
    };
  });
}

/** 取窗口里最突出的几个音级，例如 "C,E,G" */
export function chordHint(chroma: number[], limit = 3): string {
  return chroma
    .map((value, index) => ({ value, name: PITCH_NAMES[index] }))
    .sort((a, b) => b.value - a.value)
    .slice(0, limit)
    .map((item) => item.name)
    .join(",");
}

/** 只要速度和拍长：结构判断交给大模型，本地只负责量出速度 */
export function estimateTempo(
  samples: Float32Array,
  sampleRate: number,
): { bpm: number | null; barSeconds: number | null } {
  const mono = sampleRate === ANALYSIS_RATE ? samples : resampleLinear(samples, sampleRate, ANALYSIS_RATE);
  if (mono.length < ANALYSIS_RATE) return { bpm: null, barSeconds: null };
  const beat = estimateBeat(extractFeatures(mono, ANALYSIS_RATE));
  return { bpm: beat.bpm, barSeconds: beat.beatSeconds ? beat.beatSeconds * 4 : null };
}

/* ──────────────────────── 主入口 ──────────────────────── */

export function analyzeMusic(samples: Float32Array, sampleRate: number, options: MusicAnalysisOptions = {}): MusicMapResult {
  const minSection = options.minSectionSeconds ?? 6;
  const sectionSimilarity = options.sectionSimilarity ?? 0.86;
  const minLoop = options.minLoopSeconds ?? 3;
  const maxLoops = options.maxLoopGroups ?? 6;
  const duration = samples.length / sampleRate;

  // 统一重采样到 22.05kHz：调用方可能已经做过，这里兜底一次
  const mono = sampleRate === ANALYSIS_RATE ? samples : resampleLinear(samples, sampleRate, ANALYSIS_RATE);
  const features = extractFeatures(mono, ANALYSIS_RATE);
  const beat = estimateBeat(features);

  const noveltyGrid = buildGrid(features, 0.5);
  const noveltyMatrix = similarityMatrix(noveltyGrid);
  const novelty = noveltyCurve(noveltyGrid, noveltyMatrix);
  const rawSections = buildSections(noveltyGrid, novelty, minSection, duration);

  const sectionVectors: Float32Array[] = [];
  const energies: number[] = [];
  for (const s of rawSections) {
    sectionVectors.push(meanVector(noveltyGrid.vectors, noveltyGrid.dim, s.from, s.to));
    energies.push(s.energy);
  }
  const { clusterOf } = clusterSections(sectionVectors, energies, sectionSimilarity);
  const merged = mergeAdjacent(rawSections, clusterOf);
  const clusters = rebuildClusters(merged.sections, merged.clusterOf);
  const sections = assignLabels(merged.sections, clusters, merged.clusterOf);

  const loopGrid = buildGrid(features, Math.max(0.25, duration / 1600));
  const barSeconds = beat.beatSeconds ? beat.beatSeconds * 4 : null;
  const sectionLoops = buildSectionLoops(sections, clusters, barSeconds, Math.min(3, maxLoops));
  const phraseLoops = pickLoops(loopGrid, beat.phaseSeconds, barSeconds, duration, minLoop, maxLoops, sections);
  const loops: LoopGroup[] = [...sectionLoops];
  for (const loop of phraseLoops) {
    if (loops.length >= maxLoops) break;
    const covered = loops.some((existing) =>
      existing.occurrences.some((o) => {
        const hit = Math.min(o.end, loop.end) - Math.max(o.start, loop.start);
        return hit > (loop.end - loop.start) * 0.5;
      }),
    );
    if (!covered) loops.push(loop);
  }
  loops.sort((a, b) => a.start - b.start);
  loops.forEach((loop, index) => {
    loop.name = `Loop ${String.fromCharCode(65 + (index % 26))}`;
  });

  return {
    duration,
    bpm: beat.bpm,
    barSeconds: beat.beatSeconds ? beat.beatSeconds * 4 : null,
    sections,
    loops,
  };
}

/** 与 record.ts 的同名函数一致，但放在这里避免分析模块依赖录音 */
function resampleLinear(samples: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || samples.length === 0) return samples;
  const ratio = srcRate / dstRate;
  const out = new Float32Array(Math.max(1, Math.floor(samples.length / ratio)));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const frac = pos - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

/* ──────────────────────── 输出到时间线 ──────────────────────── */

export interface ClipMapping {
  /** 片段左缘在时间线上的绝对帧 */
  clipStartFrame: number;
  clipEndFrame: number;
  /** 片段在源文件中的入点（秒） */
  sourceIn: number;
  /** 时间线帧率 */
  fps: number;
  /** 时间线起点帧（SRT 时间相对它计算） */
  timelineStartFrame: number;
}

export function sectionText(section: MusicSection, barSeconds: number | null): string {
  const base = SECTION_TEXT[section.label] ?? "段落";
  const name = section.number ? `${base} ${section.number}` : base;
  const bars = barSeconds ? Math.max(1, Math.round((section.end - section.start) / barSeconds)) : 0;
  return bars >= 1 ? `${name} · ${bars} 小节` : name;
}

function fmtSrt(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const rest = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(rest).padStart(3, "0")}`;
}

export interface SectionCaption {
  start: number;
  end: number;
  text: string;
}

export function buildSectionSrt(
  map: MusicMapResult,
  clip: ClipMapping,
): { srt: string; captions: SectionCaption[]; firstFrame: number | null } {
  const captions: SectionCaption[] = [];
  const startSec = clip.clipStartFrame / clip.fps;
  const endSec = clip.clipEndFrame / clip.fps;
  const timelineStartSec = clip.timelineStartFrame / clip.fps;
  for (const section of map.sections) {
    const absStart = startSec + (section.start - clip.sourceIn);
    const absEnd = startSec + (section.end - clip.sourceIn);
    const from = Math.max(startSec, absStart);
    const to = Math.min(endSec, absEnd);
    if (to - from < 0.5) continue;
    const text = sectionText(section, map.barSeconds);
    const last = captions[captions.length - 1];
    if (last && text === last.text && from - last.end < 0.5) {
      last.end = to;
      continue;
    }
    captions.push({ start: from - timelineStartSec, end: to - timelineStartSec, text });
  }
  const srt = captions
    .map((c, i) => `${i + 1}\n${fmtSrt(c.start)} --> ${fmtSrt(c.end)}\n${c.text}\n`)
    .join("\n");
  const firstFrame = captions.length
    ? clip.timelineStartFrame + Math.round(captions[0].start * clip.fps)
    : null;
  return { srt, captions, firstFrame };
}

export interface MusicMarker {
  frame: number;
  duration: number;
  name: string;
  note: string;
}

export function buildLoopMarkers(map: MusicMapResult, clip: ClipMapping): MusicMarker[] {
  const startSec = clip.clipStartFrame / clip.fps;
  const endSec = clip.clipEndFrame / clip.fps;
  const markers: MusicMarker[] = [];
  for (const loop of map.loops) {
    loop.occurrences.forEach((occurrence, index) => {
      const absStart = startSec + (occurrence.start - clip.sourceIn);
      const absEnd = startSec + (occurrence.end - clip.sourceIn);
      const from = Math.max(startSec, absStart);
      const to = Math.min(endSec, absEnd);
      if (to - from < 1) return;
      const frame = Math.round(from * clip.fps);
      const duration = Math.max(1, Math.round((to - from) * clip.fps));
      const bars = loop.bars ? `${loop.bars} 小节 · ` : "";
      const repeat = loop.kind === "section" ? `出现 ${loop.repeats ?? 1} 次 · ` : loop.repeats ? `×${loop.repeats} · ` : "";
      markers.push({
        frame,
        duration,
        name: `${loop.name}${loop.occurrences.length > 1 ? ` ${index + 1}/${loop.occurrences.length}` : ""}`,
        note: `${bars}${repeat}${(to - from).toFixed(1)}s`,
      });
    });
  }
  return markers.sort((a, b) => a.frame - b.frame);
}

/** loop 段另存一份 SRT：Resolve 脚本只能写一条字幕轨，需要第二条轨道时可以手动导入 */
export function buildLoopSrt(map: MusicMapResult, clip: ClipMapping): { srt: string; count: number } {
  const startSec = clip.clipStartFrame / clip.fps;
  const endSec = clip.clipEndFrame / clip.fps;
  const timelineStartSec = clip.timelineStartFrame / clip.fps;
  const entries: SectionCaption[] = [];
  for (const loop of map.loops) {
    for (const occurrence of loop.occurrences) {
      const from = Math.max(startSec, startSec + (occurrence.start - clip.sourceIn));
      const to = Math.min(endSec, startSec + (occurrence.end - clip.sourceIn));
      if (to - from < 0.5) continue;
      const bars = loop.bars ? `${loop.bars} 小节` : "";
      const text = [loop.name, bars, loop.kind === "section" && loop.repeats ? `出现 ${loop.repeats} 次` : ""]
        .filter(Boolean)
        .join(" · ");
      entries.push({ start: from - timelineStartSec, end: to - timelineStartSec, text });
    }
  }
  entries.sort((a, b) => a.start - b.start);
  const srt = entries.map((c, i) => `${i + 1}\n${fmtSrt(c.start)} --> ${fmtSrt(c.end)}\n${c.text}\n`).join("\n");
  return { srt, count: entries.length };
}

/** 给结果卡片用的一行摘要，例如「副歌 2 · 01:12」 */
export function describeSections(map: MusicMapResult, offsetSeconds = 0, limit = 12): string[] {
  return map.sections.slice(0, limit).map((section) => {
    const from = section.start + offsetSeconds;
    const to = section.end + offsetSeconds;
    const fmt = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
    return `${SECTION_TEXT[section.label]}${section.number ? ` ${section.number}` : ""}  ${fmt(from)}–${fmt(to)}`;
  });
}
