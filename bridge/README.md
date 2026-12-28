# MaoQiYu Bridge (`maoqiyu-bridge`)

Lightweight local DeepSeek Harness (DSH 0.3 / 0.4+) Desktop plugin bundled with **猫骑鱼 · MaoQiYu**.

## What It Does

When DeepSeek Harness Desktop starts, this plugin reads the Host's current loopback login URL via `webserver/entry-url` and writes it to:

```text
~/.maoqiyu/host.json
```

The MaoQiYu MCP Server (`dsh_control`) watches this file and automatically hot-reconnects whenever DSH Desktop restarts or updates.

## Installation in DSH Desktop

1. Open **DeepSeek Harness Desktop → Plugins → Add Plugin**（**插件 → 添加插件**）.
2. Paste the **absolute local path** to this `bridge` directory (for example, `~/.gemini/config/plugins/dsh/bridge` on macOS/Linux or `C:\Users\<YourName>\.gemini\config\plugins\dsh\bridge` on Windows).
3. Click **Install** and ensure **MaoQiYu Bridge / 猫骑鱼 桥接** is enabled.

Alternatively, if the `dsh` CLI is installed:

```bash
dsh plugin add /absolute/path/to/bridge
```

## Security

- Intended strictly for local same-user control on the same machine as DSH Desktop.
- `host.json` is written with owner-only permissions (`0600` on POSIX; user-profile ACLs on Windows). **Never share or commit `~/.maoqiyu/host.json`.**
- When the plugin unloads or DSH exits cleanly, it removes `host.json` if it still belongs to the same Host PID.
- Uninstall anytime from DSH Desktop's **Plugins** page.
