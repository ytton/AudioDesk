import { describe, expect, it } from "vitest";
import {
  DEFAULT_CUE_TRANSITION_GAP_MS,
  hasSpeechCues,
  matchCueToVoiceTake,
  planSpeechSegments,
  stripSpeechCues,
} from "./speechCues";

describe("speechCues ({{...}} zero-collision inline emotion cues)", () => {
  it("leaves plain text and model-native inline tags ([laugh], (sigh), <|laughter|>) untouched", () => {
    const raw = "你好呀 [laugh]，真是太好了 (sigh) <|breath|> 晚安！";
    expect(hasSpeechCues(raw)).toBe(false);
    expect(planSpeechSegments(raw)).toEqual([{ text: raw }]);
  });

  it("splits multi-emotion dialogue cleanly with natural transition gaps", () => {
    const script = "{{慵懒语气}} 嗨，大家好，{{惊讶语气}} 啊！管理员！{{害羞语气}} 你好呀~";
    expect(hasSpeechCues(script)).toBe(true);
    expect(stripSpeechCues(script)).toBe("嗨，大家好， 啊！管理员！ 你好呀~");

    const planned = planSpeechSegments(script);
    expect(planned).toEqual([
      { text: "嗨，大家好，", cue: "慵懒语气", takeHint: "慵懒" },
      { text: "啊！管理员！", cue: "惊讶语气", takeHint: "惊讶", pauseBeforeMs: DEFAULT_CUE_TRANSITION_GAP_MS },
      { text: "你好呀~", cue: "害羞语气", takeHint: "害羞", pauseBeforeMs: DEFAULT_CUE_TRANSITION_GAP_MS },
    ]);
  });

  it("supports explicit pause directives and reset cues while preserving native tags inside spans", () => {
    const script = "{{低语}} 别出声 [breath] {{停顿 0.5s}} {{默认}} 好了，现在安全了。";
    const planned = planSpeechSegments(script);
    expect(planned).toEqual([
      { text: "别出声 [breath]", cue: "低语", takeHint: "低语" },
      { text: "好了，现在安全了。", pauseBeforeMs: 500 },
    ]);
  });

  it("matches inline cue takeHint to real recorded takes in the active language", () => {
    const role = {
      takes: [
        { language: "zh", tone: "平静", wavPath: "zh_calm.wav", promptText: "你好", primary: true, durationSec: 4 },
        { language: "zh", tone: "低语", wavPath: "zh_whisper.wav", promptText: "嘘", primary: false, durationSec: 3 },
        { language: "ja", tone: "低语", wavPath: "ja_whisper.wav", promptText: "しーっ", primary: false, durationSec: 3 },
      ],
    };
    expect(matchCueToVoiceTake(role, "ja", "低语")?.wavPath).toBe("ja_whisper.wav");
    expect(matchCueToVoiceTake(role, "zh", "低语轻声")?.wavPath).toBe("zh_whisper.wav");
    expect(matchCueToVoiceTake(role, "zh", "慵懒")).toBeNull();
  });
});
