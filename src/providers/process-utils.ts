import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
export const MAX_STDERR_BYTES = 32 * 1024;
export const MAX_LINE_BUFFER_BYTES = 4 * 1024 * 1024;
export const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60 * 1000; // 10 分钟上限

export function assertSafeSessionId(sessionId: string): string {
  if (!SAFE_SESSION_ID_RE.test(sessionId)) {
    throw new Error(`非法的 sessionId 格式`);
  }
  return sessionId;
}

/**
 * 安全启动 CLI 子进程（禁止 shell: true，彻底杜绝 OS 命令注入）
 * 在 Windows 上若目标为 npm 生成的 .cmd 包装脚本，自动解析其底层 JS 入口并用 process.execPath (node) 直接启动。
 */
export function spawnCliSafely(
  command: string,
  args: string[],
  cwd: string,
): ChildProcess {
  if (process.platform !== "win32") {
    return spawn(command, args, {
      shell: false,
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  let resolvedBin = command;
  try {
    const out = execFileSync("where.exe", [command], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    const candidates = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const exe = candidates.find((c) => c.toLowerCase().endsWith(".exe"));
    const cmd = candidates.find((c) => c.toLowerCase().endsWith(".cmd"));
    if (exe) {
      resolvedBin = exe;
    } else if (cmd) {
      // 解析 npm .cmd shim 中的 "%dp0%\...\xxx.exe" 或 "%dp0%\...\xxx.js" 并无 shell 直接启动
      const content = readFileSync(cmd, "utf-8");
      const exeMatch = content.match(/"%dp0%\\([^"]+\.exe)"/i);
      if (exeMatch) {
        resolvedBin = resolve(dirname(cmd), exeMatch[1]);
      } else {
        const jsMatch = content.match(/"%dp0%\\([^"]+\.(?:js|cjs|mjs))"/i);
        if (jsMatch) {
          const scriptPath = resolve(dirname(cmd), jsMatch[1]);
          return spawn(process.execPath, [scriptPath, ...args], {
            shell: false,
            cwd,
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
          });
        }
        resolvedBin = cmd;
      }
    }
  } catch {
    // 找不到时交由 spawn 返回标准 ENOENT
  }

  return spawn(resolvedBin, args, {
    shell: false,
    cwd,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** 终止子进程（Windows 上同时终止进程树，防止残留孤儿进程） */
export function killProcessTree(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
      });
      return;
    } catch {
      // 回退到默认 kill
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // 忽略已退出进程错误
  }
}
