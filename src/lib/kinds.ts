import {
  AudioLines,
  AudioWaveform,
  Captions,
  Clapperboard,
  Cpu,
  Download,
  Drum,
  Music2,
  Repeat2,
  ScanLine,
  Speech,
  Split,
  Wand2,
  type LucideIcon,
} from "lucide-react";
import type { AudioTool, PageId, TaskKind } from "./types";

/** 音轨色。对应 tokens.css 里的同名变量。 */
export type Tone = "speech" | "voice" | "music" | "sfx" | "audio" | "lora" | "davinci" | "model";

export interface KindMeta {
  label: string;
  tone: Tone;
  icon: LucideIcon;
  page: PageId;
}

export const KIND_META: Record<TaskKind, KindMeta> = {
  tts: { label: "配音", tone: "speech", icon: Speech, page: "speech" },
  clone: { label: "克隆", tone: "speech", icon: Speech, page: "speech" },
  design: { label: "声音设计", tone: "voice", icon: Wand2, page: "speech" },
  sfx: { label: "音效", tone: "sfx", icon: Drum, page: "sfx" },
  music: { label: "音乐", tone: "music", icon: Music2, page: "music" },
  asr: { label: "转录", tone: "audio", icon: Captions, page: "audio" },
  vc: { label: "声音转换", tone: "audio", icon: Repeat2, page: "audio" },
  separate: { label: "分离", tone: "audio", icon: Split, page: "audio" },
  enhance: { label: "增强", tone: "audio", icon: AudioWaveform, page: "audio" },
  align: { label: "对齐分析", tone: "audio", icon: ScanLine, page: "audio" },
  davinci: { label: "达芬奇", tone: "davinci", icon: Clapperboard, page: "davinci" },
  download: { label: "模型下载", tone: "model", icon: Download, page: "models" },
  engine: { label: "引擎", tone: "model", icon: Cpu, page: "settings" },
};

/** 未知类型（来自更新版本写入的历史）也要能显示，不能让整个列表崩掉。 */
export function kindMeta(kind: string): KindMeta {
  return KIND_META[kind as TaskKind] ?? { label: kind || "任务", tone: "model", icon: AudioLines, page: "library" };
}

export function toneVar(tone: Tone) {
  return `var(--${tone})`;
}

export const AUDIO_TOOLS: { id: AudioTool; label: string; hint: string; icon: LucideIcon }[] = [
  { id: "asr", label: "转录", hint: "语音转文字，带时间戳时可导出字幕", icon: KIND_META.asr.icon },
  { id: "separate", label: "分离", hint: "拆出人声、伴奏等独立音轨", icon: KIND_META.separate.icon },
  { id: "enhance", label: "增强降噪", hint: "去噪修复，或只做峰值归一化", icon: KIND_META.enhance.icon },
  { id: "vc", label: "声音转换", hint: "换成音色库里的另一个声音", icon: KIND_META.vc.icon },
  { id: "align", label: "对齐与分析", hint: "文本对齐、说话人与语音活动", icon: KIND_META.align.icon },
];
