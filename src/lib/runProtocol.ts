export interface AudioTrack {
  name: string;
  base64: string;
}

export interface GenericRunResult {
  text?: string;
  json: unknown;
  tracks: AudioTrack[];
  sampleRate?: number;
  channels?: number;
  timing?: unknown;
  segments?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function looksLikeWavBase64(value: string): boolean {
  if (value.length < 8) return false;
  try {
    const head = atob(value.slice(0, 16));
    return head.startsWith("RIFF");
  } catch {
    return /^UklGR/.test(value);
  }
}

function collectTracks(value: unknown, fallbackName: string): AudioTrack[] {
  const rec = asRecord(value);
  if (!rec) return [];
  const tracks: AudioTrack[] = [];
  const audio = rec.audio;
  if (typeof audio === "string" && (audio.length > 32 || looksLikeWavBase64(audio))) {
    tracks.push({ name: fallbackName, base64: audio });
  }
  const named = rec.named_audio_outputs ?? rec.namedAudioOutputs;
  if (Array.isArray(named)) {
    for (const [index, value] of named.entries()) {
      const item = asRecord(value);
      if (typeof item?.audio !== "string" || !looksLikeWavBase64(item.audio)) continue;
      const id = String(item.id || `track_${index + 1}`).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
      const name = id.toLowerCase().endsWith(".wav") ? id : `${id}.wav`;
      tracks.push({ name, base64: item.audio });
    }
  }
  const namedRec = asRecord(named);
  if (namedRec) {
    for (const [name, data] of Object.entries(namedRec)) {
      if (typeof data === "string" && (data.length > 32 || looksLikeWavBase64(data))) {
        tracks.push({ name: name.endsWith(".wav") ? name : `${name}.wav`, base64: data });
      }
    }
  }
  const used = new Set<string>();
  return tracks.map((track) => {
    let name = track.name;
    let suffix = 2;
    while (used.has(name.toLowerCase())) name = `${track.name.replace(/\.wav$/i, "")}_${suffix++}.wav`;
    used.add(name.toLowerCase());
    return { ...track, name };
  });
}

export function parseGenericRun(json: unknown, fallbackAudioName = "audio.wav"): GenericRunResult {
  const rec = asRecord(json) ?? {};
  const tracks = collectTracks(json, fallbackAudioName);
  const text =
    typeof rec.text === "string"
      ? rec.text
      : typeof rec.transcript === "string"
        ? rec.transcript
        : undefined;
  return {
    text,
    json,
    tracks,
    sampleRate: typeof rec.sample_rate === "number" ? rec.sample_rate : typeof rec.sampleRate === "number" ? rec.sampleRate : undefined,
    channels: typeof rec.channels === "number" ? rec.channels : undefined,
    timing: rec.timing,
    segments: rec.segments,
  };
}

export function looksLikeAudioJson(json: unknown): boolean {
  return parseGenericRun(json).tracks.length > 0;
}

export function buildGenericRunBody(input: {
  model: string;
  text?: string;
  audio?: string;
  options?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const body: Record<string, unknown> = { model: input.model };
  if (input.text != null && input.text !== "") body.text = input.text;
  if (input.audio) body.audio = input.audio;
  if (input.extra) Object.assign(body, input.extra);
  if (input.options) {
    const options: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input.options)) {
      if (value === undefined || value === "" || value === null) continue;
      options[key] = value;
    }
    if (Object.keys(options).length) body.options = options;
  }
  return body;
}

export { looksLikeWavBase64 };
