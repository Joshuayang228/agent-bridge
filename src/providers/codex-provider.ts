/**
 * CodexProvider —— 接入 OpenAI Codex CLI
 *
 * 通过 spawn `codex exec "<message>" --json --sandbox workspace-write` 拿到 JSONL 输出，
 * 解析后转成 AgentEvent 流式推送。
 *
 * 续接用 `codex exec resume <session-id> "<message>" --json --sandbox workspace-write`，
 * session-id 从首次执行的 thread.started 行 thread_id 捕获，存到 SessionManager。
 *
 * 工作目录用 `-C <path>` 参数传给 codex（默认用 input.cwd）。
 *
 * codex exec --json 输出格式（实测 v0.142.5）：
 *   { type: "thread.started", thread_id }                → done 事件的 sessionId
 *   { type: "turn.started" }                             → 忽略
 *   { type: "item.completed", item: {
 *       id, type: "agent_message", text } }              → delta
 *   { type: "item.started", item: {
 *       id, type: "command_execution",                   → tool_start
 *       command, status: "in_progress" } }
 *   { type: "item.completed", item: {
 *       id, type: "command_execution",                   → tool_end
 *       command, aggregated_output, exit_code, status: "completed" } }
 *   { type: "turn.completed", usage: {...} }             → done
 *
 * 注意：codex 的工具调用是自动执行的（--sandbox workspace-write），dangerousTools 审批
 * 是 post-execution（假审批），与 CC -p 模式同样问题。所以 dangerousTools=[] 时不触发审批，
 * 避免误导用户。要实现真正的 pre-execution 审批需要 codex 的 hook 机制（待研究）。
 */

import { randomUUID } from "node:crypto";
import type { AgentConfig, AgentInput, AgentProvider, AgentEvent, ToolApprovalResult } from "./types.js";
import type { AgentInfo } from "../protocol/frames.js";
import {
  assertSafeSessionId,
  DEFAULT_EXEC_TIMEOUT_MS,
  killProcessTree,
  MAX_LINE_BUFFER_BYTES,
  MAX_STDERR_BYTES,
  spawnCliSafely,
} from "./process-utils.js";

// codex exec --json 输出的行类型
interface CodexExecLine {
  type: string;
  thread_id?: string;
  item?: {
    id?: string;
    type?: string;
    // agent_message
    text?: string;
    // command_execution
    command?: string;
    aggregated_output?: string;
    exit_code?: number;
    status?: string;
  };
}

export class CodexProvider implements AgentProvider {
  readonly info: AgentInfo;
  private dangerousTools: Set<string>;
  // 按 sessionId 隔离的会话级已批准工具白名单
  private sessionApprovedTools = new Map<string, Set<string>>();

  constructor(config: AgentConfig) {
    this.info = {
      id: config.id,
      name: config.name,
      type: config.type,
      capabilities: config.capabilities,
    };
    this.dangerousTools = new Set(config.dangerousTools ?? []);
  }

  private getSessionApprovedSet(sessionId: string): Set<string> {
    let set = this.sessionApprovedTools.get(sessionId);
    if (!set) {
      if (this.sessionApprovedTools.size >= 50) {
        const oldestKey = this.sessionApprovedTools.keys().next().value;
        if (oldestKey) this.sessionApprovedTools.delete(oldestKey);
      }
      set = new Set<string>();
      this.sessionApprovedTools.set(sessionId, set);
    }
    return set;
  }

