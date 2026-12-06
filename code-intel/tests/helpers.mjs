import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { LspManager } from "../extension/lsp-manager.mjs";
import { executeCodeIntel } from "../extension/tool.mjs";

export const fakePath = fileURLToPath(new URL("./fake-lsp.mjs", import.meta.url));
export const context = (cwd, id = "test") => ({ cwd, signal: new AbortController().signal, sessionManager: { getSessionId: () => id } });
export function fakeSettings(mode = "normal", overrides = {}) {
  return {
    diagnosticsAfterEdit: true, diagnosticsWaitMs: 800,
    serversJson: JSON.stringify({ servers: [
      { id: "typescript", enabled: false }, { id: "pyright", enabled: false }, { id: "gopls", enabled: false },
      { id: "fake", command: process.execPath, args: [fakePath], languageId: "typescript", extensions: [".ts"], environment: { FAKE_LSP_MODE: mode } },
    ] }), ...overrides,
  };
}
export async function fixture(t, { mode = "normal", text = "const value = 1;\n", limits = {}, settings } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "code-intel-integration-"));
  await writeFile(path.join(root, "a.ts"), text);
  let current = settings ?? fakeSettings(mode);
  const manager = new LspManager({ settingsProvider: () => current, limits: { startupTimeoutMs: 2000, requestTimeoutMs: 1000, idleShutdownMs: 2000, ...limits } });
  t.after(async () => { await manager.closeAll(); await rm(root, { recursive: true, force: true }); });
  return {
    root, manager, ctx: context(root),
    update: (value) => { current = value; },
    write: (text, name = "a.ts") => writeFile(path.join(root, name), text),
    run: (params, options = {}) => executeCodeIntel({ manager, params, cwd: root, sessionId: "test", ...options }),
    client: async () => (await manager.clientFor({ cwd: root, sessionId: "test", filePath: "a.ts" })).client,
  };
}
export async function until(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("condition deadline exceeded");
    await delay(10);
  }
}
export async function running(pid) {
  try {
    if (process.platform === "linux") {
      const { readFile } = await import("node:fs/promises");
      const status = await readFile(`/proc/${pid}/stat`, "utf8");
      if (status.slice(status.lastIndexOf(")") + 2).startsWith("Z")) return false;
    }
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}
