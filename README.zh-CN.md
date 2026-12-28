<p align="center">
  <img src="./assets/logo.png" width="128" height="128" alt="猫骑鱼 图标" />
</p>

<h1 align="center">猫骑鱼 · MaoQiYu（DSH Console）</h1>

<p align="center">
  <em>哈基米（Gemini / Antigravity = 猫 🐱）骑着大肥鱼（DeepSeek Harness = 鱼 🐋）干活！</em><br/>
  一个非官方的 <a href="https://antigravity.google/">Google Antigravity</a> 插件：通过内置流式 MCP Server、原生侧边栏控制台（SEP-1865 MCP App）与 <code>/dsh</code> Skill，在 Antigravity 中高效指挥本机运行的 <strong>DeepSeek Harness（DSH 0.3 / 0.4+）</strong>。
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

---

> **为什么叫「猫骑鱼」？**
> Gemini 在社区里的爱称是 **“哈基米”（猫）**，DeepSeek 的爱称是 **“大肥鱼”（鱼）**。本插件让 Antigravity 直接在侧边栏里统筹调度本机 DeepSeek Harness（DSH）会话——名副其实的 **猫骑鱼**！
>
> **免责声明**：本项目为独立开发的非官方社区工具，仅用于与 DeepSeek Harness（DSH）本地接口兼容联动，**与 DeepSeek 或 Google 官方无隶属、赞助或背书关系**。

## 核心特性

- **零轮询流式架构（兼容 DSH 0.4+ 与 0.3 回退）**：
  - 本地 HTTP Keep-Alive 连接池 + 复用 WebSocket（`/api/remote.mux`）长连接，订阅 `$events`、`workspace/follow`、`session/control` 与按需 `session/follow`（`assistantStream: true`）。
  - 侧边栏通过服务端事件驱动长轮询（`app_wait_update`）实时接收逐字输出、思考过程、工具调用与审批请求，稳态几乎零额外 HTTP 请求。
- **1 步到位派发任务（`dsh_run_task`）**：
  - 单次 MCP 调用自动完成「匹配多目录工作区 → 复用或新建会话 → 切换模式/模型/推理强度/权限 → 发送指令 → 原生 `session/wait` 等待 → 返回紧凑摘要与待审批项」，把原本 4~6 轮调用压成 1 轮。
- **原生风格 Antigravity 侧边栏控制台（MCP App）**：
  - 自动继承 Antigravity 宿主深浅色主题变量，单文件离线打包，零外部网络请求。
  - 按工作区层级折叠管理会话、实时流式对话渲染、输入框内置模型与推理强度（`Off`/`Low`/`High`/`Max`）实时切换；审批/提问/Plan 评审通过 `app-only` 安全通道由人工直接点击确认。
- **DSH 0.3.x / 0.4.x 自适应兼容**：
  - 原生支持 DSH 0.4 多目录工作区（`set_directories`）、流式全文检索（`session/searchStream`，0.3 自动回退）、后台任务查看/终止（`job/list` / `job/follow` / `job/kill`）、暂停后继续排队消息、图片附件与辅助模型查询。

## 前置要求

- **Node.js >= 22**
- **Google Antigravity**（Desktop App / IDE）
- 本机已运行 **DeepSeek Harness（DSH 0.3.x / 0.4.x）**，支持以下任意一种连接方式：
  1. **DSH Desktop 桌面版（推荐）**：安装本仓库内置的 **`maoqiyu-bridge`** 桥接插件（位于 [`bridge/`](./bridge/)，安装插件时也会自动复制到 `~/.gemini/config/plugins/dsh/bridge`）。它会自动将桌面版实时监听地址与登录令牌写入 `~/.maoqiyu/host.json`，DSH 重启或升级后自动热重连。*（若你本机已有写入 `~/.dshctl/host.json` 的兼容桥接插件，猫骑鱼也会自动识别，无需重装。）*
  2. **DSH Web 版（`dsh --profile web`）**：将启动日志中带 `?token=...` 的链接配置到环境变量 `DSH_URL`（或分别设置 `DSH_URL` 与 `DSH_TOKEN`）。

## 安装方式

### 第一步：安装 Antigravity 插件

#### 方式一：从源码构建并安装（推荐）

```bash
git clone https://github.com/Howson-Wright/maoqiyu.git
cd maoqiyu
npm ci
npm run build:install
```

执行 `npm run build:install` 会自动打包 `server/index.mjs` 与 `ui/console.html`，并将完整插件（含 `bridge/` 桥接插件）安装到 `~/.gemini/config/plugins/dsh/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\dsh`）。

