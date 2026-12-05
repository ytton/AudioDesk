# AudioDesk 视觉自检（原生 release）

日期：2026-10-17 22:57。对照草稿 `C:\Users\YuanTong\.codex\visualizations\2026\10\17\01a14927-5254-72f0-9752-c2779804c043\audiodesk-desktop.html`。原生程序：`E:\vibeRepo\AudioDesk\src-tauri\target\release\audiodesk.exe`（14 739 456 字节，22:57:15）。截图与采样：`E:\vibeRepo\AudioDesk\logs\visual-20261017\`。客户区同一原生窗口、同一缩放（WebView device-scale-factor 1.5）。

设计稿 `#ad-desktop` 根节点为白底，侧栏/顶栏/底栏为 `#f5f6f8`。原生窗口把 chrome 放到 `body`（`--color-chrome/#f5f6f8`），主工作区独立 `--color-surface/#ffffff`，避免把侧栏和标题栏刷成白。

## 颜色采样（计算样式）

| 区域 | 设计 | 原生实测 | 证据 |
|---|---|---|---|
| 主工作区 | `#ffffff` | `rgb(255, 255, 255)` | `native-colors-speech.json` main |
| 侧栏 / 标题栏 / 底栏 | `#f5f6f8` | `rgb(245, 246, 248)` | 同文件 nav/titlebar/footer |
| 结果面板 | `#fbfcfe` | `rgb(251, 252, 254)` | result |
| 拖放区 | `#f9fbfe` | `rgb(249, 251, 254)` | `native-colors-audio.json` drop |
| 任务抽屉 | `#fafbfd` | `rgb(250, 251, 253)` | `native-colors-drawer.json` drawer |
| 正文 | `#202630` | `rgb(32, 38, 48)` | h1 / body color |
| 次要文字 | `#657080` | `rgb(101, 112, 128)` | footer / muted |
| 分隔线 | `#e3e6eb` | `rgb(227, 230, 235)` | panel/footer border |
| 输入边框 | `#d7dce4` | `rgb(215, 220, 228)` | input / select trigger |
| 主色 | `#246be9` | `rgb(36, 107, 233)` | primary 开始生成 |
| 选中底 | `#eaf2ff` | `rgb(234, 242, 255)` | tabActive / navActive / select highlighted |
| 面板圆角 | 8px | 8px | panel |
| 输入圆角 | 6px | 6px | input |
| 下拉/弹层 | 白底 8px `#e3e6eb` | `rgb(255,255,255)` / 8px / `rgb(227,230,235)` | `native-colors-select.json`、`native-colors-dialog.json` |

## 逐页对照

| 页面 | 原生截图 | 设计截图 | 结论 |
|---|---|---|---|
| 语音 · 文字配音 | `native-speech-tts.png` | `design-speech-tts.png` | 白工作区、灰 chrome、Kokoro 已安装、开始生成在面板内可达 |
| 语音 · 声音克隆 | `native-speech-clone.png` | `design-speech-clone.png` | 结构一致；本机无克隆模型，量化包标「未安装」；粘性动作条保持开始生成可见 |
| 语音 · 声音设计 | `native-speech-design.png` | `design-speech-design.png` | 声音描述 / 试听文本 / 语言 / 开始生成 |
| 音色库 | `native-voices.png` | `design-voices.png` | 列表白底、选中 `#eaf2ff`、行内编辑/用于创作；右侧详情为真实编辑 |
| 音频处理 | `native-audio-asr.png`、`native-audio.png` | `design-audio.png` | 处理工具通栏、拖放 `#f9fbfe`、开始处理粘性可达；增强页展示 enhanced.wav / source.wav |
| 音乐创作 | `native-music.png` | `design-music.png` | 描述/歌词/时长下拉/生成音乐；空结果图标 |
| 模型 · 已安装 | `native-models.png` | `design-models.png` | 并行扫描后列出 Citrinet ASR、Kokoro 82M |
| 模型 · 目录 | `native-models-catalog.png` | 同上 | 白列表、选择版本 |
| 设置 | `native-settings.png`、`native-settings-more.png` | `design-settings.png` | 白面板 + 灰 chrome；布尔项用开关（桌面设置控件），页面局部滚动露出目录/服务 |
| 下拉 | `native-speech-select.png` | `design-speech-select-open.png` | 白层、8px、Kokoro 选中浅蓝 |
| 弹层 | `native-voices-dialog.png` | （草稿无独立弹层图） | 白底 8px，遮罩从标题栏下开始，标题栏仍可辨 |
| 抽屉 | `native-speech-drawer.png` | `design-speech-drawer.png` | `#fafbfd`，不把主区染灰 |

## 有意保留的差异

- 标题栏高度 32px（桌面规范），草稿演示顶栏 44px 且带「界面草案」字样。
- 真实功能字段：量化/包、内置/共享音色、生成路线、录音、历史结果播放器。
- 设置用开关而不是草稿里的 checkbox。
- 不把 `body` 全局改成白色，否则侧栏和标题栏会失去浅灰层级。

## 本轮未改设计稿

没有改已批准 HTML。差异按原生桌面规范和真实功能落地，而不是把草稿改成当前实现。