  async *send(input: AgentInput): AsyncIterable<AgentEvent> {
    const approvedForThisSession = this.getSessionApprovedSet(input.sessionId);
    const args = ["exec", "--json", "--sandbox", "workspace-write"];

    const spawnCwd = input.cwd ?? process.cwd();
    args.push("-C", spawnCwd);

    if (input.resumeSessionId) {
      args.push("resume", assertSafeSessionId(input.resumeSessionId));
    }

    args.push(input.message);

    console.log(`[codex] spawn codex exec (cwd: ${spawnCwd}, resume: ${Boolean(input.resumeSessionId)})`);

    const child = spawnCliSafely("codex", args, spawnCwd);

    let fullText = "";
    let buffer = "";
    let doneEmitted = false;
    let stderrText = "";
    let capturedSessionId: string | undefined;
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };
    if (input.signal?.aborted) {
      onAbort();
      yield { type: "error", message: "操作已中止" };
      return;
    }
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const execTimer = setTimeout(() => {
      aborted = true;
      killProcessTree(child);
    }, DEFAULT_EXEC_TIMEOUT_MS);

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (stderrText.length < MAX_STDERR_BYTES) {
        stderrText += text.slice(0, MAX_STDERR_BYTES - stderrText.length);
      }
      if (text.includes("ERROR") || text.includes("error")) {
        console.error(`[codex] stderr: ${text.trim().split("\n")[0]}`);
      }
    });

    child.on("error", (err: Error) => {
      console.error(`[codex] spawn 错误:`, err);
      if (stderrText.length < MAX_STDERR_BYTES) {
        stderrText += `\nspawn 错误: ${err.message}`;
      }
    });

    try {
      if (!child.stdout) {
        yield { type: "error", message: "Codex 进程未提供标准输出流" };
        return;
      }
      for await (const chunk of child.stdout) {
        if (aborted) {
          yield { type: "error", message: "操作已中止" };
          return;
        }
        buffer += chunk.toString();
        if (buffer.length > MAX_LINE_BUFFER_BYTES) {
          killProcessTree(child);
          yield { type: "error", message: "Codex 输出缓冲区超出上限" };
          return;
        }
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          let parsed: CodexExecLine;
          try {
            parsed = JSON.parse(trimmed) as CodexExecLine;
          } catch {
            continue;
          }

          if (parsed.type === "thread.started" && parsed.thread_id) {
            capturedSessionId = parsed.thread_id;
            console.log(`[codex] 捕获 thread_id: ${capturedSessionId}`);
          }

          for (const evt of this.parseLine(parsed)) {
            if (evt.type === "tool_start" && evt.toolName && this.isDangerous(evt.toolName)) {
              if (approvedForThisSession.has(evt.toolName)) {
                yield evt;
                continue;
              }
              yield evt;
              let result: ToolApprovalResult;
              if (input.requestApproval && evt.toolName && evt.input) {
                result = await input.requestApproval({
                  id: evt.toolId ?? randomUUID(),
                  toolName: evt.toolName,
                  input: evt.input,
                  description: evt.tool,
                });
              } else {
                result = { decision: "denied", reason: "未配置审批通道，已默认拒绝高危操作" };
              }
              if (result.decision === "approved" || result.decision === "approved_for_session") {
                if (result.decision === "approved_for_session") {
                  approvedForThisSession.add(evt.toolName);
                }
              } else if (result.decision === "denied") {
                killProcessTree(child);
                yield { type: "error", message: result.reason || `用户拒绝了工具调用：${evt.toolName}` };
                return;
              } else if (result.decision === "aborted") {
                killProcessTree(child);
                yield { type: "error", message: "操作已中止" };
                return;
              }
            } else {
              if (evt.type === "delta") fullText += evt.text;
              if (evt.type === "done") {
                doneEmitted = true;
                yield { type: "done", text: fullText, sessionId: capturedSessionId };
                continue;
              }
              if (evt.type === "error") doneEmitted = true;
              yield evt;
            }
          }
        }
      }

      const trimmed = buffer.trim();
      if (trimmed && !aborted) {
        try {
          const parsed = JSON.parse(trimmed) as CodexExecLine;
          if (parsed.type === "thread.started" && parsed.thread_id) {
            capturedSessionId = parsed.thread_id;
          }
          for (const evt of this.parseLine(parsed)) {
            if (evt.type === "delta") fullText += evt.text;
            if (evt.type === "done") {
              doneEmitted = true;
              yield { type: "done", text: fullText, sessionId: capturedSessionId };
              continue;
            }
            if (evt.type === "error") doneEmitted = true;
            yield evt;
          }
        } catch {
          // 忽略
        }
      }

      if (!doneEmitted) {
        if (aborted) {
          yield { type: "error", message: "操作已中止或超时" };
        } else if (capturedSessionId) {
          yield { type: "done", text: fullText, sessionId: capturedSessionId };
        } else if (stderrText) {
          const msg = stderrText.trim().split("\n").slice(-3).join(" | ");
          yield { type: "error", message: `codex 错误: ${msg}` };
        } else if (fullText) {
          yield { type: "done", text: fullText };
        } else {
          yield { type: "error", message: "codex 无任何输出" };
        }
      }
    } finally {
      clearTimeout(execTimer);
      input.signal?.removeEventListener("abort", onAbort);
      killProcessTree(child);
    }
  }

  private parseLine(line: CodexExecLine): AgentEvent[] {
    const events: AgentEvent[] = [];

    switch (line.type) {
      case "thread.started":
        // 只捕获 thread_id，不发事件（由外层处理 sessionId）
        break;

      case "item.started": {
        const item = line.item;
        if (item?.type === "command_execution" && item.command) {
          const cmdShort = item.command.length > 100 ? item.command.slice(0, 100) + "..." : item.command;
          events.push({
            type: "tool_start",
            tool: cmdShort,
            toolId: item.id,
            toolName: "Bash",
            input: { command: item.command },
          });
        }
        break;
      }

      case "item.completed": {
        const item = line.item;
        if (!item) break;

        if (item.type === "agent_message" && item.text) {
          events.push({ type: "delta", text: item.text });
        } else if (item.type === "command_execution") {
          const cmdShort = item.command
            ? (item.command.length > 100 ? item.command.slice(0, 100) + "..." : item.command)
            : "command_execution";
          let result = item.aggregated_output ?? "";
          if (result.length > 200) result = result.slice(0, 200) + "...";
          events.push({ type: "tool_end", tool: cmdShort, result });
        }
        break;
      }

      case "turn.completed":
        events.push({ type: "done", text: "" });
        break;
    }

    return events;
  }

  /** 检查工具是否危险 */
  private isDangerous(toolName: string): boolean {
    return this.dangerousTools.has(toolName);
  }
}
