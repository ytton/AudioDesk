# AudioDesk 桌面规范对照与 A01–A21 自测

日期：2026-10-17。本轮交付产物（视觉 token 拆分 + 批量安装扫描 + ASR/增强闭环之后）：

- 可运行 exe：`E:\vibeRepo\AudioDesk\src-tauri\target\release\audiodesk.exe`（14 739 456 字节，2026-10-17 22:57:15）
- 安装包：`E:\vibeRepo\AudioDesk\src-tauri\target\release\bundle\nsis\AudioDesk_0.1.0_x64-setup.exe`（3 786 692 字节，同时刻）
- 引擎：本机接入 `C:\Users\YuanTong\AppData\Local\AudioDesk\engines\v0.9.2-cuda13.3`（audio.cpp 0.9.2，cuda，`--ui-management`），当前 owned 服务 8082 / PID 51372
- 验证模型：Kokoro-82M q8_0（189 MB）、Citrinet-ASR q8_0（38.7 MB）
- 视觉自检：`docs/visual-self-check-20261017.md`；截图 `logs/visual-20261017/`

证据范围约定：

| 范围 | 含义 |
|---|---|
| 窗口截图 | 只证明当时画面 |
| 真实文件 | 磁盘 WAV / JSON / 配置 |
| 原生进程 | exe 启动、窗口标题、PID、端口、注册表 |
| 直接 API | curl / `engine_json` / 健康检查，不等于完整 UI 闭环 |
| 单元测试 | vitest / cargo test，不等于原生窗口 |

未触碰其他应用：8080=pid 23680、8081=pid 28296（`E:\audio-v0.9.1\audiocpp_server.exe`）在全部原生检查前后仍在监听。

发布包默认关闭受控故障注入。监督复验注入时用 `AUDIODESK_DIAGNOSTICS=1` 启动同一 exe。

---

## 一、桌面规范对照

