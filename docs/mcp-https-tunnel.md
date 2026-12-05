# 临时 HTTPS MCP 连接

在「设置 → 对外 MCP 服务」中开启 MCP 服务，然后点击「临时 HTTPS 连接 → 生成 HTTPS 地址」。首次使用会从 Cloudflare 官方 GitHub 正式版下载适合当前 Windows 架构的 cloudflared，并校验发布文件的 SHA-256 和大小；后续复用已安装的组件。

连接经过公网 MCP 初始化检查后，才会显示可复制的 HTTPS 地址。将完整地址填写到支持 HTTP MCP 的客户端，也可以使用「复制配置」获取连接配置；不同客户端的配置入口可能不同。

每次开启都会创建独立的随机访问路径。完整地址包含本次访问凭据，请只交给可信客户端。该入口调用 AudioDesk 现有 MCP 工具；客户端仍需满足对应工具的运行条件，例如需要 AudioDesk 界面保持运行。该功能没有新增客户端登录或 OAuth 流程，客户端自身的授权要求需单独确认。

点击「停止连接」、修改 MCP 设置或退出 AudioDesk 后，旧连接失效。下次开启会生成新地址，不会自动恢复上次连接。下载或连接过程中也可以点击「停止连接」取消。

组件保存在 `%LOCALAPPDATA%\AudioDesk\tools\cloudflared\cloudflared.exe`。临时连接使用 Cloudflare Quick Tunnel，适合临时连接和测试；其可用性由本机网络和 Cloudflare 服务共同决定。

## 开发验证

- `npm run build:check`：类型检查和前端打包，复用 `artifacts/frontend-build`，不复制公共素材。
- `npm test`：前端测试。
- `cargo test --lib`：原生单元测试，包括随机路径访问校验和停止清理。
- `cargo test --lib live_download_and_reuse_official_component -- --ignored --nocapture`：使用临时目录真实下载、验证组件可运行，并确认再次调用直接复用组件。
- 设置 `AUDIODESK_TEST_CLOUDFLARED` 为官方组件路径后，运行 `cargo test --lib live_cloudflare_connection_and_shutdown -- --ignored --nocapture`：通过独立测试服务创建真实隧道，验证公网 MCP 握手、工具列表、错误路径拒绝，以及停止后无法继续调用。

Rust 命令在 `src-tauri` 中执行，测试下载和隧道检查需要外网连接。Windows 下应将当前命令的 `TEMP`、`TMP` 指向非系统盘测试目录。
