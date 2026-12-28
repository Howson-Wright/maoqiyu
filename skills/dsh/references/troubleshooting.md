# DSH 连接与故障排查

## 常见故障速查

| 现象 / 错误码 | 原因 | 处理方式 |
| :--- | :--- | :--- |
| `[dsh/offline]` 无法连接 | DSH Desktop 未运行，或 `dsh --profile web` 未启动 | 请用户启动 DeepSeek Harness Desktop；MCP Server 会自动监听 `~/.maoqiyu/host.json`（及兼容的 `~/.dshctl/host.json`）变化并重连，无需重启 AGY |
| `[dsh/unauthenticated]` / `[dsh/token-expired]` | 缺少令牌，或 DSH 刚重启尚未刷新 `host.json` | 确认 DSH 插件页已启用内置的 `maoqiyu-bridge`（路径 `<plugin>/bridge`）或兼容的 `dshctl-bridge`；若用 `dsh --profile web`，需将带 `?token=` 的启动链接放入环境变量 `DSH_URL`（或设 `DSH_TOKEN`） |
| `[dsh/approval-not-found]` / `[dsh/question-not-found]` | 审批或提问已在 DSH 界面被回答，或超时取消 | 重新调用 `dsh_pending_interactions` 或在 DSH Console 点刷新确认最新状态 |
| `[dsh/unsupported-version]`（多目录工作区） | 本机 DSH 仍为 `0.3.x`，未包含 `0.4.0` 的 `environments` | 在 DSH 设置中切换更新通道并升级至 `0.4.0-rc.1+` |
| `gateway/arguments-invalid` 或 `404` | DSH 升级后某些内部 Typert 端点变更 | 使用 `dsh_raw_rpc` 探测新方法名与参数结构，并向用户如实汇报 |
| 新建会话落在 DSH 的「未分组」 | `cwd` 不是已注册工作区的目录 | 先用 `dsh_workspace_manage(action="add", path=...)` 登记目录，再新建会话 |

## 升级 DSH Desktop（0.3.x → 0.4.0+）

1. 打开 DeepSeek Harness Desktop，在 **设置 → 更新** 中按需切换更新通道（正式版 / 开发版 / 每日构建版），然后从应用菜单点击 **检查更新…**。
2. 内置的 `maoqiyu-bridge`（以及兼容的 `dshctl-bridge`）依赖的 `webApp.getAdvertisedUrl()` 与 `webserver/entry-url` 在 `0.4.0-rc.1` 中继续保持兼容；升级重启后本 MCP Server 会自动检测新的 `host.json` 并切换至 0.4.0 协议特性（如 `session/searchStream` 与多目录工作区）。
3. 顺手在 DSH 应用菜单点击 **管理 dsh 命令… → 安装**，即可在终端使用 `dsh --version`、`dsh --profile cua-mcp` 与 `dsh --profile acp`。
