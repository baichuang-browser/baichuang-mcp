# Baichuang MCP Server

[中文文档](./README.zh-CN.md) | [Official Website](https://baichuang.net) | [Download Desktop Client](https://www.baichuang.net/download/)

Official **Model Context Protocol (MCP)** server for **Baichuang Browser** (`stdio` JSON-RPC 2.0, zero external runtime dependencies, Node.js 18+).

Connect AI assistants and MCP clients — such as Claude Desktop, Cursor, Windsurf, or custom agent runtimes — directly to your local Baichuang desktop executor to manage isolated browser profiles, attach Playwright/Puppeteer over CDP, rotate proxy IPs, perform credential-safe autofill, and trigger RPA workflows.

---

## Architecture

```text
MCP Client (Claude Desktop / Cursor / Custom Agent)
        │  stdio JSON-RPC 2.0
        ▼
  bin/baichuang-mcp.js  (zero external dependencies, SSRF & schema guards)
        │  HTTP + Bearer Team API Key (loopback 127.0.0.1:18080)
        ▼
Baichuang Local Executor ──▶ Isolated Browser Profiles (CDP / RPA / Proxy)
```

---

## Requirements

- **Node.js 18+** (uses native `fetch` and `node:test`, zero `npm install` needed)
- **Baichuang Desktop Client** running locally (default local API: `http://127.0.0.1:18080`)
- A **Team API Key** created in Baichuang Desktop → **API & MCP**

---

## Quick Start

### 1. Clone the repository

```bash
git clone https://github.com/baichuang-browser/baichuang-mcp.git
cd baichuang-mcp
npm test
```

### 2. Configure your MCP client

Add the server to your MCP client configuration (see [`examples/claude-desktop.json`](./examples/claude-desktop.json) and [`examples/cursor-mcp.json`](./examples/cursor-mcp.json)):

```json
{
  "mcpServers": {
    "baichuang": {
      "command": "node",
      "args": ["/absolute/path/to/baichuang-mcp/bin/baichuang-mcp.js"],
      "env": {
        "BAICHUANG_API_BASE": "http://127.0.0.1:18080",
        "BAICHUANG_API_KEY": "your_team_api_key_here"
      }
    }
  }
}
```

### Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `BAICHUANG_API_KEY` | Yes | — | Team API Key generated in Baichuang Desktop → **API & MCP** |
| `BAICHUANG_API_BASE` | No | `http://127.0.0.1:18080` | Local executor base URL (non-loopback addresses require `https://`) |

---

## Available MCP Tools (19)

### Profile Lifecycle & Control

| Tool | Description |
| --- | --- |
| `list_profiles` | List profiles with optional `keyword`, `group_id`, `page`, and `size` (max 100) |
| `create_profile` | Create a new isolated profile (`name`, `group_id`, `kernel`, `os`, `remark`, `tags`, `startup_urls`, `proxy`) |
| `start_profile` | Launch a profile by ID or serial and return its `debug_port` / CDP info |
| `stop_profile` | Gracefully close a running profile |
| `batch_start_profiles` | Start multiple profiles concurrently (up to 200 IDs) |
| `batch_stop_profiles` | Stop multiple profiles or pass `all: true` to stop all running profiles |
| `get_profile_status` | Query running status, PID, debug port, and CDP endpoint |
| `list_running_profiles` | List all currently active profiles and their debug ports |
| `navigate_profile` | Navigate a running profile to a validated `http://` or `https://` URL |
| `refresh_profile_ip` | Trigger a profile's proxy IP rotation link (`refreshUrl`) and optionally re-check exit GeoIP |
| `clear_profile_cache` | Clear browser cache directory for a stopped profile |
| `human_type_profile` | Type text into the focused element at configurable human cadence (`fast`, `normal`, `slow`) |
| `autofill_profile` | Fill managed credentials or live 6-digit TOTP codes without exposing plaintext secrets to the LLM (`credentials`, `username`, `password`, `totp`, `all`) |

### RPA Workflow Automation

| Tool | Description |
| --- | --- |
| `list_rpa_flows` | List team RPA flows with optional `keyword` and `flow_group_id` filters |
| `run_rpa_flow` | Execute a single RPA flow on a target profile with optional `var_overrides` and `close_after_run` |
| `run_rpa_batch` | Run an RPA flow concurrently across `profile_ids` (up to 500) or a `group_id` (`concurrency` 1–20, `sequential`/`random`) |
| `get_rpa_batch_status` | Poll real-time progress and per-profile results for a batch RPA job |
| `list_rpa_tasks` | List scheduled RPA tasks, recurrence rules, and latest run summaries |
| `list_rpa_runs` | Query historical RPA execution logs (`task_id`, `limit` up to 200) |

---

## Playwright Integration Example

See [`examples/playwright-connect.mjs`](./examples/playwright-connect.mjs) for a standalone script that starts a Baichuang profile via the local API, attaches Playwright via `chromium.connectOverCDP`, and gracefully stops the profile on exit.

---

## Security & Input Validation

- **Zero credential exposure to models**: `autofill_profile` triggers local credential/TOTP entry inside the executor without returning plaintext passwords to MCP tool outputs.
- **Strict SSRF protection**: Navigation URLs, `startup_urls`, proxy hosts, and `refreshUrl` block loopback, private RFC 1918/ULA, link-local, cloud metadata hosts, non-standard numeric IPv4 encodings, and HTTP redirects.
- **Bounded resource usage**: Enforces request line size limits (2 MiB), response size caps (16 MiB), bounded in-flight concurrency (16), and clean backpressure on `stdin`.

---

## Testing

```bash
node --check ./bin/baichuang-mcp.js
npm test
```

## License

[MIT](./LICENSE)
