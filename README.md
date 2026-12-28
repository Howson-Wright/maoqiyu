<p align="center">
  <img src="./assets/logo.png" width="128" height="128" alt="猫骑鱼 (MaoQiYu) Icon" />
</p>

<h1 align="center">猫骑鱼 · MaoQiYu (Cat Rides Fish)</h1>

<p align="center">
  <em>Hakimi (Gemini / Antigravity = Cat 🐱) riding the Big Chubby Fish (DeepSeek Harness = Fish 🐋) to get work done.</em><br/>
  An unofficial <a href="https://antigravity.google/">Google Antigravity</a> plugin for controlling local <strong>DeepSeek Harness (DSH 0.3 / 0.4+)</strong> sessions via a streaming MCP Server, an Antigravity-native Side Pane Console (SEP-1865 MCP App), and a streamlined <code>/dsh</code> skill.
</p>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

---

> **Why "猫骑鱼" (Cat Rides Fish)?**
> In the Chinese AI community, Gemini is affectionately nicknamed **"哈基米" (Hakimi / Cat)** and DeepSeek is nicknamed **"大肥鱼" (Big Chubby Fish)**. **MaoQiYu (猫骑鱼)** lets Antigravity orchestrate local DeepSeek Harness (DSH) sessions directly from your sidebar — cat riding fish!
>
> **Disclaimer**: This is an independent, unofficial community project built for compatibility with DeepSeek Harness (DSH). It is **not affiliated with, sponsored by, or endorsed by DeepSeek or Google**.

## Highlights

- **Zero-Poll Streaming Architecture (DSH 0.4+ & 0.3 Fallback)**:
  - Persistent HTTP Keep-Alive pool + multiplexed WebSocket (`/api/remote.mux`) subscribing to `$events`, `workspace/follow`, `session/control`, and on-demand `session/follow` (`assistantStream: true`).
  - Event-driven long-poll (`app_wait_update`) pushes live word-by-word assistant output, reasoning blocks, tool calls, and approval requests directly into the Antigravity side pane with millisecond latency and zero idle polling overhead.
- **One-Step Task Delegation (`dsh_run_task`)**:
  - Automatically matches multi-root workspaces, creates or reuses a session, switches preset / model / reasoning effort / permission, sends the prompt, waits natively via `session/wait`, and returns a compact summary with pending approvals or questions in a single MCP tool call.
- **Native Antigravity Side Pane Console (SEP-1865 MCP App)**:
  - Inherits Antigravity host theme variables seamlessly (dark/light adaptive, offline single-file HTML bundle, zero external network requests).
  - Workspace-grouped session tree, live streaming view, inline model & reasoning-effort (`Off`/`Low`/`High`/`Max`) switcher, and **human-in-the-loop** approval / question / plan-review controls isolated on `app-only` MCP tools.
- **Adaptive DSH 0.3.x & 0.4.x Compatibility**:
  - Supports DSH 0.4 multi-root workspaces (`set_directories`), streaming full-text search (`session/searchStream` with automatic 0.3 fallback), background jobs (`job/list` / `job/follow` / `job/kill`), queued-message resume, image attachments, and auxiliary models.

## Prerequisites

- **Node.js >= 22**
- **Google Antigravity** (Desktop App / IDE)
- A running **DeepSeek Harness (DSH)** host (`0.3.x` or `0.4.x`), connected via **either**:
  1. **DSH Desktop** (recommended): Install the **bundled `maoqiyu-bridge` plugin** included in this repository's [`bridge/`](./bridge/) directory (also copied automatically into `~/.gemini/config/plugins/dsh/bridge` during installation). It writes the active desktop host URL and login token to `~/.maoqiyu/host.json`, and this MCP server watches it for zero-restart hot-reconnection. *(Already using a compatible `~/.dshctl/host.json` bridge? MaoQiYu detects it automatically too.)*
  2. **DSH Web (`dsh --profile web`)**: Copy the startup URL (including `?token=...`) and expose it via environment variables `DSH_URL` (or `DSH_URL` + `DSH_TOKEN`) in `mcp_config.json` or your shell environment.

## Installation

### Step 1 — Install the Antigravity Plugin

#### Option A: Build & Install from Source (Recommended)

```bash
git clone https://github.com/Howson-Wright/maoqiyu.git
cd maoqiyu
npm ci
npm run build:install
```