随后在 Antigravity 的 **Customizations → Plugins** 中启用 **猫骑鱼 (DSH Console)**（或重载 MCP Server）即可使用。

#### 方式二：下载预编译 Release 包

1. 前往 [GitHub Releases](https://github.com/Howson-Wright/maoqiyu/releases) 下载 `maoqiyu-vX.Y.Z.zip`（或 `.tar.gz`）。
2. 将压缩包内的 `dsh/` 文件夹解压至 `~/.gemini/config/plugins/dsh/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\dsh`）。
3. 在 Antigravity 插件页启用 **猫骑鱼 (DSH Console)**。

> 预编译 Release 压缩包内已自动附带 `bridge/` 桌面桥接插件与 `THIRD_PARTY_NOTICES.md`（包含所有打包依赖的完整开源许可证文本）。

### 第二步：在 DSH Desktop 中启用内置桥接插件（`maoqiyu-bridge`）

DSH Desktop 每次启动都会生成新的本地端口与登录令牌，只需在 DSH 中安装一次内置桥接插件即可自动连接：

1. 打开 **DeepSeek Harness Desktop → 插件 → 添加插件**（Plugins → Add Plugin）。
2. 在输入框粘贴第一步安装好的 `bridge` 目录**绝对路径**：
   - **Windows**：`C:\Users\<你的用户名>\.gemini\config\plugins\dsh\bridge`
   - **macOS / Linux**：`/Users/<你的用户名>/.gemini/config/plugins/dsh/bridge`（或 `/home/<你的用户名>/.gemini/config/plugins/dsh/bridge`）
3. 点击 **安装**，确认 **猫骑鱼 桥接（MaoQiYu Bridge）** 处于启用状态。

*（若已安装 `dsh` 命令行，也可直接执行 `dsh plugin add <bridge 目录绝对路径>`。）*

## 连接 DSH Web 版（无需桥接插件）

若使用 `dsh --profile web`，可在 `~/.gemini/config/plugins/dsh/mcp_config.json` 中添加 `env`：

```json
{
  "mcpServers": {
    "control": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/server/index.mjs"],
      "env": {
        "DSH_URL": "http://127.0.0.1:3080/?token=你的登录令牌"
      },
      "timeoutSeconds": 3600
    }
  }
}
```

## 内置 MCP 工具一览

`dsh_control` 共提供 **20 个模型可见工具** 与 **8 个侧边栏专用 `app-only` 工具**：

| 分类 | 工具 |
| :--- | :--- |
| **一键派发与控制台** | `dsh_run_task`、`dsh_open_console`、`dsh_status` |
| **会话与日志** | `dsh_sessions`、`dsh_create_session`、`dsh_send`、`dsh_wait`、`dsh_log`、`dsh_session_action`、`dsh_slash_command`、`dsh_search` |
| **审批与提问** | `dsh_pending_interactions`、`dsh_respond_interaction`（需用户明确确认） |
| **工作区、后台任务与模型** | `dsh_workspaces`、`dsh_workspace_manage`、`dsh_jobs`、`dsh_job_kill`、`dsh_catalog`、`dsh_configure_model`、`dsh_raw_rpc` |

## 本地开发与验证

```bash
npm ci
npm run verify   # 依次执行构建 -> 配色与品牌合规检查 -> 15 项 DSH 0.4/0.3 端到端测试
```

如需本地生成打包产物的第三方许可证清单：

```bash
npm run notices
```

## 安全与隐私设计

- `~/.maoqiyu/host.json`、`~/.dshctl/host.json`、`DSH_URL`、`DSH_TOKEN` 中的令牌仅在本地 Node 进程内交换会话 Cookie，**绝不**暴露给前端 iframe 或模型返回内容。
- 审批（`approval/request`）、提问（`user-questions/request`）及切换 `danger-full-access` 均受强护栏保护，优先由用户在侧边栏面板亲自点击确认。
- 配置第三方模型时（`dsh_configure_model`）仅接受环境变量名 `apiKeyEnvVar`，不接受明文 API Key。

## 致谢

- 命令行直连 DSH 本地 API 的设计思路受早期开源项目 [Qidianyan/dshctl](https://github.com/Qidianyan/dshctl)（MIT 协议）启发，并向后兼容 `~/.dshctl/host.json` 本地发现文件。
- 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT 协议）的本地 API 以及 [Model Context Protocol](https://modelcontextprotocol.io/) SDK / `@modelcontextprotocol/ext-apps` 构建。

## 开源协议

MIT License，详见 [LICENSE](./LICENSE)。
