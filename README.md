# AudioDesk

Windows 桌面客户端，面向 [audio.cpp](https://github.com/0xShug0/audio.cpp)。

Tauri 2 + React 19。提供引擎安装与服务控制、模型管理、语音创作、音色库、音频处理、音乐创作和后台任务。引擎、模型与结果目录在设置中管理；关闭窗口默认进入托盘，Ctrl+Shift+Q 退出。

语音创作可从音色库选择常用音色，也可选择临时参考音频并填写对应参考文本。临时音频支持文件选择、录音与试听，仅在点击“保存到音色库”后加入常用音色。声音克隆提供临时参考入口，文字配音按模型包能力显示；Qwen3 的参考克隆使用 Base 包。选中的音频会转换为 PCM16 单声道 WAV 保存在应用缓存，供草稿、历史复用和重试使用。参考文本可通过已有转录模型加入队列生成初稿。

设置 → 默认模型可分别指定转录、配音、克隆、声音设计、转换、分离、增强、对齐和音乐的模型与量化包，标明安装状态。修改后下次打开对应页面时应用，页面内手动更换和历史复用仍会保留。默认转录模型也用于“从转录生成初稿”；未指定时优先沿用转录页所选的已安装包，再从完整 ASR 目录查找已安装模型（包括 Qwen3-ASR）。明确指定的默认包缺失时提示下载，不会替换成其他模型。旧版配置无需手动迁移。

模型和量化包下拉列表优先显示已安装项，右侧以绿色“已安装”或灰色“未安装”标明状态，收起后也显示当前选择的标记。切换模型时优先选择该模型已安装的量化包；安装状态按当前操作兼容的包判断，扫描完成前不标记。此标记表示模型所需文件已就绪，实际运行还需对应引擎和硬件支持。

点击开始生成或处理后，右侧结果区立即出现任务卡片，显示排队、处理、完成、失败或取消状态；完成后在同一张卡片中试听音频或校对转录文本。可直接取消任务、重试失败任务、恢复保存失败的结果。新任务在顶部，旧结果继续保留，历史记录可分批展开查看。

## Agent 快速使用（直接复制给 Agent 一条龙部署）

将下方代码块内容**完整复制并发送给任意 Agent**（Claude Code、Codex、Antigravity、Cursor 等），即可让它自动完成「GitHub 下载安装包 → 静默安装与启动 → 接入 MCP → 部署 `audio.cpp` 引擎 → 按需下载模型 → 开始音频创作」全流程：

```text
请帮我在当前 Windows 电脑上全自动下载、安装、部署并接入 AudioDesk（GitHub: ytton/AudioDesk），作为我的本地音频/语音/音效/音乐 Agent 工具使用：

1. 安装与启动 AudioDesk
   - 先检查本机是否已安装 `%LOCALAPPDATA%\AudioDesk\audiodesk.exe`。
   - 如未安装，用 PowerShell 查询 `https://api.github.com/repos/ytton/AudioDesk/releases/latest`，找到文件名匹配 `*x64-setup.exe` 的资产下载到临时目录，执行 `Start-Process -FilePath <安装包> -ArgumentList "/S" -Wait` 完成静默安装。
   - 读取 `%LOCALAPPDATA%\AudioDesk\config.json`（如存在）中的 `mcp` 配置（默认 `host: 127.0.0.1`、`port: 8788`、`accessToken`）。若本地 MCP 端口未就绪，启动 `%LOCALAPPDATA%\AudioDesk\audiodesk.exe` 并轮询等待 `http://127.0.0.1:8788/mcp`（或配置中的地址）能响应 JSON-RPC `initialize`。

2. 接入 AudioDesk MCP（HTTP Streamable）
   - 将 AudioDesk 接入你的 MCP 客户端配置（`type: "http"`, `url: "http://127.0.0.1:8788/mcp"`；若绑定的不是 `127.0.0.1`，请求头附加 `Authorization: Bearer <accessToken>`），或直接通过 HTTP POST JSON-RPC 调用：先发 `initialize`，保留响应头 `Mcp-Session-Id`，再发 `notifications/initialized`，之后携带 `Mcp-Session-Id` 调用 `tools/list` 与 `tools/call`。

3. 自动部署 audio.cpp 推理引擎并启动服务
   - 调用 MCP 工具 `get_engine_status(checkUpdate: true)` 检查硬件推荐后端与 `audio.cpp` 状态。
   - 若未安装或需要升级，调用 `update_engine()` 自动匹配当前硬件下载安装并激活，返回 `taskId` 后用 `get_task(taskId)` 轮询 `downloadPercent` / `downloadMessage` 直到 `status == "completed"`。
   - 若服务未就绪，调用 `manage_engine(action: "start_service")` 启动服务（默认使用 18080 端口，避免与 8080 冲突）。

4. 反问用户所需功能，并按硬件条件匹配下载最合适模型
   - 先调用 `list_models()` 查看当前各能力已安装的模型；**不要未询问就直接全量下载所有大模型**。
   - 向我展示当前已安装的模型（如为空则提示尚未安装），并**主动反问我本次打算使用哪些功能**（可多选，例如：1. 文字配音与声音克隆 `tts`/`clone`；2. AI 音色设计 `design`；3. YuE2 音乐生成/纯音乐/翻唱 `music`；4. 音效生成 `sfx`；5. 语音转录 `asr` / 人声伴奏分离 `separate` / 降噪增强 `enhance` / 声音转换 `vc`）。
   - 根据我的选择，结合刚才 `get_engine_status` 返回的硬件信息（GPU 显存大小、CUDA/CPU 后端）与 `list_models(operation=...)` 中的包体积和 `recommendedPackage`，挑选**最合适该硬件与画质/速度平衡的模型与量化包**（说明推荐理由并优先选推荐包；如果选中翻唱/转谱记得同步检查 `sheetsage2_orig`），调用 `download_model(model: "<packageId>")` 并用 `get_task(taskId)` 轮询进度直到 `completed`。
   - 下载完成后，可调用 `set_default_model(operation: "...", model: "<packageId>")` 将其设为对应功能的默认模型（用 `get_default_models()` 核对）。

5. 任务执行规范与最终汇报
   - 所有 `update_engine`、`download_model`、`submit_*`、`transcribe_music_score` 工具返回 `taskId` 后都必须调用 `get_task(taskId)` 轮询直到 `completed` / `failed` / `cancelled`，输出文件在 `resultPath` / `tracks` / `resultDir`，文本结果在 `textResult`。
   - 完成引擎和所选模型部署后，向我汇报：AudioDesk 版本与 MCP 地址、`audio.cpp` 引擎版本与后端、已安装并设为默认的模型列表，然后让我直接提音频创作需求即可。
```

<details>
<summary>展开查看手动配置参数、PowerShell 安装脚本与全部 MCP 工具清单</summary>

- **静默安装脚本（PowerShell）**：
  - `Invoke-RestMethod "https://api.github.com/repos/ytton/AudioDesk/releases/latest"` 获取最新 `*x64-setup.exe` 资产并 `Start-Process ... -ArgumentList "/S" -Wait` 安装到 `%LOCALAPPDATA%\AudioDesk\audiodesk.exe`。
- **MCP 通用 JSON 配置**（配置读取自 `%LOCALAPPDATA%\AudioDesk\config.json` 的 `mcp` 字段）：
  - `type`: `"http"`，`url`: `"http://127.0.0.1:8788/mcp"`（局域网访问需在 `headers.Authorization` 填 `Bearer <mcp.accessToken>`）。
- **全部 28 个 MCP 工具**：
  - 引擎与配置：`app_status`、`get_engine_status`、`update_engine`、`manage_engine`、`list_models`、`download_model`、`get_default_models`、`set_default_model`
  - 语音与音色：`list_voices`、`add_voice`、`save_voice_card`、`update_voice`、`export_voice_card`、`delete_voice`、`submit_tts`、`submit_voice_design`
  - 音效与音乐：`submit_sfx`、`get_music_generation_guide`、`list_loras`、`submit_music`、`transcribe_music_score`、`edit_music_score`
  - 音频处理与队列：`submit_transcription`、`submit_audio_enhance`、`submit_audio_separation`、`submit_voice_conversion`、`get_task`、`list_tasks`

</details>

## 运行

开发：

```
npm install
npm run catalog
python scripts/gen-icons.py
npm run tauri dev
```

发布构建：

```
npm run tauri build
```

需要 Node.js、Rust/Cargo 和 Windows C++ 构建工具。Cargo 不在 PATH 时先加入 `%USERPROFILE%\.cargo\bin`。

可执行文件：`src-tauri/target/release/audiodesk.exe`

安装包：`src-tauri/target/release/bundle/nsis/AudioDesk_0.1.0_x64-setup.exe`

默认数据目录：`%LOCALAPPDATA%\AudioDesk`  
结果目录：`%USERPROFILE%\Music\AudioDesk`

生成结果先写入应用数据目录中的 `cache\.pending`。最终结果目录不可写时，任务抽屉可选择新目录重新保存；语音分段失败可从历史重试并复用成功片段。暂存目录目前保留供恢复使用。

验证命令：`npm test`、`npm run build`、在 `src-tauri` 执行 `cargo test --lib`。实际测试范围和待验证事项见 [本轮验收记录](docs/acceptance-20261018.md)。内置峰值归一化用于调整音量，模型降噪需要另外安装支持增强的模型。

模型管理在每个量化包旁显示模型大小，包含该包声明的共享文件。内置大小数据可离线查看，服务可用时用其大小查询结果更新；无法取得大小时显示“大小未知”。维护目录后可运行 `npm run catalog:sizes` 从 Hugging Face 文件元数据刷新内置数据，不下载模型权重。

语音、音频和音乐处理时，所选模型未安装会弹出“下载 / 取消”确认框。点击下载会进入模型管理，展开并定位到选中的量化包，直接开始下载；已有下载任务会复用。模型行显示下载进度并支持取消，离开页面后任务继续运行。

Kokoro 等英文 G2P 需要 `espeak-ng.dll` 与 `espeak-ng-data`。启动服务时会把引擎目录加入 PATH，并在存在时设置 `ESPEAK_DATA_PATH`。中文 Kokoro 使用包内 `g2p/zh.json`，不依赖 eSpeak。
