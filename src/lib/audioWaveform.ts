export function sampleWaveform(samples: Float32Array, barCount = 80): number[] {
  if (!samples.length || barCount <= 0) return [];
  const bars = Math.max(1, Math.floor(barCount));
  const levels: number[] = [];
  for (let bar = 0; bar < bars; bar += 1) {
    const start = Math.floor((bar * samples.length) / bars);
    const end = Math.max(start + 1, Math.floor(((bar + 1) * samples.length) / bars));
    let sum = 0;
    for (let index = start; index < Math.min(end, samples.length); index += 1) {
      sum += samples[index] * samples[index];
    }
    levels.push(Math.sqrt(sum / Math.max(1, Math.min(end, samples.length) - start)));
  }
  const peak = Math.max(...levels, 0.01);
  return levels.map((level) => Math.max(level / peak, 0.05));
}
