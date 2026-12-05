import type { CardTakeDraft, VoiceEntry, VoiceTake } from "./types";

/** 代表段（能被普通播放器直接播放的那一段）的固定语气名，与 Rust 侧一致。 */
export const PRIMARY_TONE = "平静";

/** 一张角色音色卡最多可一次收集的录音段数（支持多语种 × 多语气）。 */
export const MAX_CARD_TAKES = 24;

export const TONE_PRESETS = ["平静", "温柔", "开心", "激动", "生气", "悲伤", "紧张", "低语", "严肃", "惊讶"];

export interface VoiceLanguagePreset {
  code: string;
  label: string;
  shortLabel: string;
}

export const VOICE_LANGUAGE_PRESETS: VoiceLanguagePreset[] = [
  { code: "zh", label: "中文", shortLabel: "中" },
  { code: "ja", label: "日语", shortLabel: "日" },
  { code: "en", label: "英语", shortLabel: "英" },
  { code: "ko", label: "韩语", shortLabel: "韩" },
  { code: "yue", label: "粤语", shortLabel: "粤" },
  { code: "fr", label: "法语", shortLabel: "法" },
  { code: "de", label: "德语", shortLabel: "德" },
  { code: "es", label: "西班牙语", shortLabel: "西" },
  { code: "ru", label: "俄语", shortLabel: "俄" },
];

const LANG_ALIAS: Record<string, string> = {
  默认: "",
  通用: "",
  default: "",
  auto: "",
  zh: "zh",
  "zh-cn": "zh",
  zh_cn: "zh",
  "zh-hans": "zh",
  cmn: "zh",
  mandarin: "zh",
  chinese: "zh",
  中文: "zh",
  普通话: "zh",
  国语: "zh",
  汉语: "zh",
  yue: "yue",
  "zh-yue": "yue",
  cantonese: "yue",
  粤语: "yue",
  广东话: "yue",
  ja: "ja",
  jp: "ja",
  "ja-jp": "ja",
  ja_jp: "ja",
  japanese: "ja",
  日语: "ja",
  日文: "ja",
  日本语: "ja",
  en: "en",
  "en-us": "en",
  en_us: "en",
  "en-gb": "en",
  en_gb: "en",
  english: "en",
  英语: "en",
  英文: "en",
  ko: "ko",
  kr: "ko",
  "ko-kr": "ko",
  ko_kr: "ko",
  korean: "ko",
  韩语: "ko",
  韩文: "ko",
  朝鲜语: "ko",
  fr: "fr",
  "fr-fr": "fr",
  french: "fr",
  法语: "fr",
  法文: "fr",
  de: "de",
  "de-de": "de",
  german: "de",
  德语: "de",
  德文: "de",
  es: "es",
  "es-es": "es",
  spanish: "es",
  西班牙语: "es",
  西语: "es",
  ru: "ru",
  "ru-ru": "ru",
  russian: "ru",
  俄语: "ru",
  俄文: "ru",
};

/** 规范化语种标识，与 Rust 侧 `voice_takes::normalize_language` 保持一致。 */
export function normalizeVoiceLanguage(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const hit = LANG_ALIAS[trimmed.toLowerCase()];
  return hit !== undefined ? hit : trimmed;
}

/** 展示用语种名称；空字符串（老数据/未指定）展示为「默认」。 */
export function voiceLanguageLabel(code?: string | null): string {
  const norm = normalizeVoiceLanguage(code);
  if (!norm) return "默认";
  return VOICE_LANGUAGE_PRESETS.find((item) => item.code === norm)?.label ?? norm;
}

/** 同角色内唯一标识一段录音的复合键：`{language}::{tone}`。 */
export function takeCompositeKey(take: { language?: string | null; tone: string }): string {
  return `${normalizeVoiceLanguage(take.language)}::${take.tone.trim()}`;
}

export function parseTakeCompositeKey(raw: string): { language: string; tone: string } {
  const idx = raw.indexOf("::");
  if (idx >= 0) {
    return {
      language: normalizeVoiceLanguage(raw.slice(0, idx)),
      tone: raw.slice(idx + 2).trim(),
    };
  }
  return { language: "", tone: raw.trim() };
}

/** 格式化展示某段录音的标签（如有语种则展示「日语 · 温柔」）。 */
export function formatTakeLabel(take: { language?: string | null; tone: string }, includeLanguage = true): string {
  const tone = take.tone.trim() || PRIMARY_TONE;
  if (!includeLanguage) return tone;
  const norm = normalizeVoiceLanguage(take.language);
  return norm ? `${voiceLanguageLabel(norm)} · ${tone}` : tone;
}

