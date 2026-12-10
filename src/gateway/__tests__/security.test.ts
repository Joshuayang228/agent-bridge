import { describe, it, expect } from "vitest";
import { AuthManager } from "../auth.js";
import { ClaudeHistoryService } from "../claude-history.js";
import { assertSafeSessionId } from "../../providers/process-utils.js";

describe("Security Hardening Regression Tests", () => {
  it("AuthManager locks out after 5 consecutive failed pairing attempts", () => {
    const auth = new AuthManager();
    const validCode = auth.pairingCodeDisplay;
    const wrongCode = validCode === "000000" ? "999999" : "000000";

    for (let i = 0; i < 5; i++) {
      expect(auth.pair(wrongCode)).toBeNull();
    }
    // 锁定期间即使输入正确配对码也必须被拒绝
    expect(auth.pair(validCode)).toBeNull();
  });

  it("ClaudeHistoryService rejects path traversal sessionIds", () => {
    const history = new ClaudeHistoryService();
    expect(history.getMessages("../../etc/passwd")).toEqual({ messages: [], hasMore: false });
    expect(history.getMessages("..\\..\\Windows\\win.ini")).toEqual({ messages: [], hasMore: false });
  });

  it("assertSafeSessionId rejects shell metacharacters and traversal", () => {
    expect(assertSafeSessionId("abc_123-XYZ")).toBe("abc_123-XYZ");
    expect(() => assertSafeSessionId("abc; calc.exe")).toThrow();
    expect(() => assertSafeSessionId("abc && dir")).toThrow();
    expect(() => assertSafeSessionId("../secret")).toThrow();
    expect(() => assertSafeSessionId("")).toThrow();
  });
});
