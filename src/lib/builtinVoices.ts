import type { ModelFamily } from "./types";

/** 引擎只在请求参数里声明了音色、没有单列清单的模型，这里指定默认用哪一个。 */
const DEFAULT_VOICES: Record<string, string> = {
  // CustomVoice 不给音色就直接报错；面向中文用户，默认用官方示例里的中文女声
  qwen3_tts: "vivian",
};

/** 光看名字分不出男女和语种的音色，补上模型官方的介绍。 */
const VOICE_NOTES: Record<string, Record<string, { name: string; note: string }>> = {
  qwen3_tts: {
    vivian: { name: "Vivian", note: "中文女声，年轻明亮" },
    serena: { name: "Serena", note: "中文女声，温柔亲切" },
    uncle_fu: { name: "Uncle Fu", note: "中文男声，低沉醇厚" },
    dylan: { name: "Dylan", note: "北京话男声，清爽自然" },
    eric: { name: "Eric", note: "四川话男声，活泼略沙哑" },
    ryan: { name: "Ryan", note: "英语男声，节奏感强" },
    aiden: { name: "Aiden", note: "美式英语男声，阳光清晰" },
    ono_anna: { name: "Ono Anna", note: "日语女声，俏皮轻快" },
    sohee: { name: "Sohee", note: "韩语女声，温暖有感情" },
  },
};

/**
 * 补齐模型的内置音色。引擎配置有两种写法：有的在 ui 里单列清单，有的只写在 voice_id 参数的可选值里，
 * 后一种不补的话界面上没有音色可选，必须指定音色的模型也就用不了。
 */
export function withBuiltinVoices(family: ModelFamily): ModelFamily {
  if (family.builtin_voices.length) return family;
  const param = family.options.request.find((option) => option.name === "voice_id");
  if (!param?.values?.length) return family;
  const notes = Object.keys(VOICE_NOTES[family.family] ?? {}).filter((id) => param.values!.includes(id));
  const voices = [...notes, ...param.values.filter((id) => !notes.includes(id))];
  const preferred = [family.default_voice, DEFAULT_VOICES[family.family], param.default]
    .find((id): id is string => typeof id === "string" && voices.includes(id));
  return { ...family, builtin_voices: voices, default_voice: preferred ?? voices[0] };
}

/** 按名字找内置音色，不区分大小写；官方文档里写作 Vivian，参数值是 vivian。 */
export function findBuiltinVoice(family: ModelFamily, voice: string): string | undefined {
  const wanted = voice.trim().toLowerCase();
  return family.builtin_voices.find((id) => id.toLowerCase() === wanted);
}

/** 实际要用的内置音色：没选过，或选的是上一个模型的音色，就回到这个模型的默认音色。 */
export function resolveBuiltinVoice(family: ModelFamily | null | undefined, voice: string): string {
  if (!family) return "";
  return findBuiltinVoice(family, voice) ?? (family.default_voice || family.builtin_voices[0] || "");
}

export function builtinVoiceName(family: string, voice: string): string {
  return VOICE_NOTES[family]?.[voice]?.name ?? voice;
}

export function builtinVoiceLabel(family: string, voice: string): string {
  const info = VOICE_NOTES[family]?.[voice];
  return info ? `${info.name} · ${info.note}` : voice;
}
