import { describe, expect, it } from "vitest";
import {
  MAX_CARD_TAKES,
  PRIMARY_TONE,
  cardChecklist,
  cardTakePayload,
  newCardTake,
  nextFreeTone,
  normalizeVoiceLanguage,
  primaryTakeIndex,
  resolveVoiceTake,
  suggestCardName,
  takeStatus,
  totalDuration,
  validateCard,
  voiceLanguageLabel,
  voiceLanguages,
} from "./voiceCard";

const take = (patch: Partial<ReturnType<typeof newCardTake>>) => newCardTake(patch);

describe("voice card takes", () => {
  it("prefers the calm take as the playable head", () => {
    const takes = [take({ tone: "生气", source: "a.wav" }), take({ tone: "平静", source: "b.wav" })];
    expect(primaryTakeIndex(takes)).toBe(1);
  });

  it("falls back to the first take when no calm tone exists", () => {
    expect(primaryTakeIndex([take({ tone: "生气" }), take({ tone: "悲伤" })])).toBe(0);
    expect(primaryTakeIndex([])).toBe(-1);
  });

  it("keeps the tone comparison in sync with the Rust side", () => {
    expect(PRIMARY_TONE).toBe("平静");
  });

  it("accepts a fully filled card", () => {
    const takes = [
      take({ tone: "平静", source: "a.wav", promptText: "你好" }),
      take({ tone: "生气", source: "b.wav", promptText: "走开" }),
    ];
    expect(validateCard(takes)).toBeNull();
  });

  it("requires at least one take", () => {
    expect(validateCard([])).toContain("至少");
  });

  it("rejects missing audio, tone and transcript", () => {
    expect(validateCard([take({ tone: "平静", promptText: "你好" })])).toContain("音频");
    expect(validateCard([take({ source: "a.wav", promptText: "你好" })])).toContain("语气名");
    // 转录词是克隆质量的硬前提，空着必须拦下
    expect(validateCard([take({ tone: "平静", source: "a.wav", promptText: "   " })])).toContain("转录词");
  });

  it("rejects duplicate tone names", () => {
    const takes = [
      take({ tone: "平静", source: "a.wav", promptText: "一" }),
      take({ tone: " 平静 ", source: "b.wav", promptText: "二" }),
    ];
    expect(validateCard(takes)).toContain("重复");
  });

  it("caps the number of takes per card", () => {
    const takes = Array.from({ length: MAX_CARD_TAKES + 1 }, (_, i) =>
      take({ tone: `语气${i}`, source: `${i}.wav`, promptText: "文本" }),
    );
    expect(validateCard(takes)).toContain("最多");
  });

  it("trims the payload sent to the backend", () => {
    const payload = cardTakePayload([take({ tone: " 平静 ", source: "a.wav", promptText: " 你好 " })]);
    expect(payload).toEqual([{ source: "a.wav", tone: "平静", promptText: "你好" }]);
  });

  it("suggests a name from the primary take filename", () => {
    const takes = [
      take({ tone: "生气", name: "angry.wav", source: "x/angry.wav" }),
      take({ tone: "平静", name: "陈千语-平静.wav", source: "x/陈千语-平静.wav" }),
    ];
    expect(suggestCardName(takes)).toBe("陈千语-平静");
  });
});

describe("tone track status", () => {
  it("walks empty → no-text → ready", () => {
    expect(takeStatus(take({ tone: "平静" }))).toBe("empty");
    expect(takeStatus(take({ tone: "平静", source: "a.wav" }))).toBe("no-text");
    expect(takeStatus(take({ tone: "平静", source: "a.wav", promptText: "你好" }))).toBe("ready");
  });

  it("picks the first unused preset for a new track", () => {
    expect(nextFreeTone([])).toBe("平静");
    expect(nextFreeTone([take({ tone: "平静" }), take({ tone: "温柔" })])).toBe("开心");
    // 预设被占满后允许留空，由用户自己命名
    expect(nextFreeTone([take({ tone: "平静" })])).toBe("温柔");
  });

  it("sums known durations only", () => {
    expect(totalDuration([{ durationSec: 3.2 }, { durationSec: null }, { durationSec: 1.8 }])).toBeCloseTo(5);
  });
});

