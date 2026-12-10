import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { homedir } from "node:os";

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface CcHistorySession {
  id: string;
  title: string;
  project: string;
  timestamp: number;
  messageCount: number;
}

export interface CcHistoryMessage {
  role: "user" | "assistant";
  text: string;
  timestamp: number;
}

interface CcHistoryJsonlLine {
  display?: string;
  timestamp?: number;
  project?: string;
  sessionId?: string;
  type?: string;
  message?: {
    role?: string;
    content?: string | Array<{ type: string; text?: string }>;
  };
}

export class ClaudeHistoryService {
  private claudeDir: string;

  constructor() {
    this.claudeDir = join(homedir(), ".claude");
  }

  isAvailable(): boolean {
    try {
      statSync(this.claudeDir);
      return true;
    } catch {
      return false;
    }
  }

  listSessions(limit = 50): CcHistorySession[] {
    try {
      const historyFile = join(this.claudeDir, "history.jsonl");
      const lines = readFileSync(historyFile, "utf-8").split("\n").filter(Boolean);
      const sessions: CcHistorySession[] = [];
      const seen = new Set<string>();

      for (let i = lines.length - 1; i >= 0 && sessions.length < limit; i--) {
        try {
          const line = JSON.parse(lines[i]) as CcHistoryJsonlLine;
          if (line.sessionId && !seen.has(line.sessionId)) {
            seen.add(line.sessionId);
            sessions.push({
              id: line.sessionId,
              title: line.display?.slice(0, 50) || "无标题",
              project: line.project || "",
              timestamp: line.timestamp || 0,
              messageCount: 0,
            });
          }
        } catch {
          // 忽略解析失败的行
        }
      }

      return sessions;
    } catch {
      return [];
    }
  }

  getMessages(sessionId: string, limit = 20, offset = 0): { messages: CcHistoryMessage[]; hasMore: boolean } {
    try {
      const sessionFile = this.findSessionFile(sessionId);
      if (!sessionFile) return { messages: [], hasMore: false };

      const lines = readFileSync(sessionFile, "utf-8").split("\n").filter(Boolean);
      const messages: CcHistoryMessage[] = [];

      for (const line of lines) {
        try {
          const evt = JSON.parse(line) as CcHistoryJsonlLine;
          if (evt.type === "user" && evt.message?.role === "user") {
            const text = this.extractText(evt.message.content);
            if (text) {
              messages.push({
                role: "user",
                text,
                timestamp: new Date(evt.timestamp || 0).getTime(),
              });
            }
          } else if (evt.type === "assistant" && evt.message?.role === "assistant") {
            const text = this.extractText(evt.message.content);
            if (text) {
              messages.push({
                role: "assistant",
                text,
                timestamp: new Date(evt.timestamp || 0).getTime(),
              });
            }
          }
        } catch {
          // 忽略解析失败的行
        }
      }

      const total = messages.length;
      const start = Math.max(0, total - offset - limit);
      const end = Math.max(0, total - offset);
      const paged = messages.slice(start, end);

      return {
        messages: paged,
        hasMore: start > 0,
      };
    } catch {
      return { messages: [], hasMore: false };
    }
  }

  private extractText(content: string | Array<{ type: string; text?: string }> | undefined): string {
    if (!content) return "";
    if (typeof content === "string") return content;
    return content
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text)
      .join("\n");
  }

  private findSessionFile(sessionId: string): string | null {
    if (!SAFE_SESSION_ID_RE.test(sessionId)) {
      return null;
    }
    try {
      const projectsDir = resolve(join(this.claudeDir, "projects"));
      const projectDirs = readdirSync(projectsDir);
      for (const proj of projectDirs) {
        const filePath = resolve(join(projectsDir, proj, `${sessionId}.jsonl`));
        if (!filePath.startsWith(projectsDir + sep)) {
          continue;
        }
        try {
          if (statSync(filePath).isFile()) {
            return filePath;
          }
        } catch {
          // 不在这个项目里
        }
      }
      return null;
    } catch {
      return null;
    }
  }
}

export const claudeHistory = new ClaudeHistoryService();
