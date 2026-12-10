/**
 * WebSocket 协议处理器
 *
 * 处理握手、路由请求、流式事件推送。
 * 参考 OpenClaw 的两阶段运行模型：立即 ack + 流式 agent 事件 + 最终完成。
 */

import type { WebSocket } from "ws";
import type { ProviderRegistry } from "../providers/registry.js";
import type { SessionManager } from "./session-manager.js";
import type { ConnectionManager } from "./connection-manager.js";
import type {
  ConnectParams,
  EventFrame,
  Frame,
  HelloOkPayload,
  ReqFrame,
  ResOkFrame,
  ResErrorFrame,
} from "../protocol/frames.js";
import { PROTOCOL_VERSION, SERVER_NAME } from "../protocol/frames.js";
import type { AuthManager } from "./auth.js";
import type { SessionWatcher } from "./session-watcher.js";
import type { ToolApprovalRequest, ToolApprovalResult } from "../providers/types.js";
import { claudeHistory } from "./claude-history.js";

// 每个连接的会话状态
interface SessionState {
  authenticated: boolean;
  seq: number;
}

export function createWsHandler(
  registry: ProviderRegistry,
  auth: AuthManager,
  sessions: SessionManager,
  connections: ConnectionManager,
  sessionWatcher: SessionWatcher,
) {
  return function handleConnection(ws: WebSocket) {
    const state: SessionState = {
      authenticated: false,
      seq: 0,
    };

    ws.on("message", async (data: Buffer) => {
      let frame: Frame;
      try {
        frame = JSON.parse(data.toString()) as Frame;
      } catch {
        send(ws, makeError("parse-error", "无效的 JSON"));
        return;
      }

      // 第一帧必须是 connect
      if (!state.authenticated) {
        if (frame.type !== "req" || frame.method !== "connect") {
          send(ws, makeError("not-connected", "请先发送 connect 请求"));
          return;
        }
        handleConnect(ws, frame, state, registry, auth, connections);
        return;
      }

      if (frame.type === "req") {
        await handleReq(ws, frame, state, registry, sessions, sessionWatcher, connections);
      }
    });
  };
}

// ─── 握手 ───
function handleConnect(
  ws: WebSocket,
  frame: ReqFrame,
  state: SessionState,
  registry: ProviderRegistry,
  auth: AuthManager,
  connections: ConnectionManager,
) {
  const params = (frame.params ?? {}) as unknown as ConnectParams;

  // 路径 1：配对码首次配对
  if (params.pairingCode) {
    const deviceToken = auth.pair(params.pairingCode);
    if (!deviceToken) {
      send(ws, makeResError(frame.id, "pair-failed", "配对码无效"));
      ws.close(4001, "pair-failed");
      return;
    }
    state.authenticated = true;
    const payload: HelloOkPayload = {
      protocol: PROTOCOL_VERSION,
      server: SERVER_NAME,
      agents: registry.list(),
      deviceToken,
    };
    send(ws, makeResOk(frame.id, payload));
    connections.add(ws);
    console.log("[ws] 设备配对成功，已颁发 device token");
    return;
  }

  // 路径 2：已配对设备带 token 认证
  if (auth.verify(params.token)) {
    state.authenticated = true;
    const payload: HelloOkPayload = {
      protocol: PROTOCOL_VERSION,
      server: SERVER_NAME,
      agents: registry.list(),
    };
    send(ws, makeResOk(frame.id, payload));
    connections.add(ws);
    console.log("[ws] 客户端已认证");
    return;
  }

  // 认证失败
  send(ws, makeResError(frame.id, "auth-failed", "需要配对码或有效 token"));
  ws.close(4001, "auth-failed");
}

