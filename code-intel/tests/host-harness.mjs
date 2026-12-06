import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

export const runnerPath = process.env.CODE_INTEL_HOST_RUNNER;
export const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export async function loadOfficialRunner(cwd, sessionId) {
  if (!runnerPath) throw new Error("CODE_INTEL_HOST_RUNNER is required.");
  const { TrustedExtensionRunner } = await import(pathToFileURL(runnerPath).href);
  const diagnostics = [];
  const bridge = {
    sessionId, cwd, getModel: () => undefined, setModel: async () => true,
    getThinkingLevel: () => "off", setThinkingLevel: () => {}, isIdle: () => true, abort: () => {},
    hasPendingMessages: () => false, getContextUsage: () => undefined, compact: () => {},
    getSystemPrompt: () => "", getActiveTools: () => [], getAllTools: () => [], setActiveTools: () => {},
    getSessionName: () => undefined, setSessionName: () => {}, sendUserMessage: () => {},
    waitForIdle: async () => {}, newSession: async () => ({ cancelled: false }), fork: async () => ({ cancelled: false }),
    requestUi: async (_extension, request) => ({ kind: request.kind }),
    publishCommands: () => {}, publishDiagnostics: (items) => diagnostics.push(...items),
  };
  const entry = path.join(pluginRoot, "extension", "index.mjs");
  const runner = new TrustedExtensionRunner({ specs: [{ id: entry, entry, root: pluginRoot, label: "Code Intelligence", source: "plugin" }], bridge });
  const [report] = await runner.load();
  assert.equal(report.state, "loaded", JSON.stringify(runner.getDiagnostics()));
  assert.deepEqual(report.toolNames, ["code_intel"]);
  const tool = runner.getAgentTools().find((item) => item.name === "code_intel");
  assert.ok(tool);
  return {
    runner, tool, diagnostics,
    query: (params, signal = new AbortController().signal) => tool.execute("host-query", params, signal),
    edit: (event) => runner.emit("tool_result", event, (acc, next) => ({ ...(acc ?? {}), ...next })),
  };
}
