import { describe, expect, it } from "vitest";
import { downmix, parseWav } from "./mediaAudio";

/** 造一个最小的 PCM16 WAV（单/双声道） */
function buildWav(channels: number[][], sampleRate: number): ArrayBuffer {
  const frames = channels[0].length;
  const channelCount = channels.length;
  const dataSize = frames * channelCount * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channelCount * 2, true);
  view.setUint16(32, channelCount * 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channelCount; channel++) {
      view.setInt16(offset, Math.round(channels[channel][frame] * 32767), true);
      offset += 2;
    }
  }
  return buffer;
}

describe("parseWav", () => {
  it("reads mono 16-bit pcm", () => {
    const wav = parseWav(buildWav([[0, 0.5, -0.5, 1]], 22050));
    expect(wav.sampleRate).toBe(22050);
    expect(wav.channels).toHaveLength(1);
    expect(wav.channels[0][1]).toBeCloseTo(0.5, 2);
    expect(wav.channels[0][2]).toBeCloseTo(-0.5, 2);
  });

  it("reads stereo and downmixes to mono", () => {
    const wav = parseWav(buildWav([[1, 0.5], [-1, 0.5]], 44100));
    expect(wav.channels).toHaveLength(2);
    const mono = downmix(wav.channels);
    expect(mono).toHaveLength(2);
    expect(mono[0]).toBeCloseTo(0, 3);
    expect(mono[1]).toBeCloseTo(0.5, 2);
  });

  it("rejects non-wav data", () => {
    expect(() => parseWav(new Uint8Array([1, 2, 3, 4]).buffer)).toThrow();
  });
});
