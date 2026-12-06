import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { LspManager } from "../extension/lsp-manager.mjs";
import { executeCodeIntel } from "../extension/tool.mjs";

test("diagnose invalid workspace path classification", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "code-intel-diagnostic-"));
  const manager = new LspManager({ settingsProvider: () => ({ serversJson: "{}", diagnosticsAfterEdit: true, diagnosticsWaitMs: 0 }) });
  try {
    await assert.rejects(
      manager.clientFor({ cwd: root, sessionId: "diagnostic", filePath: "../x.ts" }),
      (error) => {
        return error.code === "WORKSPACE_PATH_DENIED";
      },
    );
    const result = await executeCodeIntel({ manager, params: { action: "hover", path: "../x.ts", line: 1, utf16Column: 1 }, cwd: root, sessionId: "diagnostic" });
    assert.equal(result.details.code, "WORKSPACE_PATH_DENIED");
  } finally {
    await manager.closeAll();
    await rm(root, { recursive: true, force: true });
  }
});
