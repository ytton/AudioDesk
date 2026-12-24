export interface AudioTrack {
  name: string;
  base64?: string;
  /** 后端已经写好的音频文件（见 engineRun），有它就没有 base64。 */
  path?: string;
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

/** 音频字段：后端落盘后是 {file: 路径}，否则是 Base64 WAV。 */
function audioSource(value: unknown, loose = false): Pick<AudioTrack, "base64" | "path"> | null {
  const file = asRecord(value)?.file;
  if (typeof file === "string" && file) return { path: file };
  if (typeof value === "string" && ((loose && value.length > 32) || looksLikeWavBase64(value))) return { base64: value };
  return null;
}

/** 写进结果记录的 JSON：音频已经单独存成文件，记录里只留文件名。 */
function withoutAudioPaths(json: unknown): unknown {
  const rec = asRecord(json);
  if (!rec) return json;
  const strip = (value: unknown) => {
    const file = asRecord(value)?.file;
    return typeof file === "string" ? { file: file.split(/[\\/]/).pop() } : value;
  };
  const out: Record<string, unknown> = { ...rec };
  if ("audio" in out) out.audio = strip(out.audio);
  for (const key of ["named_audio_outputs", "namedAudioOutputs"]) {
    const named = out[key];
    if (Array.isArray(named)) out[key] = named.map((item) => (asRecord(item) ? { ...item, audio: strip(item.audio) } : item));
    else if (asRecord(named)) out[key] = Object.fromEntries(Object.entries(asRecord(named)!).map(([name, value]) => [name, strip(value)]));
  }
  return out;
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
  const audio = audioSource(rec.audio, true);
  if (audio) tracks.push({ name: fallbackName, ...audio });
  const named = rec.named_audio_outputs ?? rec.namedAudioOutputs;
  if (Array.isArray(named)) {
    for (const [index, value] of named.entries()) {
      const item = asRecord(value);
      const source = audioSource(item?.audio);
      if (!item || !source) continue;
      const id = String(item.id || `track_${index + 1}`).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
      const name = id.toLowerCase().endsWith(".wav") ? id : `${id}.wav`;
      tracks.push({ name, ...source });
    }
  }
  const namedRec = asRecord(named);
  if (namedRec) {
    for (const [name, data] of Object.entries(namedRec)) {
      const source = audioSource(data, true);
      if (source) tracks.push({ name: name.endsWith(".wav") ? name : `${name}.wav`, ...source });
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
    json: withoutAudioPaths(json),
    tracks,
    sampleRate: typeof rec.sample_rate === "number" ? rec.sample_rate : typeof rec.sampleRate === "number" ? rec.sampleRate : undefined,
    channels: typeof rec.channels === "number" ? rec.channels : undefined,
    timing: rec.timing,
    segments: rec.segments,
  };
}

/** 音轨转成待保存的文件条目。 */
export function trackFile(track: AudioTrack): { name: string; base64?: string; srcPath?: string } {
  return track.path ? { name: track.name, srcPath: track.path } : { name: track.name, base64: track.base64 };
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