| 要求 | 代码位置 | 实际验证 | 证据路径 | 待验证 |
|---|---|---|---|---|
| 专业工作台：可调整、可最大化、自定义标题栏 | `src-tauri/tauri.conf.json` `resizable/maximizable`；`src/components/Titlebar.tsx` | 当前 exe 窗口 1545×1142 物理像素；最大化截图布局仍完整 | `logs/screenshots/d-audio.png`、`17-maximized.png`、`01b-settings.png` | 多屏拔出后工作区夹紧未做 |
| 设置在侧栏底部，标题栏齿轮在最小化左侧 | `src/App.tsx` `mt-auto` 设置按钮；`Titlebar.tsx` | 当前 exe 设置页与音频页均可见 | `01b-settings.png`、`d-audio.png` | 无 |
| 浅色主题、4px 密度、14px 正文 | `src/index.css`：`--color-chrome/#f5f6f8`、`--color-surface/#ffffff`、正文 `#202630` | 主工作区白、chrome 浅灰；输入边框 `#d7dce4`；主色 `#246be9` | `docs/visual-self-check-20261017.md`；`logs/visual-20261017/native-colors-speech.json` | 对比度未用量测仪 |
| 外层不滚动，局部 `tool-scroll`，滚动条显隐 | `index.css` `.tool-scroll`；`main.tsx` `installScrollFade` | 设置页内容分区滚动；故障日志内部滚动 | `f-render.png` 长堆栈在弹层内滚动 | 空闲/悬停滚动条显隐未单独录像 |
| 全部下拉为 shadcn/Radix `AppSelect` | `src/components/ui/select.tsx`；页面无原生 `<select>` | 源码 `rg "<select"` 无匹配。键盘打开：Ctrl+3 后多次 Tab + Space | **打开面板**：`f-audio-select.png`（转录/声音转换/分离/增强降噪/对齐与分析）。**Escape 关闭**：`f-audio-select-esc.png`。当前 exe 关闭态：`d-audio.png` | 当前 21:18 exe 上 Tab 一次落到标题栏齿轮，`01c/d-select-open` 不能当打开证据。外部点击关闭、最小窗口长列表碰撞未截到打开态 |
| 弹层完整 Dialog：焦点、Escape、返回焦点、标题栏可操作 | `src/components/ui/dialog.tsx` overlay `top-8`；`FaultDialog.tsx` `onCloseAutoFocus` | Escape 关闭故障窗；遮罩从标题栏下开始；标题栏在弹层期间仍可见 | `f-render.png`、`f-render-esc.png`、`f-render-poll.png` | 弹层打开时用鼠标点最大化/拖动标题栏未截到成功操作。退出确认 Dialog 已改组件，无单独截图 |
| React ErrorBoundary 独立于业务库 | `src/main.tsx` shell 边界 + `FaultDialog` 兄弟节点；`src/components/ErrorBoundary.tsx` | 渲染故障后标题栏与「尝试恢复」仍在；恢复后业务页回来 | `f-render-esc.png`、`f-render-poll.png`、`f-select-space.png` | 壳层自身渲染失败的二次故障未注入 |
| reportFault 关闭后轮询不重开；新操作可再通知 | `src/lib/faults.ts` `dismissed` + `beginOperation`；`faults.test.ts` 5 项 | 关闭后等待仍关闭；新操作同一指纹显示「重复 2 次」 | `f-render-poll.png`；`f-async-again.png`；vitest `src/lib/faults.test.ts` | 无 |
| 受控四类故障后恢复正常再交付 | 注入现仅 `AUDIODESK_DIAGNOSTICS=1`。`SettingsPage` 日志区保留故障记录 | 渲染 / 异步 / 原生 / IndexedDB 均弹出过；当前发布启动无注入按钮 | `f-render.png`、`f-async.png`、`f-native.png`、`f-storage.png`；收口后 `01b-settings.png`、`d-settings.png` | 本轮交付包未再开注入（有意收口） |
| IndexedDB 草稿/历史；失败如实上报 | `src/lib/db.ts` stores `drafts/history/prefs` | 启动恢复 `lastPage=audio`；储存注入弹出故障 | `01-main.png`/`d-audio.png` 回到音频处理；`f-storage.png` | 开发 origin 与打包 origin 数据隔离未对照导出 |
| 关闭进托盘、单实例唤回 | `src-tauri/src/lib.rs` tray + single-instance；`scripts/verify-native.ps1` | WM_CLOSE 后进程仍在、无 `AudioDesk` 可见标题；二次启动 pid 仍为 1 个并重新可见 | `logs/native-verify.json` 21:18:28–21:19:08：`closeToTrayProcessAlive=true`，`singleInstanceCount=1`，`singleInstanceVisible` 含 `AudioDesk` | 未用鼠标点系统托盘图标 |
| 开机自启与静默启动相互独立 | `lib.rs` `should_hide_on_start`；`autostart.rs` | `--silent` 无主窗口；只改 `silentStart=true`、无 CLI 同样无主窗口；设置页两开关分开 | `native-verify.json` `silentVisible`/`silentSettingVisible` 均无 `AudioDesk`；`01b-settings.png` | 真实登录开机未测；当前 HKCU Run 为 null（`autoStart=false`） |
| 窗口位置持久化 | `App.tsx` `saveWindowState`；`settings.rs` | 多次启动落在同一物理区域 2202,612 1545×1142 | 各 DWM 截图几何 | 最大化标志重启还原未专门断言 |
| 故障分类 fault / operational / cancelled | `src-tauri/src/error.rs`；`native.ts` `isFault`/`isCancelled` | 取消文件选择不弹故障窗（代码路径）；操作失败走 `setNotice` | 单元测试 + 设置页就近 `runMsg` | 断网/超时就近提示未做离线实验 |
| 发布包不含验收注入 | `diagnostics_enabled` 命令；`App.tsx` 快捷键与 `SettingsPage` 条件渲染 | 当前 exe 设置首页为「常规」，无「测试渲染故障」 | `01b-settings.png`、`d-settings.png` | 用环境变量打开注入的画面未再截 |

---

## 二、监督 12 项

