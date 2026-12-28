# DSH 模式选择与 0.4+ 进阶工作流

## 模式（Agent Preset）选择指南

模式决定会话挂载的工具集与系统提示词，**仅可在新建会话时确定**（`dsh_create_session(preset=...)`；会话开跑后锁定）。始终以 `dsh_catalog(kind="modes")` 的实时输出为准：

| 模式 | 能力特征（已同步 DSH 0.4.0 变更） | 适用场景 | 不适用场景 |
| :--- | :--- | :--- | :--- |
| **`standard`**（默认） | 完整编码 Agent：文件读写/补丁（`apply_patch`）、搜索、Shell、Web、后台 Jobs/Schedule、Goal、Plan、Skills、Subagent、Todo、上下文压缩；`0.4.0` 默认包含 `cordis_inspect` 与按需加载的 `cua` 技能（`workflow`/`Ralph` 已移除） | 日常编码、修 Bug、跑测试、仓库调研、文档撰写 | — |
| **`ptc`** | 在 standard 上增加统一 `scoped-repl` Node PTC 编程编排（调用间保留变量；Python PTC 已移除） | 大批量、重复性、可编程的跨文件迁移/批处理 | 几步就能搞定的小任务（反而多一层编排开销） |
| **`minimal`** | 短提示 + 持久 Shell + `read_image` + 上下文压缩；无文本编辑工具/Web/Subagent/Plan | 目标极明确、追求最省 Token 与高确定性的小任务 | 多文件重构、长规划、联网调研 |
| **`chat`** | 联网搜索/抓取 + 上下文压缩，无本地文件与 Shell 工具 | 纯问答、资料检索 | 任何读写文件或跑命令的任务 |
| **`cordis`** | standard + 自我修改运行时（`cordis_mount` 等）；`0.4.0` 起生成的插件会自动启用 | 仅当用户明确要求开发/实验 DSH 插件或 Agent Preset | 普通任务（高风险：会执行模型生成的运行时代码） |

> 补充：`/plan` 不是独立模式，而是会话内状态——通过 `dsh_slash_command(sid, "/plan")` 进入、`/plan off` 退出。

## DSH 0.4.0+ 新特性速览

1. **多目录工作区**：一个工作区可挂载多个本地目录（`workspace/updateEnvironment`）。用 `dsh_workspace_manage(action="set_directories", workspaceId=..., directories=[主目录, 附加目录...])` 维护；`dsh_create_session(cwd=...)` 会自动匹配主目录和任意附加目录。
2. **流式全文检索**：`dsh_search` 自动走 `session/searchStream`，覆盖标题、正文、思考过程与工具调用，并支持按归档状态筛选（`exclude` / `include` / `only`）。
3. **辅助模型配置**：用 `dsh_catalog(kind="auxiliary_models")` 可查看标题、翻译、时间线、自动审查等任务的模型分配（配置变更建议在 DSH 设置界面或 `dsh_raw_rpc("settings/mutate", ...)` 执行）。
4. **排队消息恢复**：停止运行中的会话后，可用 `dsh_session_action(sid, action="resume_queue")` 恢复发送仍在队列里的消息。
5. **与 AGY 的双向联动**：
   - 在 DSH Desktop 应用菜单点 **管理 dsh 命令… → 安装** 注册 `dsh` CLI 后，可按需接入 DSH 官方电脑操作 MCP Server（`dsh --profile cua-mcp`）。
   - 升级到 DSH `0.4.0-rc.1` 后，DSH 插件管理页也已原生支持从 Antigravity 导入 MCP 服务器。