/** 提取角色卡中出现过的全部语种（按预设顺序优先、保留代表段语种靠前）。 */
export function voiceLanguages(takes: readonly { language?: string | null; primary?: boolean }[]): string[] {
  const set = new Set<string>();
  const primary = takes.find((t) => t.primary);
  if (primary) set.add(normalizeVoiceLanguage(primary.language));
  for (const take of takes) set.add(normalizeVoiceLanguage(take.language));
  const presetOrder = new Map(VOICE_LANGUAGE_PRESETS.map((p, idx) => [p.code, idx]));
  const primaryLang = primary ? normalizeVoiceLanguage(primary.language) : null;
  return [...set].sort((a, b) => {
    if (primaryLang != null) {
      if (a === primaryLang && b !== primaryLang) return -1;
      if (b === primaryLang && a !== primaryLang) return 1;
    }
    if (a === "" && b !== "") return 1;
    if (b === "" && a !== "") return -1;
    const oa = presetOrder.get(a) ?? 999;
    const ob = presetOrder.get(b) ?? 999;
    if (oa !== ob) return oa - ob;
    return a.localeCompare(b);
  });
}

/**
 * 为角色音色解析最匹配的参考录音段：
 * - 支持 `wantedTone` 传复合键 `"ja::温柔"` 或纯语气名 `"温柔"`；
 * - 支持显式 `wantedLanguage`（或从合成目标语言推断）；
 * - 优先精确命中 `(language, tone)`，其次同语种主/平静/首段，再其次回落主代表段。
 */
export function resolveVoiceTake(
  entry: Pick<VoiceEntry, "takes">,
  wantedLanguage?: string | null,
  wantedTone?: string | null,
): VoiceTake | null {
  const takes = entry.takes ?? [];
  if (!takes.length) return null;

  const parsed = wantedTone ? parseTakeCompositeKey(wantedTone) : { language: "", tone: "" };
  const lang = normalizeVoiceLanguage(wantedLanguage || parsed.language);
  const tone = parsed.tone;
  const primary = takes.find((t) => t.primary) ?? takes[0];

  if (lang && tone) {
    const exact = takes.find((t) => normalizeVoiceLanguage(t.language) === lang && t.tone === tone);
    if (exact) return exact;
  }

  if (lang) {
    const inLang = takes.filter((t) => normalizeVoiceLanguage(t.language) === lang);
    if (inLang.length) {
      if (tone) {
        const hit = inLang.find((t) => t.tone === tone);
        if (hit) return hit;
      }
      return inLang.find((t) => t.primary) ?? inLang.find((t) => t.tone === PRIMARY_TONE) ?? inLang[0];
    }
  }

  if (tone) {
    const primaryLang = normalizeVoiceLanguage(primary.language);
    const sameLang = takes.find((t) => normalizeVoiceLanguage(t.language) === primaryLang && t.tone === tone);
    if (sameLang) return sameLang;
    const anyLang = takes.find((t) => t.tone === tone);
    if (anyLang) return anyLang;
  }

  return primary;
}

/**
 * 选出代表段：优先「平静」，否则用第一段。
 *
 * 必须与 `src-tauri/src/voice_card.rs` 的 `pick_primary` 保持一致，
 * 否则界面上标着「代表段」的那一行和实际落盘的代表段会不一致。
 */
export function primaryTakeIndex(takes: { tone: string }[]): number {
  if (!takes.length) return -1;
  const calm = takes.findIndex((t) => t.tone.trim() === PRIMARY_TONE);
  return calm >= 0 ? calm : 0;
}

