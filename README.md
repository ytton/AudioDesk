# AudioDesk

Windows 桌面客户端，面向 [audio.cpp](https://github.com/0xShug0/audio.cpp)。

Tauri 2 + React 19。提供引擎安装与服务控制、模型管理、语音创作、音色库、音频处理、音乐创作和后台任务。引擎、模型与结果目录在设置中管理；关闭窗口默认进入托盘，Ctrl+Shift+Q 退出。

语音创作可从音色库选择常用音色，也可选择临时参考音频并填写对应参考文本。临时音频支持文件选择、录音与试听，仅在点击“保存到音色库”后加入常用音色。声音克隆提供临时参考入口，文字配音按模型包能力显示；Qwen3 的参考克隆使用 Base 包。选中的音频会转换为 PCM16 单声道 WAV 保存在应用缓存，供草稿、历史复用和重试使用。参考文本可通过已有转录模型加入队列生成初稿。

设置 → 默认模型可分别指定转录、配音、克隆、声音设计、转换、分离、增强、对齐和音乐的模型与量化包，标明安装状态。修改后下次打开对应页面时应用，页面内手动更换和历史复用仍会保留。默认转录模型也用于“从转录生成初稿”；未指定时优先沿用转录页所选的已安装包，再从完整 ASR 目录查找已安装模型（包括 Qwen3-ASR）。明确指定的默认包缺失时提示下载，不会替换成其他模型。旧版配置无需手动迁移。

模型和量化包下拉列表优先显示已安装项，右侧以绿色“已安装”或灰色“未安装”标明状态，收起后也显示当前选择的标记。切换模型时优先选择该模型已安装的量化包；安装状态按当前操作兼容的包判断，扫描完成前不标记。此标记表示模型所需文件已就绪，实际运行还需对应引擎和硬件支持。

点击开始生成或处理后，右侧结果区立即出现任务卡片，显示排队、处理、完成、失败或取消状态；完成后在同一张卡片中试听音频或校对转录文本。可直接取消任务、重试失败任务、恢复保存失败的结果。新任务在顶部，旧结果继续保留，历史记录可分批展开查看。

## Agent 快速使用（GitHub 下载安装 · MCP 全自动部署一条龙）

AudioDesk 内置本地 HTTP Streamable MCP 服务，支持外部 Agent（Claude Code、Codex、Antigravity、ZCode 等）直接连接并全权接管 **应用安装 → 引擎部署 → 模型下载 → 默认模型配置 → 音频/语音/音效/音乐生成** 全流程，无需用户手动点界面。

### 1. 一键从 GitHub 下载、静默安装并启动 AudioDesk（Windows PowerShell）

可直接把以下命令或本节链接交给 Agent 执行（默认仅使用 Windows 内置 PowerShell 从 [ytton/AudioDesk Releases](https://github.com/ytton/AudioDesk/releases) 获取最新正式版 NSIS 安装包，静默安装到当前用户目录 `%LOCALAPPDATA%\AudioDesk\audiodesk.exe`）：

```powershell
# 1) 查询 GitHub 最新正式版并下载安装包
$rel = Invoke-RestMethod "https://api.github.com/repos/ytton/AudioDesk/releases/latest"
$asset = $rel.assets | Where-Object { $_.name -like "*x64-setup.exe" } | Select-Object -First 1
if (-not $asset) { throw "未找到 x64-setup.exe 安装包资产" }
$installer = Join-Path $env:TEMP $asset.name
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $installer

# 2) 静默安装并等待完成（installMode: currentUser -> %LOCALAPPDATA%\AudioDesk\audiodesk.exe）
Start-Process -FilePath $installer -ArgumentList "/S" -Wait

# 3) 启动客户端（启动后会自动拉起本地 MCP 服务 http://127.0.0.1:8788/mcp）
$exe = Join-Path $env:LOCALAPPDATA "AudioDesk\audiodesk.exe"
if (-not (Test-Path $exe)) { throw "未找到已安装程序: $exe" }
Start-Process -FilePath $exe
```

> 若 Agent 希望以源码方式启动最新开发版：
>
> ```powershell
> git clone https://github.com/ytton/AudioDesk.git
> cd AudioDesk
> npm install
> npm run tauri dev
> ```

### 2. 接入 AudioDesk MCP 服务

AudioDesk 启动后默认启用本机 MCP Server：

- **默认地址**：`http://127.0.0.1:8788/mcp`（Streamable HTTP JSON-RPC）
- **实时配置读取路径**：`%LOCALAPPDATA%\AudioDesk\config.json` 中的 `mcp` 字段（包含 `enabled`、`host`、`port`、`accessToken`）。本机 `127.0.0.1` 默认无需认证密钥；若用户改为局域网 IP，请在请求头附加 `Authorization: Bearer <mcp.accessToken>`。

通用 MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "audiodesk": {
      "type": "http",
      "url": "http://127.0.0.1:8788/mcp"
    }
  }
}
```

手动探测与初始化示例（PowerShell 验证服务已就绪）：

```powershell
$resp = Invoke-WebRequest -Uri "http://127.0.0.1:8788/mcp" -Method POST -ContentType "application/json" -Body (@{
  jsonrpc = "2.0"
  id = 1
  method = "initialize"
  params = @{
    protocolVersion = "2025-03-26"
    capabilities = @{}
    clientInfo = @{ name = "agent-bootstrap"; version = "1.0" }
  }
} | ConvertTo-Json -Depth 5)
$sessionId = $resp.Headers["Mcp-Session-Id"]
```

后续请求携带响应头 `Mcp-Session-Id: <sessionId>`，先发送 `notifications/initialized`，再调用 `tools/list` / `tools/call`。

### 3. Agent 全自动部署与生产一条龙步骤

连通 MCP 后，按下列工具顺序即可完成零人工干预部署与生成：

1. **检查硬件、引擎与当前状态**
   - 调用 `get_engine_status(checkUpdate: true)`（或先 `app_status`），获取本机推荐加速后端（如 `cuda` / `cpu`）、`audio.cpp` 是否已安装以及 GitHub 最新引擎资产包。
2. **自动下载安装并激活 `audio.cpp` 引擎**
   - 若 `installed` 为 `false` 或需要升级，调用 `update_engine()`（自动匹配当前硬件后端并下载安装，覆盖当前目录会自动停服并切换）。
   - 拿到返回的 `taskId` 后，用 `get_task(taskId)` 轮询 `downloadPercent` / `downloadMessage` 直到 `status == "completed"`。
3. **启动推理服务**
   - 调用 `manage_engine(action: "start_service")`，确认服务进入 `ready`（默认端口 `18080`，自动避开 `8080`）。
4. **检查并自动下载缺失模型**
   - 调用 `list_models()`（可按 `operation` 过滤，如 `tts` / `sfx` / `asr` / `music` / `separate` 等）。
   - 对未安装的模型调用 `download_model(model: "<packageId 或 family>")`，同样用 `get_task(taskId)` 轮询直到 `completed`。
5. **（可选）读取或设定各功能的默认模型**
   - 调用 `get_default_models()` 查看配置；调用 `set_default_model(operation: "...", model: "<packageId 或 family>")` 锁定默认模型（或传 `reset: true` 恢复自动选择）。
6. **提交创作 / 处理任务并取回文件**
   - 根据需求调用对应工具并用 `get_task(taskId)` 轮询，结果音频保存在返回的 `resultPath` / `tracks` / `resultDir`，转录文本在 `textResult`：
     - 引擎与配置：`app_status`、`get_engine_status`、`update_engine`、`manage_engine`、`list_models`、`download_model`、`get_default_models`、`set_default_model`
     - 语音与音色：`list_voices`、`add_voice`、`save_voice_card`、`update_voice`、`export_voice_card`、`delete_voice`、`submit_tts`、`submit_voice_design`
     - 音效与音乐：`submit_sfx`、`get_music_generation_guide`、`list_loras`、`submit_music`、`transcribe_music_score`、`edit_music_score`
     - 音频处理与队列：`submit_transcription`、`submit_audio_enhance`、`submit_audio_separation`、`submit_voice_conversion`、`get_task`、`list_tasks`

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
