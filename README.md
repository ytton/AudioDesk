# AudioDesk

在本机完成配音、音色克隆、写歌、音效、转录和人声分离的 Windows 桌面软件，基于 [audio.cpp](https://github.com/0xShug0/audio.cpp)。

**[下载最新版](https://github.com/ytton/AudioDesk/releases/latest)**

![AudioDesk 工作台](docs/images/workspace.webp)

<table>
<tr>
<td width="50%"><img src="docs/images/speech.webp" alt="语音创作"><br><b>语音创作</b>：内置音色、克隆音色和声音设计，支持批量配音</td>
<td width="50%"><img src="docs/images/music.webp" alt="音乐创作"><br><b>音乐创作</b>：写歌、翻唱，可挂载自己训练的 LoRA</td>
</tr>
<tr>
<td width="50%"><img src="docs/images/lora.webp" alt="LoRA 训练"><br><b>LoRA 训练</b>：批量打标、训练、入库在一页完成</td>
<td width="50%"><img src="docs/images/models.webp" alt="模型管理"><br><b>模型管理</b>：按需下载，或导入本地 GGUF</td>
</tr>
<tr>
<td width="50%"><img src="docs/images/library-dark.webp" alt="作品与任务"><br><b>作品与任务</b>：全部结果可搜索、收藏和继续处理（深色模式）</td>
<td width="50%"><img src="docs/images/player-dark.webp" alt="播放器"><br><b>播放器</b>：独立窗口，歌词跟随播放（深色模式）</td>
</tr>
</table>

<sub>截图使用演示数据。</sub>

Tauri 2 + React 19。提供引擎安装与服务控制、模型管理、语音创作、音色库、音频处理、音乐创作和后台任务。引擎、模型与结果目录在设置中管理；关闭窗口默认进入托盘，Ctrl+Shift+Q 退出。

语音创作可从音色库选择常用音色，也可选择临时参考音频并填写对应参考文本。临时音频支持文件选择、录音与试听，仅在点击“保存到音色库”后加入常用音色。声音克隆提供临时参考入口，文字配音按模型包能力显示；Qwen3 的参考克隆使用 Base 包。选中的音频会转换为 PCM16 单声道 WAV 保存在应用缓存，供草稿、历史复用和重试使用。参考文本可通过已有转录模型加入队列生成初稿。

设置 → 默认模型可分别指定转录、配音、克隆、声音设计、转换、分离、增强、对齐和音乐的模型与量化包，标明安装状态。修改后下次打开对应页面时应用，页面内手动更换和历史复用仍会保留。默认转录模型也用于“从转录生成初稿”；未指定时优先沿用转录页所选的已安装包，再从完整 ASR 目录查找已安装模型（包括 Qwen3-ASR）。明确指定的默认包缺失时提示下载，不会替换成其他模型。旧版配置无需手动迁移。

模型和量化包下拉列表优先显示已安装项，右侧以绿色“已安装”或灰色“未安装”标明状态，收起后也显示当前选择的标记。切换模型时优先选择该模型已安装的量化包；安装状态按当前操作兼容的包判断，扫描完成前不标记。此标记表示模型所需文件已就绪，实际运行还需对应引擎和硬件支持。

点击开始生成或处理后，右侧结果区立即出现任务卡片，显示排队、处理、完成、失败或取消状态；完成后在同一张卡片中试听音频或校对转录文本。可直接取消任务、重试失败任务、恢复保存失败的结果。新任务在顶部，旧结果继续保留，历史记录可分批展开查看。

## 界面与快捷键

打开后进入**工作台**：直接写台词、歌曲描述或音效描述，再到对应页面选模型；首次使用会依次提示安装引擎、下载模型、开始创作。**作品与任务**汇总全部结果，可按类型、状态、文字搜索，支持收藏、批量清理（跳过收藏和进行中的任务，不删除磁盘文件）和重新保存。底部播放条跨页面保持播放，任务托盘显示进度。

作品、任务、音色、模型和 LoRA 都可以右键操作：播放、复用参数、复制或另存文件、打开所在位置等。

结果卡片上的“继续处理”可把一段音频直接送去转录、分离、增强、声音转换、翻唱或制作音色卡。语音创作支持导入 TXT、Markdown、SRT 台词，并可按行批量生成；带时间戳的转录结果可导出 SRT、VTT、LRC、CSV。

外观在 设置 → 外观 中调整：跟随系统、浅色、深色，五种强调色，以及侧栏宽窄。

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl+K` | 搜索页面、操作和作品 |
| `Ctrl+1` … `Ctrl+9` | 按侧栏顺序切换页面 |
| `Ctrl+,` | 设置 |
| `Ctrl+B` | 收起或展开侧栏 |
| `Ctrl+J` | AI 助手 |
| `Ctrl+Enter` | 在创作页提交任务 |
| `空格` | 播放或暂停（未在输入时） |
| `Ctrl+/` | 查看全部快捷键 |

## Agent 能做什么

Agent 通过 MCP 可以配音、克隆、换音色、设计声音、写歌翻唱、做音效、分离降噪、转录对齐，也能管理音色库和训练 LoRA。任务和结果都会出现在软件里，和手动操作的记录放在一起。

- 克隆：`submit_tts` 传 `voiceId` 用音色库里的声音，或传 `referenceAudio` 照着一段录音念。请只克隆你有权使用的声音。
- 换音色：台词不变，换个 `voiceId` 再念一遍；要保留原录音的语气和节奏，用 `submit_voice_conversion`。
- 训练：`manage_lora_training` 从扫描歌曲、写标注一直做到收入 LoRA 库。

## LoRA 训练

在「LoRA 训练」页按 ① 打标 → ② 训练 → ③ 入库 的顺序操作，训练 YuE2 的 AR + NAR 双轨 LoRA。

- 需要 NVIDIA 显卡和训练套件（约 7.3 GB）。训练器还依赖 CUDA 13 运行库 `cublas64_13.dll`：会自动借用已装引擎或 NVIDIA 工具包里的，都没有时在训练页点「安装显卡运行库」（约 430 MB）。
- 歌词识别前建议保留「先人声分离」，带伴奏直接转录错字很多；训练前请人工核对歌词。
- 入库时会把训练器权重转换成 audio.cpp 能加载的格式（张量名与缩放倍率）；请用「收入 LoRA 库 / 挂载试听」，不要直接挂载训练目录里的原始文件。
- 每个检查点约 1 GB（含续训数据），预设会保存 10 个。停止后可从最近的检查点续训。

## 模型署名

音乐创作支持 ACE Music v1 Flash，模型由 [ACE Music](https://acemusic.ai) 提供，使用 [ACE Music v1 Flash Community License Agreement](https://huggingface.co/ACE-Music/ACE-Music-V1-Flash/blob/main/LICENSE)，对商用和对外提供音乐生成服务另有条件，使用前请阅读。

## Agent 快速使用（直接复制给 Agent 一条龙部署）

将下方代码块内容**完整复制并发送给任意 Agent**（Claude Code、Codex、Antigravity、Cursor 等），即可让它自动完成「GitHub 下载安装包 → 静默安装与启动 → 接入 MCP → 部署 `audio.cpp` 引擎 → 按需下载模型 → 开始音频创作」全流程：

```text
请帮我在当前 Windows 电脑上全自动下载、安装、部署并接入 AudioDesk（GitHub: ytton/AudioDesk），作为我的本地音频/语音/音效/音乐 Agent 工具使用：

1. 先体检电脑磁盘与硬件配置，并询问用户安装位置（避免挤爆 C 盘）
   - 在执行任何下载前，先用 PowerShell 检查本机各盘符可用空间（`Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{N='FreeGB';E={[math]::Round($_.Free/1GB,1)}}`）以及显卡/CUDA 状态（如 `nvidia-smi` 或 WMI `Win32_VideoController`）。
   - 向我简要汇报各磁盘剩余空间与显卡情况，并**主动反问我希望把程序、引擎和模型放到哪个磁盘/目录**（尤其是模型与引擎合计往往需要数十 GB 空间，若 C 盘空间紧张，建议我选择 D/E 等数据盘目录，如 `D:\AudioDesk\app`、`D:\AudioDesk\engines`、`D:\AudioDesk\models`、`D:\AudioDesk\results`）。

2. 安装并配置 AudioDesk（按用户所选磁盘 + 优先国内下载）
   - 先检查是否已安装 `audiodesk.exe`（默认 `%LOCALAPPDATA%\AudioDesk\audiodesk.exe` 或用户指定目录）。
   - 如未安装，用 PowerShell 查询 `https://api.github.com/repos/ytton/AudioDesk/releases/latest` 找到匹配 `*x64-setup.exe` 的资产直链 `<url>`；**下载安装包时优先尝试国内加速镜像** `https://ghfast.top/<url>` 或 `https://gh-proxy.com/<url>`，失败再回退直连 `<url>`，下载到临时目录后执行 `Start-Process -FilePath <安装包> -ArgumentList "/S /D=<软件目录>" -Wait`（如需装到自定义目录，`/D=` 必须是最后一个参数且路径不加引号；装默认位置直接 `/S`）。
   - 若用户为引擎/模型/结果指定了自定义盘符目录，在首次启动前先在 `%LOCALAPPDATA%\AudioDesk\config.json` 中预设（或合并）`engine.installRoot`、`paths.modelsRoot`、`paths.resultsDir`，确保后续下载全部落到用户指定的磁盘，而不是全堆在 C 盘。
   - 读取 `%LOCALAPPDATA%\AudioDesk\config.json` 中的 `mcp` 配置（默认 `host: 127.0.0.1`、`port: 8788`、`accessToken`）。若本地 MCP 端口未就绪，启动 `audiodesk.exe` 并轮询等待 `http://127.0.0.1:8788/mcp`（或配置中的地址）能响应 JSON-RPC `initialize`。

3. 接入 AudioDesk MCP（HTTP Streamable）
   - 将 AudioDesk 接入你的 MCP 客户端配置（`type: "http"`, `url: "http://127.0.0.1:8788/mcp"`；若绑定的不是 `127.0.0.1`，请求头附加 `Authorization: Bearer <accessToken>`），或直接通过 HTTP POST JSON-RPC 调用：先发 `initialize`，保留响应头 `Mcp-Session-Id`，再发 `notifications/initialized`，之后携带 `Mcp-Session-Id` 调用 `tools/list` 与 `tools/call`。

4. 按真实显卡硬件自动部署匹配的 audio.cpp 推理引擎并启动服务
   - 调用 MCP 工具 `get_engine_status(checkUpdate: true)` 检查硬件推荐后端（`hardware.recommendedBackend`、`cudaDriver`）与 `audio.cpp` 状态（AudioDesk 默认开启 `preferChinaMirror: true`，引擎与模型都会优先走国内镜像并自动回退官方源）。
   - 若未安装，或硬件有 NVIDIA GPU（推荐 `cuda`）但当前却装着 CPU 版引擎导致硬件与引擎不匹配，请调用 `update_engine(backend: "<hardware.recommendedBackend>", force: true)` 安装正确 GPU/CPU 版本的最新引擎，并用 `get_task(taskId)` 轮询 `downloadPercent` / `downloadMessage` 直到 `status == "completed"`。
   - 若服务未就绪，调用 `manage_engine(action: "start_service")` 启动服务（默认使用 18080 端口，避免与 8080 冲突）。

5. 反问用户所需功能，并按硬件条件从国内镜像优先下载最合适模型
   - 先调用 `list_models()` 查看当前各能力已安装的模型；**不要未询问就直接全量下载所有大模型**。
   - 向我展示当前已安装的模型（如为空则提示尚未安装），并**主动反问我本次打算使用哪些功能**（可多选，例如：1. 文字配音与声音克隆 `tts`/`clone`；2. AI 音色设计 `design`；3. YuE2 音乐生成/纯音乐/翻唱 `music`；4. 音效生成 `sfx`；5. 语音转录 `asr` / 人声伴奏分离 `separate` / 降噪增强 `enhance` / 声音转换 `vc`）。
   - 根据我的选择，结合刚才 `get_engine_status` 返回的硬件信息（GPU 显存大小、CUDA/CPU 后端）与 `list_models(operation=...)` 中的包体积和 `recommendedPackage`，挑选**最合适该硬件与画质/速度平衡的模型与量化包**（说明推荐理由并优先选推荐包；如果选中翻唱/转谱记得同步检查 `sheetsage2_orig`），调用 `download_model(model: "<packageId>")`（默认优先走 `hf-mirror.com` 国内镜像，失败自动回退官方源）并用 `get_task(taskId)` 轮询进度直到 `completed`。
   - 同时可询问我是否需要开通**免付费 API 的本地歌词/台词翻译模型**（如 `qwen2_5_3b_q4_k_m` 约 2 GB 或混元翻译 `hy_mt1_5_1_8b_q4_k_m` 约 1 GB）；需要的话可调用 `setup_local_llm(action: "install")` 自动部署，用完闲置会自动释放显存。
   - 下载完成后，可调用 `set_default_model(operation: "...", model: "<packageId>")` 将其设为对应功能的默认模型（用 `get_default_models()` 核对）。

6. 任务执行规范与最终汇报
   - 所有 `update_engine`、`download_model`、`submit_*`、`transcribe_music_score` 工具返回 `taskId` 后都必须调用 `get_task(taskId)` 轮询直到 `completed` / `failed` / `cancelled`，输出文件在 `resultPath` / `tracks` / `resultDir`，文本结果在 `textResult`。
   - 完成引擎和所选模型部署后，向我汇报：AudioDesk 安装目录与版本、MCP 地址、引擎与模型所在磁盘路径、`audio.cpp` 引擎版本与实际后端，以及已安装并设为默认的模型列表，然后让我直接提音频创作需求即可。
```

<details>
<summary>展开查看手动配置参数、PowerShell 安装脚本与全部 MCP 工具清单</summary>

- **静默安装脚本（PowerShell）**：
  - `Invoke-RestMethod "https://api.github.com/repos/ytton/AudioDesk/releases/latest"` 获取最新 `*x64-setup.exe` 资产并 `Start-Process ... -ArgumentList "/S" -Wait` 安装到 `%LOCALAPPDATA%\AudioDesk\audiodesk.exe`。
- **MCP 通用 JSON 配置**（配置读取自 `%LOCALAPPDATA%\AudioDesk\config.json` 的 `mcp` 字段）：
  - `type`: `"http"`，`url`: `"http://127.0.0.1:8788/mcp"`（局域网访问需在 `headers.Authorization` 填 `Bearer <mcp.accessToken>`）。
- **全部 32 个 MCP 工具**：
  - 引擎与配置：`app_status`、`get_engine_status`、`update_engine`、`manage_engine`、`list_models`、`download_model`、`get_default_models`、`set_default_model`、`get_local_llm_status`、`setup_local_llm`
  - 语音与音色：`list_voices`、`add_voice`、`save_voice_card`、`update_voice`、`export_voice_card`、`delete_voice`、`submit_tts`、`submit_voice_design`
  - 音效与音乐：`submit_sfx`、`get_music_generation_guide`、`list_loras`、`submit_music`、`transcribe_music_score`、`edit_music_score`、`manage_lora_training`
  - 音频处理与队列：`submit_transcription`、`submit_audio_enhance`、`submit_audio_separation`、`submit_voice_conversion`、`submit_audio_align`、`get_task`、`list_tasks`

</details>

## 运行

需要 Node.js、Rust/Cargo 和 Windows C++ 构建工具。Cargo 不在 PATH 时先加入 `%USERPROFILE%\.cargo\bin`。

开发：

```
npm install
npm run tauri dev
```

只看界面可运行 `npm run dev`，在浏览器打开 `http://localhost:1420`，此时使用示例数据，不会调用真实引擎；地址后加 `?empty` 可查看全新安装的状态。项目放在网络共享盘时改用 `npm run dev:share`。

发布构建：

```
npm run tauri build
```

可执行文件：`src-tauri/target/release/audiodesk.exe`

安装包：`src-tauri/target/release/bundle/nsis/AudioDesk_0.2.6_x64-setup.exe`

发布新版本：改好各处版本号、提交并推送 `vX.Y.Z` 标签后运行

```
npm run release -- --notes 发布说明.md
npm run release -- --notes 发布说明.md --skip-build --publish
```

第一条打包、签名并生成 `latest.json`，第二条上传到 GitHub Releases。软件内更新读取最新 Release 里的 `latest.json`，所以每次发布都要带上它。签名私钥默认从仓库旁边的 `AudioDesk-keys` 目录读取，可用 `AUDIODESK_UPDATER_KEY` 指定；自行分发修改版时请用 `npx tauri signer generate` 生成自己的密钥，并替换 `tauri.conf.json` 里的公钥和更新地址。

默认数据目录：`%LOCALAPPDATA%\AudioDesk`  
结果目录：`%USERPROFILE%\Music\AudioDesk`

生成结果先写入应用数据目录中的 `cache\.pending`。最终结果目录不可写时，“作品与任务”可选择新目录重新保存；语音分段失败可从历史重试并复用成功片段。暂存目录目前保留供恢复使用。

验证命令：`npm test`、`npm run build`、在 `src-tauri` 执行 `cargo test --lib`。实际测试范围和待验证事项见 [本轮验收记录](docs/acceptance-20261018.md)。内置峰值归一化用于调整音量，模型降噪需要另外安装支持增强的模型。

模型管理在每个量化包旁显示模型大小，包含该包声明的共享文件。内置大小数据可离线查看，服务可用时用其大小查询结果更新；无法取得大小时显示“大小未知”。内置目录和大小数据保存在 `src/data`。

语音、音频和音乐处理时，所选模型未安装会弹出“下载 / 取消”确认框。点击下载会进入模型管理，展开并定位到选中的量化包，直接开始下载；已有下载任务会复用。模型行显示下载进度并支持取消，离开页面后任务继续运行。

Kokoro 等英文 G2P 需要 `espeak-ng.dll` 与 `espeak-ng-data`。启动服务时会把引擎目录加入 PATH，并在存在时设置 `ESPEAK_DATA_PATH`。中文 Kokoro 使用包内 `g2p/zh.json`，不依赖 eSpeak。

## 许可

AudioDesk 的代码使用 [MIT 协议](LICENSE)，可以自由使用、修改和分发，保留版权声明即可。

- 推理引擎 [audio.cpp](https://github.com/0xShug0/audio.cpp) 使用 Apache 2.0 协议，由软件单独下载，不包含在本仓库中。
- 各模型沿用原作者的协议，部分不允许商用或另有条件，使用前请查看 [audio.cpp 整理的模型协议列表](https://github.com/0xShug0/audio.cpp/blob/main/docs/model_licenses.md)。
- 模型图标和名称归各自权利人所有，仅用于标识。
