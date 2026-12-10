/**
 * Relay Server —— 云端中继 + 持久化
 *
 * 两种客户端：
 *   1. agent client（家里 Gateway）：path=/agent，用 RELAY_TOKEN 鉴权
 *      推 agent_event → relay 持久化 + 回 ACK + 转发给所有在线手机
 *   2. mobile client（手机）：path=/mobile，用配对码/device token 鉴权
 *      可发 history_since 拉历史；实时接收 relay 转发的 EventFrame
 *
 * 不做 E2E 加密（云服务器是自己的）。
 */

import { createServer, type IncomingMessage } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, sep } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { TimelineStore } from "./timeline-store.js";
import { AuthManager, safeEqual } from "../gateway/auth.js";
import {
  DEFAULT_RELAY_PORT,
  type RelayClientMessage,
  type RelayServerMessage,
  type AgentEventEnvelope,
  type HistorySinceRequest,
  type StoredTimelineEvent,
} from "./protocol.js";
import type { EventFrame } from "../protocol/frames.js";
import { PROTOCOL_VERSION, SERVER_NAME } from "../protocol/frames.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, "..", "..", "web");

export interface RelayServerOptions {
  port?: number;
  /** agent client 鉴权 token（环境变量 RELAY_TOKEN） */
  relayToken: string;
  /** SQLite 路径，默认 ~/.agent-bridge/relay.db */
  dbPath?: string;
  /** 手机配对用的 AuthManager（如不传则新建） */
  auth?: AuthManager;
  /** 保留天数 */
  retentionDays?: number;
  /** 定时清理间隔（ms），默认 1 小时 */
  cleanupIntervalMs?: number;
}

export interface StartedRelay {
  port: number;
  auth: AuthManager;
  store: TimelineStore;
  close: () => void;
}

const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_HISTORY_LIMIT = 500;