export function newCardTake(patch: Partial<CardTakeDraft> = {}): CardTakeDraft {
  return {
    key: globalThis.crypto?.randomUUID?.() ?? `take_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    language: patch.language !== undefined ? normalizeVoiceLanguage(patch.language) : "",
    source: "",
    name: "",
    tone: "",
    promptText: "",
    ...patch,
    ...(patch.language !== undefined ? { language: normalizeVoiceLanguage(patch.language) } : {}),
  };
}

/** 音色卡是否已具备落库条件；返回第一个问题，便于直接提示用户。 */
export function validateCard(takes: CardTakeDraft[]): string | null {
  if (!takes.length) return "至少需要一段录音";
  if (takes.length > MAX_CARD_TAKES) return `一张音色卡最多 ${MAX_CARD_TAKES} 段录音`;
  const seen = new Set<string>();
  for (const [index, take] of takes.entries()) {
    const label = formatTakeLabel({ language: take.language, tone: take.tone.trim() || `第 ${index + 1} 段` });
    if (!take.source) return `「${label}」还没有选择音频`;
    if (!take.tone.trim()) return `第 ${index + 1} 段还没有填语气名`;
    const composite = takeCompositeKey(take);
    if (seen.has(composite)) return `「${label}」重复了`;
    seen.add(composite);
    // 转录词必须逐字对应录音，空着落库会让克隆质量明显下降。
    if (!take.promptText.trim()) return `「${label}」缺少转录词`;
  }
  return null;
}

/** 转换成后端命令需要的载荷，去掉仅用于界面渲染的字段。 */
export function cardTakePayload(takes: CardTakeDraft[]) {
  return takes.map((take) => {
    const lang = normalizeVoiceLanguage(take.language);
    return {
      ...(lang ? { language: lang } : {}),
      source: take.source,
      tone: take.tone.trim(),
      promptText: take.promptText.trim(),
    };
  });
}

/**
 * 音色卡名称的默认值：取代表段文件名去掉扩展名。
 *
 * 用户往往先选音频再想名字，用它省一次输入。
 */
export function suggestCardName(takes: CardTakeDraft[]): string {
  const index = primaryTakeIndex(takes);
  const source = takes[index]?.name || takes[index]?.source || "";
  const base = source.split(/[\\/]/).pop() || "";
  return base.replace(/\.[^.]+$/, "").trim();
}

/** 一段语气当前的完成状态，用于轨道行上的状态点与文案。 */
export type TakeStatus = "empty" | "no-text" | "ready";

export function takeStatus(take: CardTakeDraft): TakeStatus {
  if (!take.source) return "empty";
  if (!take.promptText.trim()) return "no-text";
  return "ready";
}

/** 挑一个还没被占用的预设语气；传入 `language` 时仅在同语种内去重。 */
export function nextFreeTone(takes: { language?: string | null; tone: string }[], language?: string): string {
  const targetLang = language !== undefined ? normalizeVoiceLanguage(language) : null;
  const used = new Set(
    takes
      .filter((take) => targetLang === null || normalizeVoiceLanguage(take.language) === targetLang)
      .map((take) => take.tone.trim()),
  );
  return TONE_PRESETS.find((tone) => !used.has(tone)) ?? "";
}

/** 总时长（秒），只累加已知时长的段落。 */
export function totalDuration(takes: { durationSec?: number | null }[]): number {
  return takes.reduce((sum, take) => sum + (take.durationSec ?? 0), 0);
}

export interface CardCheckItem {
  key: "takes" | "audio" | "text" | "tones" | "identity";
  ok: boolean;
  label: string;
  /** 未满足时的具体做法，直接展示给用户，不弹窗。 */
  hint: string;
}

/**
 * 保存前检查：把「还差什么」摊平成清单。
 * 同一角色允许不同语种拥有同名语气（如 中文·平静 与 日语·平静），仅同语种同语气判重。
 */
export function cardChecklist(input: {
  takes: CardTakeDraft[];
  mode: "new" | "append";
  name: string;
  appendTo: string;
}): { items: CardCheckItem[]; blocked: string | null } {
  const { takes, mode, name, appendTo } = input;
  const noAudio = takes.find((take) => !take.source);
  const noText = takes.find((take) => take.source && !take.promptText.trim());
  const blankTone = takes.find((take) => !take.tone.trim());
  const seen = new Set<string>();
  const duplicate = takes.find((take) => {
    if (!take.tone.trim()) return false;
    const key = takeCompositeKey(take);
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  });

  const langs = voiceLanguages(takes).filter(Boolean);
  const items: CardCheckItem[] = [
    {
      key: "takes",
      ok: takes.length > 0,
      label:
        takes.length > 0
          ? langs.length > 1
            ? `已加 ${langs.length} 种语种 · ${takes.length} 段录音`
            : `已加 ${takes.length} 段录音`
          : "还没加录音",
      hint: "至少加一段录音才能存成音色卡",
    },
    {
      key: "audio",
      ok: takes.length > 0 && !noAudio,
      label: `${takes.filter((take) => take.source).length}/${takes.length} 段已录音`,
      hint: noAudio
        ? `「${formatTakeLabel({ language: noAudio.language, tone: noAudio.tone || `第 ${takes.indexOf(noAudio) + 1} 段` })}」还没选择录音`
        : "",
    },
    {
      key: "text",
      ok: takes.length > 0 && !noText,
      label: `${takes.filter((take) => take.promptText.trim()).length}/${takes.length} 段有转录词`,
      hint: noText
        ? `「${formatTakeLabel({ language: noText.language, tone: noText.tone || `第 ${takes.indexOf(noText) + 1} 段` })}」缺转录词，克隆会用不上这段`
        : "",
    },
    {
      key: "tones",
      ok: takes.length > 0 && !blankTone && !duplicate,
      label: "同语种语气不重复",
      hint: blankTone
        ? `第 ${takes.indexOf(blankTone) + 1} 段还没填语气名`
        : duplicate
          ? `「${formatTakeLabel(duplicate)}」重复了`
          : "",
    },
    mode === "new"
      ? {
          key: "identity",
          ok: name.trim().length > 0,
          label: name.trim() ? `角色名：${name.trim()}` : "还没填角色名称",
          hint: "填一个角色名称，保存后会同时用作音色 id",
        }
      : {
          key: "identity",
          ok: Boolean(appendTo),
          label: appendTo ? "已选目标角色卡" : "还没选目标角色卡",
          hint: "选一张已有卡，本次收集的语种与语气会补到它上面",
        },
  ];

  const firstBad = items.find((item) => !item.ok);
  return { items, blocked: firstBad ? firstBad.hint : null };
}
