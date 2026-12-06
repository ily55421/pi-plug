import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import codeIntel from "../extension/index.mjs";
import { fixture, fakeSettings, context, until } from "./helpers.mjs";

function harness(manager) {
  const tools = new Map();
  const handlers = new Map();
  codeIntel({ registerTool: (tool) => tools.set(tool.name, tool), on: (name, handler) => handlers.set(name, handler) }, manager);
  return { tools, handlers };
}

test("extension uses the v0.24 five-argument execution signature and session context", async (t) => {
  const f = await fixture(t);
  const { tools, handlers } = harness(f.manager);
  const tool = tools.get("code_intel");
  assert.ok(tool);
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["action", "path", "line", "utf16Column", "query", "includeDeclaration"].sort());
  await handlers.get("session_start")({}, f.ctx);
  const result = await tool.execute("call-1", { action: "hover", path: "a.ts", line: 1, utf16Column: 7 }, f.ctx.signal, () => {}, f.ctx);
  assert.equal(result.details.ok, true);
  assert.equal(f.manager.retainedSessions.size, 1);
  await handlers.get("session_shutdown")({ reason: "quit" }, f.ctx);
  assert.equal(f.manager.workspaces.size, 0);
});

test("successful Write with file_path alias appends a diagnostic without altering original details", async (t) => {
  const f = await fixture(t, { text: "BROKEN" });
  const { handlers } = harness(f.manager);
  const event = { toolName: "Write", input: { file_path: path.join(f.root, "a.ts") }, content: [{ type: "text", text: "original" }], details: { digest: "retain" }, isError: false };
  const original = structuredClone(event);
  const result = await handlers.get("tool_result")(event, f.ctx);
  assert.equal(result.content.length, 2);
  assert.equal(result.details, undefined);
  assert.equal(result.isError, undefined);
  assert.deepEqual(event, original);
  assert.match(result.content[1].text, /ERROR 1:1/);
});

test("disabled diagnostics, unrelated tools and failed edits pass through", async (t) => {
  const f = await fixture(t, { settings: fakeSettings("normal", { diagnosticsAfterEdit: false }) });
  const { handlers } = harness(f.manager);
  const result = await handlers.get("tool_result")({ toolName: "Edit", input: { path: "a.ts" }, content: [] }, f.ctx);
  assert.equal(result, undefined);
  f.update(fakeSettings());
  for (const event of [{ toolName: "Read", input: { path: "a.ts" } }, { toolName: "Edit", isError: true, input: { path: "a.ts" } }, { toolName: "Write", input: {} }]) {
    assert.equal(await handlers.get("tool_result")(event, f.ctx), undefined);
  }
  assert.equal(f.manager.workspaces.size, 0);
});

test("hook fails open for invalid configuration, absent server and path escape", async (t) => {
  const f = await fixture(t);
  const { handlers } = harness(f.manager);
  const event = { toolName: "Edit", input: { path: "../outside.ts" }, content: [] };
  assert.equal(await handlers.get("tool_result")(event, f.ctx), undefined);
  f.update(fakeSettings("normal", { serversJson: "invalid" }));
  assert.equal(await handlers.get("tool_result")({ ...event, input: { path: "a.ts" } }, f.ctx), undefined);
});

test("cancelled execution does not start a server and unknown arguments cannot select commands", async (t) => {
  const f = await fixture(t);
  const { tools } = harness(f.manager);
  const controller = new AbortController();
  controller.abort();
  const result = await tools.get("code_intel").execute("call", { action: "hover", path: "a.ts", line: 1, utf16Column: 1, command: "evil" }, controller.signal, null, context(f.root));
  assert.equal(result.details.code, "TOOL_ABORTED");
  assert.equal(tools.get("code_intel").parameters.additionalProperties, false);
  assert.equal(f.manager.workspaces.size, 0);
});