function isLoopbackRequest(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function clampHistoryLimit(limit: unknown): number {
  const parsed = Number(limit);
  if (!Number.isFinite(parsed) || parsed <= 0) return 200;
  return Math.min(Math.floor(parsed), MAX_HISTORY_LIMIT);
}

export function startRelayServer(opts: RelayServerOptions): StartedRelay {
  const envPort = process.env.RELAY_PORT ? Number(process.env.RELAY_PORT) : NaN;
  const port = opts.port ?? (Number.isFinite(envPort) ? envPort : DEFAULT_RELAY_PORT);
  const auth = opts.auth ?? new AuthManager();
  const store = new TimelineStore({
    dbPath: opts.dbPath,
    retentionDays: opts.retentionDays,
  });
  const resolvedWebDir = resolve(WEB_DIR);

  // 关闭中标志：close() 触发后，ws close handler 不再操作 store / 不再 log
  let closing = false;
  // 仅已认证的手机端才允许接收广播和响应
  const authenticatedMobiles = new Set<WebSocket>();
  // 记录 reqId → 发起请求的手机 socket，响应精准回传
  const requestOwners = new Map<string, { ws: WebSocket; createdAt: number }>();

  const httpServer = createServer(async (req, res) => {
    try {
      if (!req.url) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      let url: URL;
      try {
        url = new URL(req.url, `http://localhost:${port}`);
      } catch {
        res.writeHead(400);
        res.end("Bad request");
        return;
      }

      // /health 健康检查端点（供 Docker healthcheck 使用，不暴露敏感信息）
      if (url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ status: "ok", server: "agent-bridge-relay" }));
        return;
      }

      // /pair 路由：仅允许本机回环或携带合法 Bearer Token 访问，防止公网泄漏配对码
      if (url.pathname === "/pair") {
        const authHeader = req.headers.authorization;
        const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
        const authorized =
          isLoopbackRequest(req) ||
          (bearer ? safeEqual(bearer, opts.relayToken) || auth.verify(bearer) : false);
        if (!authorized) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Forbidden: /pair is restricted to localhost or authorized callers.");
          return;
        }
        const publicUrl = process.env.RELAY_PUBLIC_URL ?? `http://localhost:${port}`;
        const pairUrl = `${publicUrl}/?code=${auth.pairingCodeDisplay}`;
        try {
          const html = await readFile(join(WEB_DIR, "pair.html"), "utf-8");
          const injected = html.replace(
            "</head>",
            `  <script>window.__PAIR__ = ${JSON.stringify({ code: auth.pairingCodeDisplay, url: pairUrl, relayMode: true, port })};</script>\n  </head>`,
          );
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(injected);
        } catch {
          res.writeHead(500);
          res.end("pair.html not found");
        }
        return;
      }

      let filePath = url.pathname;
      if (filePath === "/") filePath = "/index.html";

      const fullPath = resolve(join(resolvedWebDir, filePath));
      // 防路径穿越（带路径分隔符校验）
      if (!fullPath.startsWith(resolvedWebDir + sep)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      try {
        const content = await readFile(fullPath);
        if (filePath === "/index.html") {
          const html = content.toString("utf-8").replace(
            "</head>",
            `  <script>window.__RELAY_MODE__ = true;</script>\n  </head>`,
          );
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(html);
          return;
        }
        res.writeHead(200, { "Content-Type": getContentType(filePath) });
        res.end(content);
      } catch {
        res.writeHead(500);
        res.end("Internal error");
      }
    } catch (err) {
      console.error("[relay] HTTP 处理异常:", err);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("Internal error");
      }
    }
  });

  // 两个 WS endpoint：/agent 给家里 Gateway，/mobile 给手机（限制 maxPayload 防 DoS）
  const agentWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
  const mobileWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });

  // 路由 upgrade
  httpServer.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://localhost:${port}`);
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname === "/agent") {
      agentWss.handleUpgrade(req, socket, head, (ws) => {
        agentWss.emit("connection", ws, req);
      });
    } else if (url.pathname === "/mobile") {
      mobileWss.handleUpgrade(req, socket, head, (ws) => {
        mobileWss.emit("connection", ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  // ─── agent client 处理 ───

  // agentId → WebSocket 映射，用于转发事件时区分来源
  const agentSockets = new Map<string, WebSocket>();

  agentWss.on("connection", (ws: WebSocket) => {
    let registered = false;
    let agentId: string | null = null;

    ws.on("message", (raw) => {
      let msg: RelayClientMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        send(ws, { kind: "agent_register_result", ok: false, error: "invalid-json" });
        return;
      }

      if (!msg || typeof msg !== "object") {
        send(ws, { kind: "agent_register_result", ok: false, error: "invalid-frame" });
        return;
      }

      // 未注册阶段：只接受 agent_register
      if (!registered) {
        if (msg.kind !== "agent_register") {
          send(ws, { kind: "agent_register_result", ok: false, error: "must-register-first" });
          ws.close(4001, "must-register-first");
          return;
        }
        if (typeof msg.token !== "string" || !safeEqual(msg.token, opts.relayToken)) {
          send(ws, { kind: "agent_register_result", ok: false, error: "invalid-token" });
          ws.close(4003, "invalid-token");
          return;
        }
        if (typeof msg.agentId !== "string" || !msg.agentId || !msg.info || typeof msg.info.name !== "string") {
          send(ws, { kind: "agent_register_result", ok: false, error: "invalid-register-payload" });
          ws.close(4002, "invalid-register-payload");
          return;
        }
        registered = true;
        agentId = msg.agentId;
        const previous = agentSockets.get(agentId);
        if (previous && previous !== ws) {
          previous.close(4000, "replaced-by-new-connection");
        }
        agentSockets.set(agentId, ws);
        store.upsertAgent({
          id: msg.agentId,
          name: msg.info.name,
          type: msg.info.type ?? "unknown",
          capabilities: Array.isArray(msg.info.capabilities) ? msg.info.capabilities : [],
        });
        send(ws, { kind: "agent_register_result", ok: true });
        broadcastAgentStatus(authenticatedMobiles, msg.agentId, "online");
        console.log(`[relay] agent 上线: ${msg.agentId} (${msg.info.name})`);
        return;
      }

      if (msg.kind === "agent_event") {
        handleAgentEvent(ws, msg, agentId!);
        return;
      }

      if (msg.kind === "mobile_response") {
        const resMethod = (msg.response as { method?: string })?.method ?? "?";
        console.log(`[relay] agent → mobile_response (${resMethod})`);
        forwardToMobiles(msg.response);
        return;
      }

      console.warn(`[relay] agent client 发了未识别消息: ${(msg as { kind: string }).kind}`);
    });

    ws.on("close", () => {
      if (agentId && agentSockets.get(agentId) === ws) {
        agentSockets.delete(agentId);
        if (closing) return;
        try {
          store.updateAgentStatus(agentId, "offline");
          broadcastAgentStatus(authenticatedMobiles, agentId, "offline");
        } catch (err) {
          console.warn(`[relay] agent 离线时 store 操作失败:`, err);
        }
        console.log(`[relay] agent 离线: ${agentId}`);
      }
    });

    ws.on("error", (err) => {
      console.error(`[relay] agent socket error:`, err);
    });
  });

  function handleAgentEvent(_ws: WebSocket, msg: AgentEventEnvelope, agentId: string) {
    const isExternal = msg.eventType === "external_session_event";
    let serverSeq = 0;
    if (!isExternal) {
      serverSeq = store.insertEvent({
        agentId,
        eventType: msg.eventType,
        eventData: msg.eventData,
      });
    }
    send(_ws, {
      kind: "agent_event_ack",
      clientSeq: msg.clientSeq,
      serverSeq,
    });
    const frame: EventFrame = {
      type: "event",
      event: msg.eventType,
      seq: serverSeq,
      payload: msg.eventData,
    };
    const data = JSON.stringify(frame);
    // 仅转发给已认证的在线手机
    for (const client of authenticatedMobiles) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(data);
      }
    }
  }

  // ─── mobile client 处理 ───

  mobileWss.on("connection", (ws: WebSocket) => {
    let authenticated = false;
    let lastSeq = store.getLatestSeq();
    console.log(`[relay] mobile 连接建立（当前 mobile 数: ${mobileWss.clients.size}）`);

    ws.on("message", (raw) => {
      let msg: unknown;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        console.warn(`[relay] mobile 收到无效 JSON`);
        return;
      }
      const msgSummary = (m: unknown) => {
        const r = m as { type?: string; method?: string; kind?: string; id?: string };
        return `${r.type ?? r.kind ?? "?"}/${r.method ?? "?"}/${r.id ?? "?"}`;
      };
      console.log(`[relay] mobile 收到消息: ${msgSummary(msg)}${authenticated ? "" : " (未认证)"}`);

      // 未认证阶段：接受现有 connect 帧（兼容手机端）或 history_since
      if (!authenticated) {
        // 兼容现有 connect 请求帧
        if (isConnectReq(msg)) {
          const params = msg.params ?? {};
          const hasToken = !!params.token;
          const hasCode = !!params.pairingCode;
          console.log(`[relay] mobile connect 认证: token=${hasToken} code=${hasCode}`);
          const ok = authenticateMobile(params, auth);
          if (!ok.ok) {
            console.warn(`[relay] mobile 认证失败: ${ok.error}`);
            sendResError(ws, msg.id, ok.error!);
            ws.close(4003, "auth-failed");
            return;
          }
          authenticated = true;
          authenticatedMobiles.add(ws);
          console.log(`[relay] mobile 认证成功${ok.deviceToken ? "（新设备 token 已颁发）" : "（token 验证）"}`);
          // 返回 helloOk + 当前 agent 列表 + 当前最新 seq
          const agents = store.listAgents().map((a) => ({
            id: a.id,
            name: a.name,
            type: a.type,
            capabilities: JSON.parse(a.capabilities) as string[],
          }));
          console.log(`[relay] mobile connect 返回: agents=${agents.length} latestSeq=${lastSeq}`);
          const payload = {
            protocol: PROTOCOL_VERSION,
            server: SERVER_NAME,
            agents,
            latestSeq: lastSeq,
            ...(ok.deviceToken ? { deviceToken: ok.deviceToken } : {}),
          };
          sendResOk(ws, msg.id, payload);
          // 推送当前所有 agent 状态（转成 EventFrame 格式，手机端统一处理）
          for (const notice of store.getAgentStatusNotices()) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: "event",
                event: "agent_status",
                seq: 0,
                payload: {
                  agentId: notice.agentId,
                  status: notice.status,
                  lastSeen: notice.lastSeen,
                },
              }));
            }
          }
          return;
        }
        // 其他未认证消息直接拒绝
        if (isReqFrame(msg)) {
          console.warn(`[relay] mobile 未认证就发请求: ${(msg as { method?: string }).method}`);
          sendResError(ws, msg.id, "not-connected");
        }
        return;
      }

      // 已认证：处理 history_since 或其他请求
      if (isHistorySinceReq(msg)) {
        console.log(`[relay] mobile 请求 history_since: since=${(msg as { since?: number }).since}`);
        handleHistorySince(ws, msg);
        return;
      }
      // 兼容 req 格式的 history_since（手机端用 sendReq 发）
      if (isHistorySinceReqFrame(msg)) {
        console.log(`[relay] mobile 请求 history_since(req): since=${(msg as { params?: { since?: number } }).params?.since}`);
        handleHistorySinceReq(ws, msg);
        return;
      }

      if (isReqFrame(msg)) {
        if (msg.id) {
          requestOwners.set(msg.id, { ws, createdAt: Date.now() });
        }
        forwardToAgent(msg);
        return;
      }
      console.warn(`[relay] mobile 收到未识别消息: ${JSON.stringify(msg).slice(0, 200)}`);
    });

    ws.on("close", (code, reason) => {
      authenticatedMobiles.delete(ws);
      for (const [reqId, owner] of requestOwners) {
        if (owner.ws === ws) requestOwners.delete(reqId);
      }
      console.log(`[relay] mobile 断开: code=${code} reason=${reason.toString()}（剩余已认证 mobile: ${authenticatedMobiles.size}）`);
    });

    ws.on("error", (err) => {
      console.error(`[relay] mobile socket error:`, err.message);
    });
  });

  function handleHistorySince(ws: WebSocket, msg: HistorySinceRequest & { id?: string }) {
    const safeLimit = clampHistoryLimit(msg.limit);
    const result = store.getEventsSince(Number(msg.since) || 0, safeLimit, msg.agentId);
    const batch: StoredTimelineEvent[] = result.events;
    if (msg.id) {
      sendResOk(ws, msg.id, {
        events: batch,
        hasMore: result.hasMore,
        nextSeq: result.nextSeq,
      });
    } else {
      send(ws, {
        kind: "history_batch",
        events: batch,
        hasMore: result.hasMore,
        nextSeq: result.nextSeq,
      });
    }
  }

  function handleHistorySinceReq(ws: WebSocket, msg: ReqFrameLike) {
    const params = (msg.params ?? {}) as { since?: number; limit?: number; agentId?: string };
    const safeLimit = clampHistoryLimit(params.limit);
    const result = store.getEventsSince(Number(params.since) || 0, safeLimit, params.agentId);
    sendResOk(ws, msg.id, {
      events: result.events,
      hasMore: result.hasMore,
      nextSeq: result.nextSeq,
    });
  }

  function forwardToAgent(reqFrame: ReqFrameLike) {
    // 精确路由：如果请求指定了 agentId 且该 agent 在线则直发；否则只发给第一个在线 agent，避免多 agent 重复执行同一请求
    const data = JSON.stringify(reqFrame);
    const requestedAgentId = typeof reqFrame.params?.agentId === "string" ? reqFrame.params.agentId : undefined;
    let targetWs: WebSocket | undefined;

    if (requestedAgentId) {
      const candidate = agentSockets.get(requestedAgentId);
      if (candidate && candidate.readyState === WebSocket.OPEN) {
        targetWs = candidate;
      }
    }
    if (!targetWs) {
      for (const ws of agentSockets.values()) {
        if (ws.readyState === WebSocket.OPEN) {
          targetWs = ws;
          break;
        }
      }
    }

    if (targetWs) {
      targetWs.send(data);
    } else if (reqFrame.id) {
      const owner = requestOwners.get(reqFrame.id);
      if (owner && owner.ws.readyState === WebSocket.OPEN) {
        sendResError(owner.ws, reqFrame.id, "no-agent-online");
        requestOwners.delete(reqFrame.id);
      }
    }
  }

  /** 把手机请求的响应回传给发起该请求的已认证手机（无匹配时仅发给已认证手机） */
  function forwardToMobiles(response: unknown) {
    const data = JSON.stringify(response);
    const resId = typeof (response as { id?: unknown })?.id === "string" ? (response as { id: string }).id : undefined;

    // 清理超时的 requestOwners（60s）
    const now = Date.now();
    for (const [id, entry] of requestOwners) {
      if (now - entry.createdAt > 60_000) requestOwners.delete(id);
    }

    if (resId) {
      const owner = requestOwners.get(resId);
      if (owner) {
        requestOwners.delete(resId);
        if (authenticatedMobiles.has(owner.ws) && owner.ws.readyState === WebSocket.OPEN) {
          owner.ws.send(data);
          return;
        }
      }
    }

    for (const client of authenticatedMobiles) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(data);
      }
    }
  }

  // ─── 定时清理 ───

  const cleanupTimer = setInterval(
    () => {
      const deleted = store.cleanOldEvents();
      if (deleted > 0) {
        console.log(`[relay] 清理过期事件 ${deleted} 条`);
      }
    },
    opts.cleanupIntervalMs ?? 60 * 60 * 1000,
  );

  // ─── 启动 ───

  httpServer.listen(port, "0.0.0.0", () => {
    console.log(`\n┌──────────────────────────────────────────────────────┐`);
    console.log(`│  Agent Bridge Relay 已启动                            │`);
    console.log(`│  端口:      ${port}                                      │`);
    console.log(`│  配对码:    ${auth.pairingCodeDisplay}                             │`);
    console.log(`│  Agent 入口: ws://localhost:${port}/agent                  │`);
    console.log(`│  手机入口:  ws://localhost:${port}/mobile                  │`);
    console.log(`│  持久化:    SQLite (WAL)                              │`);
    console.log(`└──────────────────────────────────────────────────────┘\n`);
  });

  return {
    port,
    auth,
    store,
    close: () => {
      closing = true; // 标记关闭中，ws close handler 检查后直接 return
      clearInterval(cleanupTimer);
      // 主动关闭所有已建立的 ws 连接（WebSocketServer.close 只关 server 不关 clients）
      for (const ws of agentWss.clients) {
        try {
          ws.close(1001, "going-away");
        } catch {
          // ignore
        }
      }
      for (const ws of mobileWss.clients) {
        try {
          ws.close(1001, "going-away");
        } catch {
          // ignore
        }
      }
      agentWss.close();
      mobileWss.close();
      httpServer.close();
      store.close();
    },
  };
}

