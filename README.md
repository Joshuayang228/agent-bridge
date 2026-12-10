# Agent Bridge

> **用手机浏览器安全远程查看、指挥并审批家里电脑上的 AI Agent（Claude Code / Codex / 自定义 Agent）。**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-green.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-66%20passed-brightgreen.svg)](#测试与验证)
[![License](https://img.shields.io/badge/license-MIT-orange.svg)](LICENSE)

[🌐 项目主页](https://aithoughts.cn/projects/agent-bridge.html) · [🚀 快速开始](#快速开始) · [☁️ 云端中继部署](#云端-relay-部署) · [🛡️ 安全机制](#安全机制)

---

## 📸 实机界面

<div align="center">
<table>
  <tr>
    <td align="center"><img src="screenshots/mobile-chat.png" width="220" alt="手机端实时对话"/><br/><sub><b>手机端实时对话与状态</b></sub></td>
    <td align="center"><img src="screenshots/mobile-approval.png" width="220" alt="高危操作人工审批"/><br/><sub><b>高危操作人工审批拦截</b></sub></td>
    <td align="center"><img src="screenshots/pair-qr.png" width="320" alt="本机扫码配对"/><br/><sub><b>本机回环扫码配对</b></sub></td>
  </tr>
</table>
</div>

---

## ✨ 核心特性

- **Agent 无关架构**：统一 `AgentProvider` 接口，内置 **Claude Code**、**OpenAI Codex** 与 **Mock** 三个 Provider，通过 `agents.config.json` 灵活扩展。
- **双模式接入**：
  - **局域网 / Tailscale 直连**：本机单端口同时托管 WebSocket 控制面、移动端 Web App 与 OpenAI 兼容 HTTP API（`/v1/chat/completions`）。
  - **云端 Relay 中继 + SQLite 持久化**：家里电脑主动外连自建云端 Relay（无需公网 IP / 内网穿透），支持断连重连、SQLite WAL 增量历史回放与离线消息补齐。
- **高危操作审批**：支持配置 `dangerousTools`（如 `Bash`、`Write`、`Edit`、`shell`），手机端弹出审批队列与完整命令预览，HTTP API 与 Cron 定时任务默认 fail-closed 拒绝高危工具。
- **电脑端会话实时同步**：内置 `SessionWatcher` 监听本地 Claude Code / Codex 会话文件，电脑前跑的任务可直接在手机上围观并无缝续接。

---

## 🏗️ 架构概览

```text
手机浏览器 (web/index.html)
    │  ws:// 或 wss://（自动适配协议）
    ▼
云端 Relay (可选, src/relay/server.ts + SQLite WAL)
    │  /agent (AGENT_TOKEN 鉴权)
    ▼
本地 Gateway (src/gateway/server.ts + ws-handler.ts)
    ├── ProviderRegistry → ClaudeCodeProvider / CodexProvider / MockProvider
    ├── SessionWatcher   → CCAdapter / CodexAdapter（实时同步本机 CLI 会话）
    ├── AuthManager      → CSPRNG 配对码 + timingSafeEqual + 爆破锁定
    └── OpenAI HTTP API  → /v1/models, /v1/chat/completions
```

---

## 🚀 快速开始

### 1. 安装依赖

```bash
git clone https://github.com/Joshuayang228/agent-bridge.git
cd agent-bridge
npm ci
```

### 2. 配置 Agent（`agents.config.json`）

```json
{
  "agents": [
    {
      "id": "claude-code",
      "name": "Claude Code",
      "type": "claude-code",
      "capabilities": ["chat", "shell", "files", "tools"],
      "allowedTools": ["Read", "Write", "Edit", "Grep", "Glob", "Bash"],
      "dangerousTools": ["Bash", "Write", "Edit", "MultiEdit"]
    },
    {
      "id": "codex",
      "name": "Codex",
      "type": "codex",
      "capabilities": ["chat", "shell", "files", "tools"],
      "allowedTools": [],
      "dangerousTools": ["shell", "command_execution", "file_write"]
    }
  ]
}
```

### 3. 启动本地 Gateway

```bash
npx tsx src/index.ts
```

启动后在**本机浏览器**打开 `http://localhost:18789/pair`，用手机扫描二维码即可配对使用。

---

## ☁️ 云端 Relay 部署

### 1. 服务器端（Docker Compose）

在服务器配置 `.env`：

```env
RELAY_TOKEN=替换为高强度随机密钥
RELAY_PUBLIC_URL=https://your-domain.example.com
RELAY_BIND_HOST=127.0.0.1
RELAY_PORT=18790
```

然后构建并启动（多阶段构建、非 `root` 用户运行，默认仅绑定 `127.0.0.1`，推荐前置 Nginx/Caddy 启用 HTTPS/WSS）：

```bash
docker compose up -d --build
```

### 2. 家里电脑接入云端 Relay

> 注意：环境变量为 `RELAY_URL`（需带 `/agent` 路径）与 `AGENT_TOKEN`（与服务器 `RELAY_TOKEN` 一致）。

```bash
RELAY_URL=wss://your-domain.example.com/agent AGENT_TOKEN=你的密钥 npx tsx src/index.ts
```

---

## 🛡️ 安全机制

- **配对与鉴权**：`crypto.randomInt` 生成 6 位配对码 + `crypto.timingSafeEqual` 恒定时间比对 + 连续 5 次失败自动锁定 60 秒；`/pair` 仅允许本机回环或携带合法 Bearer Token 访问；地址栏一次性 `?code=` 消费后立即通过 `history.replaceState` 清除。
- **连接隔离**：Relay 仅向已通过认证的 `/mobile` 连接转发事件与响应；请求按 `agentId` 精准路由，响应按请求 `id` 回传给发起方；限制 WebSocket `maxPayload`（2 MiB）与历史拉取 `limit` 上限。
- **防命令注入与路径穿越**：子进程启动彻底移除 `shell: true`（Windows 自动解析 `.exe` / `.cmd` 底层 JS 入口无 shell 启动）；严格正则校验 `sessionId` 与静态文件目录边界；支持 `AbortSignal` 级联终止进程树与执行超时保护。
- **审批默认拒绝**：HTTP API、Cron 定时任务及未配置审批通道的调用默认拒绝 `dangerousTools`，且审批白名单严格按 `sessionId` 隔离。

---

## 🧪 测试与验证

```bash
# TypeScript 类型检查
npx tsc --noEmit

# 运行全部单元测试与集成测试（10 组，66 个用例）
npx vitest run
```

---

## 📄 License

[MIT](LICENSE)
