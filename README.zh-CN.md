# 百窗官方 MCP Server (`baichuang-mcp`)

[English README](./README.md) | [官方网站](https://baichuang.net) | [下载桌面客户端](https://www.baichuang.net/download/)

百窗指纹浏览器官方 **Model Context Protocol (MCP)** 服务端，基于标准 `stdio` JSON-RPC 2.0 协议实现，**零第三方运行时依赖**（仅需 Node.js 18+）。

支持将 Claude Desktop、Cursor、Windsurf 或自定义 AI Agent 框架直接接入本机百窗执行端，实现多环境生命周期管理、Playwright/Puppeteer CDP 接管、代理一键换 IP、免密安全填充以及 RPA 批量自动化调度。

---

## 架构说明

```text
MCP 客户端（Claude Desktop / Cursor / 自定义 Agent）
        │  stdio JSON-RPC 2.0
        ▼
  bin/baichuang-mcp.js  （零外部依赖，内置参数与 SSRF 校验）
        │  HTTP + Bearer Team API Key（本机回环 127.0.0.1:18080）
        ▼
   百窗本地执行端 ──▶ 独立浏览器环境（CDP / RPA / 代理）
```

---

## 运行前提

- **Node.js 18+**（使用内置 `fetch` 与 `node:test`，无需 `npm install`）
- 本机已启动**百窗桌面客户端**（默认本地接口 `http://127.0.0.1:18080`）
- 在百窗客户端 **API & MCP** 页面创建的 **团队 API Key**

---

## 快速开始

### 1. 克隆并运行自检

```bash
git clone https://github.com/baichuang-browser/baichuang-mcp.git
cd baichuang-mcp
npm test
```

### 2. 配置 MCP 客户端

参考 [`examples/claude-desktop.json`](./examples/claude-desktop.json) 与 [`examples/cursor-mcp.json`](./examples/cursor-mcp.json)，在 MCP 客户端中加入：

```json
{
  "mcpServers": {
    "baichuang": {
      "command": "node",
      "args": ["/你的绝对路径/baichuang-mcp/bin/baichuang-mcp.js"],
      "env": {
        "BAICHUANG_API_BASE": "http://127.0.0.1:18080",
        "BAICHUANG_API_KEY": "你的团队API密钥"
      }
    }
  }
}
```

### 环境变量

| 变量名 | 是否必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `BAICHUANG_API_KEY` | 是 | — | 百窗客户端「API & MCP」中创建的团队 API Key |
| `BAICHUANG_API_BASE` | 否 | `http://127.0.0.1:18080` | 本地执行端地址（非回环地址强制要求 `https://`） |

---

## 内置 MCP 工具列表（19 项）

### 环境生命周期与交互控制

| 工具名 | 功能说明 |
| --- | --- |
| `list_profiles` | 分页查询环境列表（支持 `keyword`、`group_id`、`page`、`size`） |
| `create_profile` | 新建独立浏览器环境（名称、分组、内核、系统、标签、启动页、代理配置） |
| `start_profile` | 启动指定环境并返回调试端口（`debug_port`）与 CDP 连接信息 |
| `stop_profile` | 优雅关闭运行中的环境 |
| `batch_start_profiles` | 批量并发启动多个环境（单批最多 200 个） |
| `batch_stop_profiles` | 批量关闭指定环境，或传 `all: true` 关闭全部运行中环境 |
| `get_profile_status` | 查询单个环境的运行状态、PID、调试端口与 CDP 地址 |
| `list_running_profiles` | 列出当前全部运行中环境及调试端口 |
| `navigate_profile` | 控制运行中环境导航至指定 `http(s)` 网址 |
| `refresh_profile_ip` | 调用环境代理刷新链接（`refreshUrl`）一键换 IP 并可选重测出口地区 |
| `clear_profile_cache` | 清理已关闭环境的浏览器缓存目录 |
| `human_type_profile` | 向当前焦点输入框按拟人节奏逐字键入文本（`fast` / `normal` / `slow`） |
| `autofill_profile` | 免密自动填充：不向模型暴露明文密码，直接在本地填入托管账密与实时 6 位 2FA（`credentials` / `username` / `password` / `totp` / `all`） |

### RPA 自动化与定时任务

| 工具名 | 功能说明 |
| --- | --- |
| `list_rpa_flows` | 列出团队 RPA 流程（支持按关键词或流程分组筛选） |
| `run_rpa_flow` | 在指定环境立即执行单条 RPA 流程（支持 `var_overrides` 与 `close_after_run`） |
| `run_rpa_batch` | 跨多环境或指定分组并发批量执行 RPA 流程（`concurrency` 1–20，支持顺序/随机） |
| `get_rpa_batch_status` | 查询 RPA 批量任务的实时执行进度与各环境明细结果 |
| `list_rpa_tasks` | 列出已配置的 RPA 定时计划、调度周期与最近运行摘要 |
| `list_rpa_runs` | 查询 RPA 历史运行记录（支持按 `task_id` 筛选，最多 200 条） |

---

## 安全与边界保护

- **免密隔离**：`autofill_profile` 由本地执行端完成登录表单和实时 TOTP 填入，不把明文密码回传给模型上下文。
- **SSRF 与重定向拦截**：对导航地址、启动页、代理主机和 IP 刷新链接严格阻断回环、内网、链路本地、云元数据地址、非标准进制 IP 及 HTTP 3xx 跳转。
- **流控与体积上限**：单行请求上限 2 MiB、单次响应上限 16 MiB、并发上限 16 并支持 `stdin` 反压。

---

## 本地测试

```bash
node --check ./bin/baichuang-mcp.js
npm test
```

## 开源协议

[MIT](./LICENSE)