// ─── 工具函数 ───

function send(ws: WebSocket, msg: RelayServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function sendResOk(ws: WebSocket, id: string, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "res", id, ok: true, payload }));
  }
}

function sendResError(ws: WebSocket, id: string, error: string): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "res", id, ok: false, error: { code: error, message: error } }));
  }
}

function broadcastAgentStatus(authenticatedMobiles: Set<WebSocket>, agentId: string, status: "online" | "offline"): void {
  const frame: EventFrame = {
    type: "event",
    event: "agent_status",
    seq: 0,
    payload: { agentId, status, lastSeen: Date.now() },
  };
  const data = JSON.stringify(frame);
  for (const client of authenticatedMobiles) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  }
}

// ─── 类型守卫 ───

interface ConnectReq {
  type: "req";
  id: string;
  method: "connect";
  params?: { token?: string; pairingCode?: string; protocol?: number };
}

function isConnectReq(msg: unknown): msg is ConnectReq {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { type?: string }).type === "req" &&
    (msg as { method?: string }).method === "connect"
  );
}

interface ReqFrameLike {
  type: "req";
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

function isReqFrame(msg: unknown): msg is ReqFrameLike {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { type?: string }).type === "req"
  );
}

function isHistorySinceReq(msg: unknown): msg is HistorySinceRequest & { id?: string } {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { kind?: string }).kind === "history_since"
  );
}

function isHistorySinceReqFrame(msg: unknown): msg is ReqFrameLike {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { type?: string }).type === "req" &&
    (msg as { method?: string }).method === "history_since"
  );
}

// ─── 手机鉴权 ───

function authenticateMobile(
  params: { token?: string; pairingCode?: string },
  auth: AuthManager,
): { ok: true; deviceToken?: string } | { ok: false; error: string } {
  // 1. 已有 device token
  if (params.token && auth.verify(params.token)) {
    return { ok: true };
  }
  // 2. 配对码
  if (params.pairingCode) {
    const token = auth.pair(params.pairingCode);
    if (token) {
      return { ok: true, deviceToken: token };
    }
    return { ok: false, error: "pair-failed" };
  }
  return { ok: false, error: "not-connected" };
}

// ─── 静态文件 Content-Type ───

function getContentType(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}
