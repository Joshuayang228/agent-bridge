/**
 * 认证模块 —— 配对码 + device token 两步握手
 *
 * 流程：
 * 1. Gateway 启动使用 CSPRNG 生成 6 位配对码，显示在终端
 * 2. 手机端首次 connect 带配对码 → 恒定时间验证 + 爆破限流 → 返回 device token
 * 3. 后续 connect 带 device token → 直接通过
 *
 * 支持 GATEWAY_TOKEN 环境变量（固定 token 模式，跳过配对）。
 */

import { randomInt, timingSafeEqual } from "node:crypto";
import { customAlphabet } from "nanoid";

const generateToken = customAlphabet(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
  32,
);

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 60_000;
const MAX_DEVICE_TOKENS = 100;

function generatePairingCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export class AuthManager {
  private pairingCode: string;
  private deviceTokens = new Set<string>();
  private envToken: string | null;
  private failedPairAttempts = 0;
  private lockedUntil = 0;

  constructor() {
    this.pairingCode = generatePairingCode();
    this.envToken = process.env.GATEWAY_TOKEN ?? null;
  }

  /** 配对码展示（终端显示给用户） */
  get pairingCodeDisplay(): string {
    return this.pairingCode;
  }

  /** 是否设置了环境变量 token */
  hasEnvToken(): boolean {
    return this.envToken !== null;
  }

  /** 轮换配对码 */
  rotatePairingCode(): string {
    this.pairingCode = generatePairingCode();
    return this.pairingCode;
  }

  /**
   * 验证配对码，通过后颁发 device token
   * 带恒定时间比对与防暴力破解限流
   * @returns device token（成功）或 null（失败/锁定中）
   */
  pair(code: string): string | null {
    const now = Date.now();
    if (now < this.lockedUntil) {
      return null;
    }

    if (typeof code !== "string" || !safeEqual(code, this.pairingCode)) {
      this.failedPairAttempts += 1;
      if (this.failedPairAttempts >= MAX_FAILED_ATTEMPTS) {
        this.lockedUntil = now + LOCKOUT_MS;
        this.failedPairAttempts = 0;
      }
      return null;
    }

    this.failedPairAttempts = 0;
    this.lockedUntil = 0;
    const token = generateToken();
    if (this.deviceTokens.size >= MAX_DEVICE_TOKENS) {
      const oldest = this.deviceTokens.values().next().value;
      if (oldest) this.deviceTokens.delete(oldest);
    }
    this.deviceTokens.add(token);
    return token;
  }

  /** 验证 device token 或环境变量 token */
  verify(token: string | undefined): boolean {
    if (!token || typeof token !== "string") return false;
    if (this.envToken && safeEqual(token, this.envToken)) return true;
    for (const stored of this.deviceTokens) {
      if (safeEqual(token, stored)) return true;
    }
    return false;
  }

  /** 撤销 device token */
  revoke(token: string): void {
    this.deviceTokens.delete(token);
  }
}