describe("save checklist", () => {
  const ready = [
    take({ tone: "平静", source: "a.wav", promptText: "你好" }),
    take({ tone: "生气", source: "b.wav", promptText: "走开" }),
  ];

  it("passes a complete new card", () => {
    const { items, blocked } = cardChecklist({ takes: ready, mode: "new", name: "陈千语", appendTo: "" });
    expect(blocked).toBeNull();
    expect(items.every((item) => item.ok)).toBe(true);
    expect(items.map((item) => item.key)).toEqual(["takes", "audio", "text", "tones", "identity"]);
  });

  it("points at the first missing piece instead of a generic error", () => {
    const missing = [ready[0], take({ tone: "生气", source: "b.wav", promptText: "" })];
    const { blocked } = cardChecklist({ takes: missing, mode: "new", name: "陈千语", appendTo: "" });
    expect(blocked).toContain("生气");
    expect(blocked).toContain("转录词");
  });

  it("requires a name for a new card and a target for an append", () => {
    expect(cardChecklist({ takes: ready, mode: "new", name: "  ", appendTo: "" }).blocked).toContain("名称");
    expect(cardChecklist({ takes: ready, mode: "append", name: "", appendTo: "" }).blocked).toContain("已有卡");
    expect(cardChecklist({ takes: ready, mode: "append", name: "", appendTo: "chen" }).blocked).toBeNull();
  });

  it("blocks an empty card and a duplicate tone", () => {
    expect(cardChecklist({ takes: [], mode: "new", name: "x", appendTo: "" }).blocked).toContain("至少");
    const dup = [take({ tone: "平静", source: "a.wav", promptText: "一" }), take({ tone: "平静", source: "b.wav", promptText: "二" })];
    expect(cardChecklist({ takes: dup, mode: "new", name: "x", appendTo: "" }).blocked).toContain("重复");
  });
});

describe("multilingual role voice card", () => {
  it("normalizes language aliases and allows the same tone across different languages", () => {
    expect(normalizeVoiceLanguage("中文")).toBe("zh");
    expect(normalizeVoiceLanguage("Japanese")).toBe("ja");
    expect(normalizeVoiceLanguage("en-US")).toBe("en");
    expect(voiceLanguageLabel("ja")).toBe("日语");

    const takes = [
      take({ language: "zh", tone: "平静", source: "zh.wav", promptText: "你好" }),
      take({ language: "ja", tone: "平静", source: "ja.wav", promptText: "こんにちは" }),
      take({ language: "en", tone: "平静", source: "en.wav", promptText: "Hello" }),
    ];
    expect(validateCard(takes)).toBeNull();
    expect(cardChecklist({ takes, mode: "new", name: "陈千语", appendTo: "" }).blocked).toBeNull();
    expect(voiceLanguages(takes)).toEqual(["zh", "ja", "en"]);
    expect(nextFreeTone(takes, "ja")).toBe("温柔");
    expect(nextFreeTone(takes, "ko")).toBe("平静");

    const sameLangDup = [
      take({ language: "日语", tone: "平静", source: "a.wav", promptText: "一" }),
      take({ language: "ja", tone: "平静", source: "b.wav", promptText: "二" }),
    ];
    expect(validateCard(sameLangDup)).toContain("重复");
  });

  it("resolves the right language + tone take for a multilingual character card", () => {
    const entry = {
      takes: [
        { language: "zh", tone: "平静", wavPath: "zh_calm.wav", promptText: "你好", primary: true, durationSec: 5 },
        { language: "ja", tone: "平静", wavPath: "ja_calm.wav", promptText: "こんにちは", primary: false, durationSec: 5 },
        { language: "ja", tone: "温柔", wavPath: "ja_soft.wav", promptText: "大丈夫だよ", primary: false, durationSec: 4 },
      ],
    };
    expect(resolveVoiceTake(entry, "ja", "温柔")?.wavPath).toBe("ja_soft.wav");
    expect(resolveVoiceTake(entry, "日语", "")?.wavPath).toBe("ja_calm.wav");
    expect(resolveVoiceTake(entry, "", "ja::温柔")?.wavPath).toBe("ja_soft.wav");
    expect(resolveVoiceTake(entry, "", "")?.wavPath).toBe("zh_calm.wav");
  });
});