// ─── 请求路由 ───
async function handleReq(
  ws: WebSocket,
  frame: ReqFrame,
  state: SessionState,
  registry: ProviderRegistry,
  sessions: SessionManager,
  sessionWatcher: SessionWatcher,
  connections: ConnectionManager,
) {
  switch (frame.method) {
    case "agents.list":
      send(ws, makeResOk(frame.id, { agents: registry.list() }));
      break;

    case "sessions.list":
      send(ws, makeResOk(frame.id, { sessions: sessions.list() }));
      break;

    case "sessions.create": {
      const params = (frame.params ?? {}) as { agentId: string; title?: string };
      const session = sessions.create(params.agentId, params.title);
      send(ws, makeResOk(frame.id, { session }));
      break;
    }

    case "sessions.delete": {
      const params = (frame.params ?? {}) as { sessionId: string };
      const ok = sessions.delete(params.sessionId);
      send(ws, makeResOk(frame.id, { status: ok ? "deleted" : "not-found" }));
      break;
    }

    case "chat.history": {
      const params = (frame.params ?? {}) as { sessionId: string; limit?: number; offset?: number };
      const all = sessions.history(params.sessionId);
      if (!params.limit) {
        send(ws, makeResOk(frame.id, { messages: all, hasMore: false }));
      } else {
        const offset = params.offset ?? 0;
        const messages = sessions.history(params.sessionId, params.limit, offset);
        send(ws, makeResOk(frame.id, { messages, hasMore: offset + messages.length < all.length }));
      }
      break;
    }

    case "cc.history.list": {
      const params = (frame.params ?? {}) as { limit?: number };
      const sessions = claudeHistory.listSessions(params.limit ?? 50);
      send(ws, makeResOk(frame.id, { sessions, available: claudeHistory.isAvailable() }));
      break;
    }

    case "cc.history.messages": {
      const params = (frame.params ?? {}) as { sessionId: string; limit?: number; offset?: number };
      const result = claudeHistory.getMessages(
        params.sessionId,
        params.limit ?? 20,
        params.offset ?? 0,
      );
      send(ws, makeResOk(frame.id, result));
      break;
    }

    case "chat.send": {
      await handleChatSend(ws, frame, state, registry, sessions, sessionWatcher, connections);
      break;
    }

    case "chat.abort": {
      const ok = connections.abortRunning();
      send(ws, makeResOk(frame.id, { status: ok ? "aborted" : "idle" }));
      break;
    }

    case "chat.approve": {
      const params = (frame.params ?? {}) as { id?: string; forSession?: boolean };
      // 兼容旧版：不传 id 时取第一个待审批
      let approvalId = params.id;
      if (!approvalId) {
        const pending = connections.getPendingApprovals();
        if (pending.length > 0) approvalId = pending[0].id;
      }
      if (!approvalId) {
        send(ws, makeResOk(frame.id, { status: "no-pending" }));
        break;
      }
      const result: ToolApprovalResult = {
        decision: params.forSession ? "approved_for_session" : "approved",
      };
      const ok = connections.resolveApproval(approvalId, result);
      send(ws, makeResOk(frame.id, { status: ok ? "approved" : "no-pending" }));
      break;
    }

    case "chat.reject": {
      const params = (frame.params ?? {}) as { id?: string; reason?: string };
      let approvalId = params.id;
      if (!approvalId) {
        const pending = connections.getPendingApprovals();
        if (pending.length > 0) approvalId = pending[0].id;
      }
      if (!approvalId) {
        send(ws, makeResOk(frame.id, { status: "no-pending" }));
        break;
      }
      const result: ToolApprovalResult = {
        decision: "denied",
        reason: params.reason,
      };
      const ok = connections.resolveApproval(approvalId, result);
      send(ws, makeResOk(frame.id, { status: ok ? "rejected" : "no-pending" }));
      break;
    }

    case "system.info": {
      const uptimeMs = Math.floor(process.uptime() * 1000);
      const memory = process.memoryUsage();
      send(ws, makeResOk(frame.id, {
        status: "ok",
        server: "agent-bridge",
        uptimeMs,
        startedAt: Date.now() - uptimeMs,
        agents: registry.list().length,
        memory: {
          heapUsed: memory.heapUsed,
          heapTotal: memory.heapTotal,
          rss: memory.rss,
        },
        connections: connections.count,
        relayOnline: connections.relayOnline,
        platform: process.platform,
        nodeVersion: process.version,
      }));
      break;
    }

    case "system.restart": {
      send(ws, makeResOk(frame.id, { status: "restarting" }));
      setTimeout(() => {
        process.exit(42);
      }, 500);
      break;
    }

    default:
      send(ws, makeResError(frame.id, "unknown-method", `未知方法: ${frame.method}`));
  }
}