`npm run build:install` bundles `server/index.mjs` and `ui/console.html` and installs the complete plugin (including `bridge/`) into `~/.gemini/config/plugins/dsh/` (`%USERPROFILE%\.gemini\config\plugins\dsh` on Windows).

Then open **Customizations → Plugins** in Antigravity (or restart MCP servers) to enable **猫骑鱼 (DSH Console)**.

#### Option B: Prebuilt Release Archive

1. Download `maoqiyu-vX.Y.Z.zip` (or `.tar.gz`) from [GitHub Releases](https://github.com/Howson-Wright/maoqiyu/releases).
2. Extract the `dsh/` folder into `~/.gemini/config/plugins/dsh/` (`%USERPROFILE%\.gemini\config\plugins\dsh` on Windows).
3. Enable **猫骑鱼 (DSH Console)** in Antigravity's Plugins panel.

> Prebuilt release archives include `bridge/` and `THIRD_PARTY_NOTICES.md` (with full license texts for all bundled dependencies).

### Step 2 — Connect DSH Desktop (Bundled `maoqiyu-bridge`)

DSH Desktop rotates its loopback port and login token on every launch. Install the tiny bundled bridge plugin once so MaoQiYu stays connected automatically:

1. Open **DeepSeek Harness Desktop → Plugins → Add Plugin**.
2. Paste the **absolute path** to the `bridge` folder installed in Step 1:
   - **Windows**: `C:\Users\<YourName>\.gemini\config\plugins\dsh\bridge`
   - **macOS / Linux**: `/Users/<YourName>/.gemini/config/plugins/dsh/bridge` (or `/home/<YourName>/.gemini/config/plugins/dsh/bridge`)
3. Click **Install** and confirm **MaoQiYu Bridge** is enabled.

*(If you have the `dsh` CLI installed, you can also run `dsh plugin add <absolute-path-to-bridge>`.)*

## Connecting to DSH Web Without a Bridge

If you run `dsh --profile web` instead of DSH Desktop with `maoqiyu-bridge`, add `env` to `~/.gemini/config/plugins/dsh/mcp_config.json`:

```json
{
  "mcpServers": {
    "control": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/server/index.mjs"],
      "env": {
        "DSH_URL": "http://127.0.0.1:3080/?token=YOUR_LOGIN_TOKEN"
      },
      "timeoutSeconds": 3600
    }
  }
}
```

## Available MCP Tools

The bundled `dsh_control` MCP server exposes **20 model-visible tools** plus **8 `app-only` tools** powering the Side Pane Console:

| Category | Tools |
| :--- | :--- |
| **Quick Delegation & Console** | `dsh_run_task`, `dsh_open_console`, `dsh_status` |
| **Sessions & Logs** | `dsh_sessions`, `dsh_create_session`, `dsh_send`, `dsh_wait`, `dsh_log`, `dsh_session_action`, `dsh_slash_command`, `dsh_search` |
| **Approvals & Questions** | `dsh_pending_interactions`, `dsh_respond_interaction` *(requires explicit user confirmation)* |
| **Workspaces, Jobs & Models** | `dsh_workspaces`, `dsh_workspace_manage`, `dsh_jobs`, `dsh_job_kill`, `dsh_catalog`, `dsh_configure_model`, `dsh_raw_rpc` |

## Development & Verification

```bash
npm ci
npm run verify   # Runs build -> palette/brand audit -> 15 end-to-end mock DSH 0.4 & 0.3 tests
```

To generate third-party license notices for a bundled release:

```bash
npm run notices
```

## Security & Privacy

- Tokens from `~/.maoqiyu/host.json`, `~/.dshctl/host.json`, or `DSH_URL`/`DSH_TOKEN` are exchanged strictly inside the local Node process and are **never** exposed to the MCP App iframe or LLM tool responses.
- Approvals (`approval/request`), user questions (`user-questions/request`), and `danger-full-access` mode switches require explicit human approval (ideally clicked directly inside the Side Pane Console).
- Third-party model API keys in `dsh_configure_model` are passed only by environment variable name (`apiKeyEnvVar`), never as plaintext secrets.

## Acknowledgments

- Inspired by [Qidianyan/dshctl](https://github.com/Qidianyan/dshctl) (MIT License) for pioneering headless local-API control of DeepSeek Harness (and kept backward-compatible with `~/.dshctl/host.json`).
- Built for interoperability with [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (MIT License) using the [Model Context Protocol](https://modelcontextprotocol.io/) SDK and `@modelcontextprotocol/ext-apps`.

## License

MIT License — see [LICENSE](./LICENSE).
