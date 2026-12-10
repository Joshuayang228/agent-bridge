/**
 * ClaudeCodeProvider —— 接入 Claude Code CLI
 *
 * 通过 spawn `claude -p <message> --output-format stream-json --verbose --include-partial-messages`
 * 拿到逐行 JSON 输出，解析后转成 AgentEvent 流式推送。
 *
 * 事件映射（启用 --include-partial-messages 后，stream_event 是真正的 token 流）：
 *   stream_event.content_block_delta.text_delta → delta（token-by-token）
 *   assistant.content[].type === "tool_use"     → tool_start（带完整参数描述）
 *   assistant.content[].type === "text"         → delta（仅在未启用 stream_event 时推送，避免重复）
 *   tool_result                                 → tool_end
 *   result                                      → done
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

// Claude Code stream-json 的行类型
interface CCLine {
  type: string;
  subtype?: string;
  message?: {
    content?: Array<
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
    >;
  };
  // tool_result 行
  content?: string | Array<{ type: "text"; text: string }>;
  tool_use_id?: string;
  // result 行
  result?: string;
  is_error?: boolean;
  session_id?: string;
  // stream_event 行（--include-partial-messages 时）
  event?: {
    type: string; // message_start, content_block_start, content_block_delta, content_block_stop, message_delta, message_stop
    delta?: {
      type: string; // text_delta, input_json_delta
      text?: string;
      partial_json?: string;
    };
    content_block?: {
      type: string; // text, tool_use
      id?: string;
      name?: string;
      text?: string;
    };
  };
}

export class ClaudeCodeProvider implements AgentProvider {
  readonly info: AgentInfo;
  private allowedTools: string[];
  private dangerousTools: Set<string>;
  // 按 sessionId 隔离的会话级已批准工具白名单（最多保留 50 个会话）
  private sessionApprovedTools = new Map<string, Set<string>>();

  constructor(config: AgentConfig) {
    this.info = {
      id: config.id,
      name: config.name,
      type: config.type,
      capabilities: config.capabilities,
    };
    this.allowedTools = config.allowedTools ?? [];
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
    const parseState = { streamEventSeen: false };
    const approvedForThisSession = this.getSessionApprovedSet(input.sessionId);

    const args = [
      "-p", input.message,
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];

    if (input.resumeSessionId) {
      args.push("--resume", assertSafeSessionId(input.resumeSessionId));
    }

    if (this.allowedTools.length > 0) {
      args.push("--allowedTools", ...this.allowedTools);
    }

    const spawnCwd = input.cwd ?? process.cwd();
    console.log(`[cc] spawn claude (cwd: ${spawnCwd}, resume: ${Boolean(input.resumeSessionId)})`);

    const child = spawnCliSafely("claude", args, spawnCwd);

    let fullText = "";
    let buffer = "";
    let doneEmitted = false;
    let stderrText = "";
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
      console.error(`[cc] stderr: ${text}`);
    });

    child.on("error", (err: Error) => {
      console.error(`[cc] spawn 错误:`, err);
      if (stderrText.length < MAX_STDERR_BYTES) {
        stderrText += `\nspawn 错误: ${err.message}`;
      }
    });

    try {
      if (!child.stdout) {
        yield { type: "error", message: "CC 进程未提供标准输出流" };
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
          yield { type: "error", message: "CC 输出缓冲区超出上限" };
          return;
        }
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          let parsed: CCLine;
          try {
            parsed = JSON.parse(trimmed) as CCLine;
          } catch {
            continue;
          }

          const events = this.parseLine(parsed, parseState);

          for (const evt of events) {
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
                fullText = evt.text;
                doneEmitted = true;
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
          const parsed = JSON.parse(trimmed) as CCLine;
          const events = this.parseLine(parsed, parseState);
          for (const evt of events) {
            if (evt.type === "delta") fullText += evt.text;
            if (evt.type === "done") {
              fullText = evt.text;
              doneEmitted = true;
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
        } else if (fullText) {
          yield { type: "done", text: fullText };
        } else if (stderrText) {
          const msg = stderrText.trim().split("\n").slice(-3).join(" | ");
          yield { type: "error", message: `CC 错误: ${msg}` };
        } else {
          yield { type: "error", message: "CC 无任何输出" };
        }
      }
    } finally {
      clearTimeout(execTimer);
      input.signal?.removeEventListener("abort", onAbort);
      killProcessTree(child);
    }
  }

  /** 检查工具是否危险 */
  private isDangerous(toolName: string): boolean {
    return this.dangerousTools.has(toolName);
  }

  /** 解析单行 JSON，转成 AgentEvent 列表 */
  private parseLine(line: CCLine, parseState: { streamEventSeen: boolean }): AgentEvent[] {
    const events: AgentEvent[] = [];

    switch (line.type) {
      case "stream_event": {
        parseState.streamEventSeen = true;
        const evt = line.event;
        if (!evt) break;

        if (evt.type === "content_block_delta") {
          const delta = evt.delta;
          if (delta?.type === "text_delta" && delta.text) {
            events.push({ type: "delta", text: delta.text });
          }
        }
        break;
      }

      case "assistant": {
        const contents = line.message?.content ?? [];
        for (const c of contents) {
          if (c.type === "text" && c.text) {
            if (!parseState.streamEventSeen) {
              events.push({ type: "delta", text: c.text });
            }
          } else if (c.type === "tool_use") {
            const desc = formatToolDesc(c.name, c.input);
            events.push({
              type: "tool_start",
              tool: `${c.name}: ${desc}`,
              toolId: c.id,
              toolName: c.name,
              input: c.input,
            });
          }
        }
        break;
      }

      case "tool_result": {
        let result = "";
        if (typeof line.content === "string") {
          result = line.content;
        } else if (Array.isArray(line.content)) {
          result = line.content.map((c) => c.text).join("");
        }
        // 截断过长的结果
        if (result.length > 200) result = result.slice(0, 200) + "...";
        events.push({ type: "tool_end", tool: line.tool_use_id ?? "unknown", result });
        break;
      }

      case "result": {
        console.log(`[cc] result line: is_error=${line.is_error}, session_id=${line.session_id ?? "无"}, result=${JSON.stringify(line.result)?.slice(0, 100)}`);
        if (line.is_error) {
          events.push({ type: "error", message: line.result ?? "未知错误" });
        } else {
          events.push({ type: "done", text: line.result ?? "", sessionId: line.session_id });
        }
        break;
      }
    }

    return events;
  }
}

function formatToolDesc(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case "Bash":
      return String(input.command ?? "");
    case "Read":
    case "Write":
    case "Edit":
      return String(input.file_path ?? "");
    case "Grep":
      return String(input.pattern ?? "");
    case "Glob":
      return String(input.pattern ?? "");
    default:
      return JSON.stringify(input).slice(0, 100);
  }
}
