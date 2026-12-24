import {
  AudioLines,
  Boxes,
  Clapperboard,
  Cpu,
  House,
  Layers,
  LibraryBig,
  Music2,
  Settings2,
  SlidersHorizontal,
  Speech,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import type { Tone } from "./kinds";
import type { PageId } from "./types";

export interface NavItem {
  id: PageId;
  label: string;
  desc: string;
  icon: LucideIcon;
  tone?: Tone;
  /** 命令面板的额外检索词 */
  keywords?: string;
}

export const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: "",
    items: [
      { id: "home", label: "工作台", desc: "从这里开始，或接着上次继续", icon: House, keywords: "首页 home 概览" },
      { id: "library", label: "作品与任务", desc: "所有生成结果、处理记录和下载进度", icon: LibraryBig, keywords: "历史 记录 队列 history task" },
    ],
  },
  {
    label: "创作",
    items: [
      { id: "speech", label: "语音创作", desc: "用内置音色、角色卡或声音设计让文字开口", icon: Speech, tone: "speech", keywords: "配音 tts 克隆 声音设计" },
      { id: "music", label: "音乐创作", desc: "用描述与歌词创作音乐，或翻唱已有歌曲", icon: Music2, tone: "music", keywords: "歌曲 翻唱 歌词 yue2 song" },
      { id: "sfx", label: "音效创作", desc: "生成开门、打雷、环境氛围与视频拟音音效", icon: AudioLines, tone: "sfx", keywords: "拟音 foley sound effect" },
      { id: "audio", label: "音频处理", desc: "转录、分离、降噪、转换与对齐", icon: SlidersHorizontal, tone: "audio", keywords: "转录 分离 降噪 asr 字幕 人声" },
    ],
  },
  {
    label: "声音资产",
    items: [
      { id: "voices", label: "音色库", desc: "角色声音卡档案，按语种与语气统一管理", icon: UsersRound, tone: "voice", keywords: "角色 voice" },
      { id: "voicelab", label: "音色制作", desc: "同一角色支持多国语种与多段语气", icon: Layers, tone: "voice", keywords: "角色卡 录音 制卡" },
      { id: "lora", label: "LoRA 训练", desc: "数据集自动打标、原生训练 YuE2 LoRA、管理本地适配器", icon: Cpu, tone: "lora", keywords: "微调 训练 打标" },
    ],
  },
  {
    label: "工具",
    items: [
      { id: "davinci", label: "达芬奇", desc: "连接时间线，生成字幕与分离人声", icon: Clapperboard, tone: "davinci", keywords: "resolve 剪辑 时间线" },
      { id: "models", label: "模型管理", desc: "查找和管理适合当前任务的模型", icon: Boxes, tone: "model", keywords: "下载 model gguf" },
    ],
  },
];

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((group) => group.items);
export const SETTINGS_ITEM: NavItem = { id: "settings", label: "设置", desc: "安装、存储与后台运行", icon: Settings2, keywords: "选项 偏好 配置" };

/** Ctrl+1…9 按导航从上到下排，看到的顺序就是快捷键的顺序。 */
export function pageForDigit(key: string): PageId | undefined {
  if (!/^[1-9]$/.test(key)) return undefined;
  return NAV_ITEMS[Number(key) - 1]?.id;
}

export function shortcutOf(page: PageId) {
  if (page === "settings") return "Ctrl ,";
  const index = NAV_ITEMS.findIndex((item) => item.id === page);
  return index >= 0 && index < 9 ? `Ctrl ${index + 1}` : "";
}

export function navItem(page: PageId): NavItem {
  return NAV_ITEMS.find((item) => item.id === page) ?? SETTINGS_ITEM;
}

/** 配置里的 lastPage 可能来自别的版本，不认识就回到工作台。 */
export function normalizePage(page: string | null | undefined): PageId {
  if (page === "settings") return "settings";
  return NAV_ITEMS.some((item) => item.id === page) ? (page as PageId) : "home";
}
