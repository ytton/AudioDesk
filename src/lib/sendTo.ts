import { AudioWaveform, Captions, Disc3, Layers, Repeat2, Split, type LucideIcon } from "lucide-react";
import type { AudioTool } from "./types";

export type SendTarget = AudioTool | "cover" | "voicecard";

export const SEND_ICONS: Record<SendTarget, LucideIcon> = {
  asr: Captions,
  separate: Split,
  enhance: AudioWaveform,
  vc: Repeat2,
  align: Captions,
  cover: Disc3,
  voicecard: Layers,
};

export interface SendTargetItem {
  id: SendTarget;
  label: string;
  hint: string;
}

const TARGETS: (SendTargetItem & { wavOnly: boolean })[] = [
  { id: "asr", label: "转录为文字", hint: "识别人声并导出字幕", wavOnly: false },
  { id: "separate", label: "分离音轨", hint: "拆出人声与伴奏", wavOnly: true },
  { id: "enhance", label: "增强降噪", hint: "修复或做响度归一化", wavOnly: true },
  { id: "vc", label: "转换声音", hint: "换成音色库里的声音", wavOnly: true },
  { id: "cover", label: "翻唱改编", hint: "作为音乐创作的参考原曲", wavOnly: false },
  { id: "voicecard", label: "制成音色卡", hint: "存进音色库反复使用", wavOnly: false },
];

/** 处理引擎除转录外只吃 WAV，不合格的去处直接不列出来。 */
export function sendTargetsFor(path: string): SendTargetItem[] {
  const wav = /\.wav$/i.test(path);
  return TARGETS.filter((target) => wav || !target.wavOnly).map(({ id, label, hint }) => ({ id, label, hint }));
}
