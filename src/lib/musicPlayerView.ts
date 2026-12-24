import type { LoopMode } from "./player";

export const DEFAULT_PLAYER_VOLUME = 0.85;

/** 没存过音量时 getItem 返回 null，而 Number(null) 是 0，直接转换会让首次打开的播放器没有声音。 */
export function parseSavedVolume(raw: string | null): number {
  if (raw == null || !raw.trim()) return DEFAULT_PLAYER_VOLUME;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : DEFAULT_PLAYER_VOLUME;
}

export const LOOP_LABELS: Record<LoopMode, string> = { none: "放完停止", list: "列表循环", one: "单曲循环" };

export function nextLoop(mode: LoopMode, hasPlaylist: boolean): LoopMode {
  if (mode === "one") return "none";
  return mode === "none" && hasPlaylist ? "list" : "one";
}

const SECTION_NAMES: [RegExp, string][] = [
  [/^(pre[\s_-]*chorus)\b/i, "预副歌"],
  [/^(post[\s_-]*chorus)\b/i, "后副歌"],
  [/^(final[\s_-]*chorus)\b/i, "末段副歌"],
  [/^chorus\b/i, "副歌"],
  [/^verse\b/i, "主歌"],
  [/^bridge\b/i, "桥段"],
  [/^intro\b/i, "前奏"],
  [/^outro\b/i, "尾奏"],
  [/^(interlude|instrumental|inst|break|solo)\b/i, "间奏"],
  [/^hook\b/i, "记忆点"],
];

/** 歌词段落标签的中文名；认不出的原样显示。 */
export function sectionLabel(raw: string): string {
  const text = raw.trim().replace(/^\[|\]$/g, "").trim();
  for (const [pattern, name] of SECTION_NAMES) {
    if (!pattern.test(text)) continue;
    const index = text.replace(pattern, "").match(/^\s*(\d+)\b/)?.[1];
    return index ? `${name} ${index}` : name;
  }
  return text;
}
