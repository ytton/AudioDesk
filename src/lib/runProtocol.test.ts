import { describe, expect, it } from "vitest";
import { buildGenericRunBody, parseGenericRun } from "./runProtocol";

describe("generic run protocol", () => {
  it("sends top-level text, not input", () => {
    const body = buildGenericRunBody({
      model: "ace_step_turbo_q8_0",
      text: "安静的钢琴",
      options: { lyrics: "la", seed: 3, duration_sec: 8, empty: "" },
    });
    expect(body.input).toBeUndefined();
    expect(body.text).toBe("安静的钢琴");
    expect(body.model).toBe("ace_step_turbo_q8_0");
    expect(body.options).toEqual({ lyrics: "la", seed: 3, duration_sec: 8 });
  });

  it("decodes JSON Base64 WAV and named tracks", () => {
    const wav = btoa("RIFF....WAVEfmt ");
    const parsed = parseGenericRun({
      audio: wav,
      sample_rate: 24000,
      channels: 1,
      timing: { wall_ms: 12 },
      named_audio_outputs: [
        { id: "vocals", audio: wav, sample_rate: 24000, channels: 1 },
        { id: "drums", audio: wav, sample_rate: 24000, channels: 1 },
      ],
    });
    expect(parsed.tracks.map((t) => t.name).sort()).toEqual(["audio.wav", "drums.wav", "vocals.wav"].sort());
    expect(parsed.sampleRate).toBe(24000);
  });

  it("does not treat a JSON error payload as WAV audio", () => {
    const parsed = parseGenericRun({
      error: { message: "Kokoro TTS run requires text_input" },
    });
    expect(parsed.tracks).toEqual([]);
  });
});