// ─── chat.send：两阶段运行模型 ───
async function handleChatSend(
  ws: WebSocket,
  frame: ReqFrame,
  state: SessionState,
  registry: ProviderRegistry,
  sessions: SessionManager,
  sessionWatcher: SessionWatcher,
  connections: ConnectionManager,
) {
  const params = (frame.params ?? {}) as {
    agentId: string;
    message: string;
    sessionId: string;
  };

  const provider = registry.get(params.agentId);
  if (!provider) {
    send(ws, makeResError(frame.id, "agent-not-found", `找不到 agent: ${params.agentId}`));
    return;
  }

  // 运行中保护：同一时间只能跑一个 agent 请求
  // 用 get 方法而不是直接访问属性，保持封装性
  if (connections.isRunning) {
    send(ws, makeResError(frame.id, "busy", "agent 正在运行中，请稍候再试"));
    return;
  }

  // 存用户消息
  sessions.addUserMessage(params.sessionId, params.message);

  // 阶段 1：立即 ack
  send(ws, makeResOk(frame.id, { status: "accepted" }));

  // 阶段 2：流式运行 agent
  const controller = new AbortController();
  connections.setRunningController(controller);

  let fullResponse = "";

  // 按 agent 类型取对应 adapter（claude-code / codex 等）当前跟踪的外部 session id
  // 让 provider 续接该 session —— 手机消息会接着电脑前跑的对话上下文继续。
  // 没有正在跟踪的外部 session 时返回 undefined，provider 会开新会话。
  const adapterId = provider.info.type;
  const resumeSessionId = sessionWatcher.getCurrentSessionId(adapterId) ?? undefined;
  // 取该 session 对应的项目 cwd —— CC --resume 在 spawn cwd 编码的目录里找 session 文件，
  // 不传 cwd 会找不到（跨项目 session 必须切到原项目目录跑）
  const cwd = sessionWatcher.getCurrentCwd(adapterId) ?? undefined;

  // 暂停 session watcher 推送：provider 写入 session 文件时 watcher 会监听到，
  // 但这些内容 provider 已经通过 stdout 直接推给手机了，不重复推。
  // 跑完 resume 时把 size 重置到文件末尾，跳过中间写入的内容。
  sessionWatcher.suspend(adapterId);

  try {
    const events = provider.send({
      sessionId: params.sessionId,
      agentId: params.agentId,
      message: params.message,
      resumeSessionId,
      cwd,
      signal: controller.signal,
      requestApproval: (req: ToolApprovalRequest) => {
        connections.deliver(ws, makeEvent(state, "agent", {
          type: "approval_required",
          id: req.id,
          agentId: params.agentId,
          sessionId: params.sessionId,
          toolName: req.toolName,
          input: req.input,
          description: req.description,
        }));
        return connections.addPendingApproval(req.id, req.toolName, req.description);
      },
    });

    for await (const evt of events) {
      if (controller.signal.aborted) break;
      if (evt.type === "delta") fullResponse += evt.text;
      if (evt.type === "done" && evt.text) fullResponse = evt.text;
      connections.deliver(ws, makeEvent(state, "agent", {
        ...evt,
        agentId: params.agentId,
        sessionId: params.sessionId,
      }));
    }

    // 存 assistant 回复
    if (fullResponse) {
      sessions.addAssistantMessage(params.sessionId, fullResponse);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    connections.deliver(ws, makeEvent(state, "agent", { type: "error", message }));
  } finally {
    sessionWatcher.resume(adapterId);
    connections.setRunningController(null);
  }
}

// ─── 帧构造工具 ───
function makeResOk(id: string, payload?: unknown): ResOkFrame {
  return { type: "res", id, ok: true, payload };
}

function makeResError(id: string, code: string, message: string): ResErrorFrame {
  return { type: "res", id, ok: false, error: { code, message } };
}

function makeEvent(state: SessionState, event: string, payload: unknown): EventFrame {
  return { type: "event", event, seq: ++state.seq, payload };
}

function makeError(code: string, message: string): ResErrorFrame {
  return { type: "res", id: "", ok: false, error: { code, message } };
}

function send(ws: WebSocket, frame: Frame): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(frame));
  }
}