| # | 发现 | 实现位置 | 验证 | 证据 | 若已解决 |
|---|---|---|---|---|---|
| 1 | 独立 `silent_start` | `lib.rs` `should_hide_on_start(cli, silent_start, first_run, tray_ok)`；测试 `silent_start_setting_hides_without_cli_flag` | 无 `--silent`、仅配置 `silentStart=true` 启动后无主窗口 | `native-verify.json` `silentSettingAlive=true`，`silentSettingVisible` 无 AudioDesk | 是 |
| 2 | 引擎切换健康验证 + 失败回滚，任务中禁止 | `lib.rs` `activate_engine`：busy 拒绝；内存试运行 `start_owned_service`；失败 `persist_settings(previous)` 并尝试拉回旧服务。`download_engine` 不写 `active_version_dir` | 设置页文案「下载完成…切换会启动并做健康验证」；busy 前端拦截 | `01b-settings.png` 本机版本「当前」；缺 DLL 失败回滚未做实机 | 代码已落地；失败回滚待缺 DLL 实机 |
| 3 | 共享音色 id/覆盖/同源/映射保护 | `voices.rs` `validate_voice_id`、`import_wav` 覆盖/同源、`upsert` 读失败中止 | cargo：`rejects_path_separator_id`、`import_protects_overwrite…`、`same_source_updates_prompt…`、`upsert_aborts_when_prompt_unreadable` | `cargo test --lib` 19 passed | 是（单测）。导入 UI 冲突对话框未截 |
| 4 | 接入已有持久 `voice_dir` | `lib.rs` `adopt_voice_dir`；`engine.rs` 只读引擎目录 `server.json`；`paths::is_temp_voice_dir` | 当前 `voiceDir` 为 `%LOCALAPPDATA%\AudioDesk\voices`；含 `zf_xiaobei_sample.wav` + `prompt_text` | 磁盘文件；`01b-settings.png` 文案「共享音色自动使用 …\voices」 | 是。从外部 audio.cpp 安装目录首次接入的对照日志未另存 |
| 5 | 损坏配置保留与恢复 | `settings.rs` 解析失败备份 `config.json.corrupt`、IPC 带 `configWarning`、普通 persist 不写盘直至 `recover=true` | 损坏后琥珀横幅，引擎路径仍在；sidecar 与还原标志 | `s-corrupt-settings.png`；`desktop-skill-verify.json` `corruptOriginalPreserved/Sidecar/Restored=true` | 是 |
| 6 | 模型目录运行时同步；卸载失败显示 | `save_settings` POST `/v1/ui/models-root`；`engineApi.unloadAll` 双请求均失败则抛错；设置页 `runMsg` | 卸载 API 返回 ok；GPU 卸载前后整卡采样 | `desktop-skill-verify.json` `unloadApi=ok`，`gpuBeforeUnloadMiB=46792`，`gpuAfterUnloadMiB=46758` | 改 models-root 后引擎侧读回未单独抓包 |
| 7 | 脚本 `$PID` 冲突与进程所有权 | `verify-native.ps1` `Get-AppWindows([int]$ProcessId)`、`Test-OwnedExe`、`Stop-OwnedAudioDesk` | 脚本跑通；只停本 exe / `AudioDesk\engines` | `native-verify.json` `launchOwned=true`，`untouched8080=[23680]`，`untouched8081=[28296]` | 是 |
| 8 | 整卡 GPU 不得称为引擎用量 | `hardware.rs` `gpu_memory_scope=adapter`；设置页「整卡 GPU」「口径 adapter」「含本机其他程序」 | 卸载后整卡 46792→46758 MiB（34 MiB），当时还有其他 GPU 程序；WDDM 无进程归因 | `desktop-skill-verify.json`；设置页文案 | 是。不能把该差值当成引擎独占 |
| 9 | 原生 select → 自定义下拉 | 全页 `AppSelect` | 打开/Escape 见上表 | `f-audio-select.png` / `f-audio-select-esc.png` | 打开态键盘在当前 exe 上不稳定，见上表待验证 |
| 10 | FaultDialog 完整语义 | Radix Dialog + 标题栏豁免 | Escape、长日志内滚、遮罩在标题栏下 | `f-render.png` 等 | 标题栏点击操作未截到 |
| 11 | ErrorBoundary | `main.tsx` + page 边界 | 业务树失败后壳可用 | `f-render-poll.png` | 无 |
| 12 | 关闭后重复不上弹 | `dismissed`；`beginOperation` 清抑制 | 轮询不重开；新操作「重复 2 次」 | `f-render-poll.png`、`f-async-again.png`、vitest | 无 |

