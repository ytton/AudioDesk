import { Bot, Boxes, Cable, Cpu, FolderCog, Palette, ScrollText, Settings2, type LucideIcon } from "lucide-react";

export type SettingsSectionId = "general" | "appearance" | "engine" | "storage" | "models" | "ai" | "mcp" | "logs";

export const SETTINGS_SECTIONS: { id: SettingsSectionId; label: string; desc: string; icon: LucideIcon; keywords?: string }[] = [
  { id: "general", label: "常规", desc: "启动行为、托盘驻留与桌面通知", icon: Settings2, keywords: "开机 托盘 通知 镜像" },
  { id: "appearance", label: "外观", desc: "明暗主题、强调色与侧栏", icon: Palette, keywords: "主题 深色 浅色 颜色 theme dark" },
  { id: "engine", label: "引擎与服务", desc: "audio.cpp 安装、服务启停与硬件资源", icon: Cpu, keywords: "cuda vulkan 更新 端口 显存" },
  { id: "storage", label: "目录与存储", desc: "引擎、模型、结果与共享音色存储路径", icon: FolderCog, keywords: "路径 文件夹" },
  { id: "models", label: "默认模型", desc: "各创作与处理页面的默认模型及量化", icon: Boxes },
  { id: "ai", label: "AI 助手", desc: "内置对话模型接口、推理与工具开关", icon: Bot, keywords: "api key 大模型 翻译" },
  { id: "mcp", label: "MCP 服务", desc: "本地 HTTP MCP 接口与临时公网隧道", icon: Cable, keywords: "agent 接口" },
  { id: "logs", label: "日志与诊断", desc: "引擎运行日志、故障记录与版本信息", icon: ScrollText, keywords: "错误 版本 关于" },
];
