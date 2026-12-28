---
name: dsh
description: >-
  猫骑鱼（DSH Console）：通过内置 MCP Server（dsh_control）和侧边栏控制面板指挥本机运行的 DeepSeek Harness（DSH 0.3 / 0.4+）。
  当用户说“打开猫骑鱼 / 让 dsh / 给 dsh 下指令 / 让 dsh 修 bug 或跑任务 / 打开 DSH 控制台 / 查看或接管 dsh 会话 / 搜索 dsh 历史 / 切换 dsh 模式、模型、权限 / 配置 dsh 模型 / 处理 dsh 审批或提问 / 查看 dsh 工作区、后台任务或插件”时使用。
  不用于让 Antigravity 自己直接完成编码任务，也不用于控制 Antigravity 自己的会话。
---

# 猫骑鱼 — 指挥 DeepSeek Harness（DSH 0.3 / 0.4+）

本插件通过常驻本地的 **`dsh_control` MCP Server** 与 DSH Host 的 Typert HTTP / WebSocket Mux（`/api/remote.mux`）通信，**无需拼终端命令、无需绕开 Windows 引号限制、无需手动读取令牌**。只读查询工具已标注只读安全属性，可在 Auto 模式直接调用。

## 第一步：确认连接或打开控制台

- 先调用 **`dsh_status`** 确认 Host 在线状态、检测到的协议版本（`0.3.x` / `0.4.x`）与待处理审批/提问数。
- 若离线：提醒用户启动 DeepSeek Harness Desktop（确认已启用内置的 `maoqiyu-bridge` 或兼容的 `dshctl-bridge` 插件）或运行 `dsh --profile web`；**不要自行拉起长驻服务**，除非用户明确要求。
- 需要可视化监控、实时查看日志、或让用户亲自审批/回答问题时，调用 **`dsh_open_console`** 在 Antigravity 侧边栏打开 **DSH Console**（MCP App）。

## 核心工作流

### 1. 派发任务（推荐 1 步到位：`dsh_run_task`）
- **首选 `dsh_run_task`**：单次调用即可自动完成「匹配多目录工作区 / 按需复用空闲会话或新建会话 → 切换模式/模型/推理强度/权限 → 发送指令 → 原生 `session/wait` 等待结果 → 返回最终回复、工具摘要与待审批项」，把原本 4~6 轮工具调用压成 **1 轮**。
  - 短/常规任务：默认 `waitSeconds=90`，直接带回结果。
  - 超长任务：`waitSeconds=0` 立即拿到 `sessionId`，避免阻塞，后续用 `dsh_wait`、`dsh_log` 或 `dsh_open_console` 跟踪。
- 需要拆步细粒度控制时，仍可使用 `dsh_create_session` / `dsh_send` / `dsh_wait` / `dsh_log`。

### 2. 接管、续聊与多模态输入
- `dsh_sessions` 查完整 `sessionId`（后续所有工具一律使用完整值）→ `dsh_log` 看上下文 → `dsh_send` 追加指令（支持 `mode="steer"` 转向当前 turn，支持 `imagePaths` 直接附带本地图片）。
- 停止后继续排队消息（DSH 0.4+）、分叉、归档、置顶、换模型/模式、取消 turn 统一用 **`dsh_session_action`**。
- 全文搜索历史会话（含标题/正文/思考/工具调用，自动适配 0.4 `session/searchStream` 与 0.3 回退）：用 **`dsh_search`**。
- 查看或终止会话里的后台命令：用 **`dsh_jobs`** / **`dsh_job_kill`**。

### 3. 审批、提问与 Plan 评审（最高安全红线）
当 `dsh_wait` 返回 `reason: "input-required"` 或 `dsh_status` 显示存在待处理项时：
1. 调用 **`dsh_pending_interactions`** 读取实时待审批（`approval/request`）与待回答问题（`user-questions/request`，覆盖普通提问、`plan-review` 计划评审与 CUA 权限确认）。
2. **优先推荐**：调用 **`dsh_open_console(sessionId=...)`**，让用户在侧边栏 DSH Console 面板中**亲自点击**「批准/拒绝/提交回答」（走 `app-only` 通道，最安全且不消耗额外对话轮次）。
3. **或在对话中经用户明确同意后**：才可调用 `dsh_respond_interaction(..., userConfirmed=true)`。**绝不可未经用户明确确认代为批准或编造答案。**

### 4. Slash 命令与权限控制
- 所有 `/xxx` 人类命令（`/plan`、`/plan off`、`/goal <目标>`、`/compact`、`/permission read-only|workspace-write`）一律走 **`dsh_slash_command`**，**绝不要用 `dsh_send` 发送**。
- 切到 `danger-full-access` 会关闭沙箱并跳过所有审批：**仅在用户明确要求无人值守时**才可传 `confirmDangerFullAccess=true`。

### 5. 模型、工作区与兜底探测
- 查询模型/提供方/模式/插件/技能/辅助模型（DSH 0.4+）：用 **`dsh_catalog`**。
- 配置第三方兼容模型：用 **`dsh_configure_model`**，密钥仅通过环境变量名 `apiKeyEnvVar` 传入，**绝不把明文 API Key 写进工具参数、代码或回复**。
- 工作区注册、重命名、DSH 0.4 多目录维护（`set_directories`）、批量归档：用 **`dsh_workspace_manage`**。
- 遇到新版 DSH 尚未封装的接口时，用 **`dsh_raw_rpc`** 探测，不要静默重试或假装成功。

## 按需查阅的参考文档

- 模式选择（0.4.0 最新差异）、多目录工作区、CUA / ACP 联动：[modes-and-workflows.md](./references/modes-and-workflows.md)
- 连接故障排查、桥接插件检查、0.3 → 0.4 升级注意事项：[troubleshooting.md](./references/troubleshooting.md)

## 基本原则

- 用户说“让 dsh 做 X”时，把任务交给 DSH 执行，不要由 Antigravity 越俎代庖；完成后向用户汇报完整 `sessionId`、状态与结论。
- 绝不读取、打印或猜测 `~/.maoqiyu/host.json`、`~/.dshctl/host.json`、Cookie 或 URL 中的登录令牌。
- 任务看似卡住时，先查 `dsh_pending_interactions`、`dsh_jobs` 和 `dsh_log`，不要重复发送同一指令。