整改复查（监督 21:08）：设置页顶部注入按钮已从发布 UI 移除，改为环境开关。

---

## 三、A01–A21 自测

| 编号 | 结论 | 实测范围 | 证据 | 限制 |
|---|---|---|---|---|
| A01 | 通过（本轮按草稿颜色层级复验） | 五入口 + 设置底部 + 32px 标题栏；主工作区 `#ffffff`，侧栏/标题栏/底栏 `#f5f6f8`；结果/拖放/抽屉分色；下拉与删除弹层白底 8px | `logs/visual-20261017/native-speech-tts.png` 等与 `design-*.png` 同窗口对照；`docs/visual-self-check-20261017.md` | 标题栏按桌面规范 32px，草稿演示顶栏 44px。设置用开关。量化包等真实字段保留 |
| A02 | 通过 | 最大化后主控件仍在；DPI 150% 次屏偏移下窗口可用 | `17-maximized.png`；DWM 1545×1142 | 还原动画未录像 |
| A03 | 部分通过 | 已接入本机 v0.9.2-cuda13.3，probe 显示版本与 UI 管理 | `01b-settings.png`；引擎目录存在；`workspace/downloads/audio-v0.9.2-bin-windows-x64-cuda13.3.zip` | **未**在本轮 UI 里完整走一遍 GitHub 下载→解压→校验。接入路径已验证 |
| A04 | 部分通过 | `check_engine_update` / 推荐资源存在；下载不自动激活；切换走健康检查 | 代码 `download_engine`、`activate_engine`；设置页「检查更新」 | 未截到真实更新失败回滚；缺 DLL 未注入 |
| A05 | 通过 | 模型/结果/音色路径写入 config 并在重启后使用 | `config.json` `modelsRoot/resultsDir/voiceDir`；kokoro 与结果目录文件 | 用户改路径后引擎 `/v1/ui/models-root` 同步未抓 HTTP |
| A06 | 通过 | 本软件引擎 8082，健康 ok/cuda；启动随应用；停止只杀 owned | 历史 `health8082`；`server-record.json` 曾记录 8082；8080/8081 未动 | 端口冲突时换端口的 UI 提示未单独截图（代码 `find_free_port`） |
| A07 | 部分通过 | 默认 lazy、maxLoaded=1、idle 5 分钟；手动释放 API ok | 状态栏「模型按需加载 · 空闲 5 分钟释放」；`unloadApi=ok` | **没有**空等 5 分钟观察自动卸载 |
| A08 | 通过（口径已标明） | 应用 RSS / 引擎进程 RSS / 整卡 GPU；卸载前后整卡采样 | `desktop-skill-verify.json` 46792→46758 MiB；`gpuScope=adapter`；当前空载整卡约 5860 MiB（`native-verify.json`，其他程序已少） | 进程显存 WDDM 不可用。不得把整卡差值写成引擎占用 |
| A09 | 部分通过 | 已安装页并行扫描后列出 Citrinet ASR、Kokoro 82M；目录页可浏览量化包 | `native-models.png`、`native-models-catalog.png` | 本轮未截完整下载进度/取消/失败重试。安装判定要求包内文件齐全 |
| A10 | 部分通过 | **UI 闭环 TTS**：结果 WAV + 播放器 RTF | `s-speech.png` 生成结果 539 ms、RTF 0.038576；`C:\Users\YuanTong\Music\AudioDesk\2026-10-17\tts_a0008845\speech.wav`（670 844，20:39:25）；`tts_f213b26b\speech.wav` 同时刻任务清单 | 克隆/声音设计未另存独立成功文件。直接 curl 的 `verify\kokoro-zh.wav` **不算** UI 闭环 |
| A11 | 通过（用于创作 UI 闭环） | 音色库行内「用于创作」切到声音克隆并写入参考音色 | `native-speech-after-use.png` 文案「已选择音色 audiodesk_verify_b，将用于声音克隆」；删除确认弹层 `native-voices-dialog.png` | 覆盖导入冲突对话框未再截。本机无克隆模型，克隆页量化显示未安装 |
| A12 | 通过（Citrinet 小模型 UI 闭环） | 音频处理选择 Citrinet ASR Q8_0 + `zf_xiaobei_sample.wav` → 队列完成 → 结果区文本 + TXT/JSON | `C:\Users\YuanTong\Music\AudioDesk\2026-10-17\asr_e889992c\transcript.txt`、`transcript.json`、`task.json`；UI 文本 `nhau, churchi university the joa in sia.` | Citrinet 偏英文识别，中文样本转写质量差。有时间戳才导出字幕，本条结果未带可用字幕 |
| A13 | 部分通过 | 增强降噪走内置峰值归一化 UI 闭环；变声/分离/对齐仍无对应已装模型 | `C:\Users\YuanTong\Music\AudioDesk\2026-10-17\enhance_6affef03\enhanced.wav`、`source.wav`、`task.json`；`native-audio.png` 可试听处理前后 | 变声/分离/对齐未生成成功文件。ACE-Step 等大包未下载 |
| A14 | 接口已适配 | `MusicPage` → `/v1/tasks/run` | `s-music.png` | 无音乐模型，无生成文件 |
| A15 | 部分通过 | 队列、跨页、快照、取消请求；`beginOperation` 随 enqueue | `src/lib/queue.ts`；历史 `task.json` | 取消不等于 HTTP abort 已按代码实现；**未**在推理中途点取消并证明引擎侧停止 |
| A16 | 通过 | 结果目录 bundle、pending wav、重启 lastPage、草稿 | `tts_* /task.json`+`speech.wav`；启动回到音频处理 | IndexedDB 内容未用开发者工具导出对照 |
| A17 | 通过 | 关闭隐藏、进程仍在、单实例恢复 | `native-verify.json` closeToTray / singleInstance | 托盘右键「显示/退出」未鼠标点击 |
| A18 | 通过（范围注明） | CLI `--silent` 与配置 `silentStart` 均隐藏主窗；两开关独立 | `native-verify.json`；`01b-settings.png` | 未做实际登录开机；当前未写入 Run 键 |
| A19 | 部分通过 | `request_exit` 停 owned 服务；Job Object；退出确认改 Dialog | 停止 owned 后只剩 28296 | 任务进行中退出三选一未截图；托盘「退出」未点 |
| A20 | 通过 | 四类受控故障弹窗 + 操作失败就近 + 复制日志；发布包已关注入 | `f-*.png`；收口 `01b-settings.png` | 真实磁盘 ACL 拒绝写入未测，储存故障为 sessionStorage 注入 |
| A21 | 通过 | 本轮 `npm run typecheck` 退出 0；`npx tauri build` 成功写出 22:57:15 exe 与 NSIS | 文首产物路径 | 本轮未重跑 vitest / cargo test |

---

## 四、资源与版本

- GPU：NVIDIA GeForce RTX 4090，驱动 617.14。`nvidia-smi memory.used` 为**整卡**。卸载前后 46792 / 46758 MiB。当前验证时空载约 5860 MiB。
- 引擎进程显存：WDDM 下 `nvidia-smi` 无进程归因。
- 后端：cuda，健康 `ui_management=true`。默认端口 8080 被占用时使用 8082。
- 客户端 0.1.0。

---

## 五、监督复验建议

1. 直接运行 `E:\vibeRepo\AudioDesk\src-tauri\target\release\audiodesk.exe`（22:57:15），确认设置首页是「常规」而不是诊断注入。
2. 需要复验故障注入时：`$env:AUDIODESK_DIAGNOSTICS='1'` 再启动，不要改源码。
3. 不要杀死 pid 23680 / 28296（用户独立引擎 `E:\audio-v0.9.1`）。当前交付窗口：audiodesk 64612，owned audiocpp 51372 @ 8082。
4. 视觉对照用 `logs/visual-20261017/native-*.png` 与同目录 `design-*.png`，不要用 21:18 旧 exe 截图。
5. 打开下拉点页面内 combobox；标题栏齿轮 `aria-label=设置` 与侧栏「设置」不是同一个按钮。
