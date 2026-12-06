import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { diagnosticsAfterEdit, executeCodeIntel } from "../extension/tool.mjs";
import { fixture, fakeSettings, context, until, running } from "./helpers.mjs";

const hover = { action: "hover", path: "a.ts", line: 1, utf16Column: 7 };
const editEvent = (toolName = "Edit") => ({ toolName, input: { path: "a.ts" }, content: [{ type: "text", text: "edit-ok" }], details: { preserved: true }, isError: false });

test("real stdio process supports all actions and didChange", async (t) => {
  const f = await fixture(t, { text: "BROKEN const value = 1;" });
  assert.match((await f.run(hover)).details.text, /BROKEN/);
  for (const action of ["definition", "references", "documentSymbols"]) {
    const result = await f.run({ ...hover, action });
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(result.details.items[0].location?.path ?? result.details.items[0].path, "a.ts");
    assert.ok(!JSON.stringify(result).includes("file:///"));
  }
  const symbols = await f.run({ action: "workspaceSymbols", query: "value" });
  assert.equal(symbols.details.serverId, "fake");
  assert.equal(symbols.details.items[0].location.path, "a.ts");
  const diagnostics = await f.run({ action: "diagnostics", path: "a.ts" });
  assert.equal(diagnostics.details.fresh, true);
  assert.equal(diagnostics.details.items[0].range.start.line, 1);
  await f.write("const value = 2;");
  const clean = await f.run({ action: "diagnostics", path: "a.ts" });
  assert.equal(clean.details.fresh, true);
  assert.deepEqual(clean.details.items, []);
  const state = await (await f.client()).request("request-child-pid", {});
  assert.equal(state.documents[0].version, 2);
});

test("shared initialization survives cancellation of one caller", async (t) => {
  const f = await fixture(t, { mode: "slow-init" });
  const controller = new AbortController();
  const first = f.run(hover, { signal: controller.signal });
  const second = f.run(hover, { sessionId: "other" });
  await delay(30);
  controller.abort();
  assert.equal((await first).details.code, "TOOL_ABORTED");
  assert.equal((await second).details.ok, true);
  assert.equal(f.manager.workspaces.values().next().value.clients.size, 1);
  assert.equal(f.manager.sessionAbortControllers.size, 0);
});

test("same relative name in simultaneous workspaces never crosses roots", async (t) => {
  const a = await fixture(t, { text: "workspace_A" });
  const b = await fixture(t, { text: "workspace_B" });
  const results = await Promise.all([
    executeCodeIntel({ manager: a.manager, params: hover, cwd: a.root, sessionId: "a" }),
    executeCodeIntel({ manager: a.manager, params: hover, cwd: b.root, sessionId: "b" }),
  ]);
  assert.match(results[0].details.text, /workspace_A/);
  assert.match(results[1].details.text, /workspace_B/);
  assert.equal(a.manager.workspaces.size, 2);
  const pids = [...a.manager.workspaces.values()].flatMap((workspace) => [...workspace.clients.values()].map(({ client }) => client.child.pid));
  assert.equal(new Set(pids).size, 2);
});

test("request timeout and abort send cancellation and clear pending entries", async (t) => {
  const f = await fixture(t, { mode: "hang-hover", limits: { requestTimeoutMs: 80 } });
  const timeout = await f.run(hover);
  assert.equal(timeout.details.code, "LSP_REQUEST_TIMEOUT");
  const client = await f.client();
  const controller = new AbortController();
  const pending = f.run(hover, { signal: controller.signal });
  await until(() => client.pending.size === 1);
  controller.abort();
  assert.equal((await pending).details.code, "TOOL_ABORTED");
  assert.equal(client.pending.size, 0);
  const state = await client.request("request-child-pid", {});
  assert.equal(state.cancels, 2);
});

test("session shutdown cancels only that session and closes the last owner", async (t) => {
  const f = await fixture(t, { mode: "hang-hover", limits: { requestTimeoutMs: 1000, idleShutdownMs: 30 } });
  const client = await f.client();
  await f.manager.retainSession(context(f.root, "other"));
  const query = f.run(hover);
  await until(() => client.pending.size === 1);
  await f.manager.releaseSession(f.ctx);
  assert.equal((await query).details.code, "TOOL_ABORTED");
  assert.equal(client.state, "ready");
  await f.manager.releaseSession(context(f.root, "other"));
  await until(() => client.state === "stopped");
  assert.equal(f.manager.workspaces.size, 0);
});

test("missing executable and startup timeout produce actionable codes", async (t) => {
  const settings = fakeSettings();
  const servers = JSON.parse(settings.serversJson);
  servers.servers.at(-1).command = "code-intel-executable-does-not-exist";
  settings.serversJson = JSON.stringify(servers);
  const missing = await fixture(t, { settings });
  assert.equal((await missing.run(hover)).details.code, "SERVER_NOT_FOUND");
  const hung = await fixture(t, { mode: "no-init", limits: { startupTimeoutMs: 100 } });
  assert.equal((await hung.run(hover)).details.code, "SERVER_START_TIMEOUT");
  assert.equal((await hung.client().catch((error) => error)).code, "SERVER_START_TIMEOUT");
});

test("unsupported methods and oversized queries fail before semantic requests", async (t) => {
  const f = await fixture(t, { mode: "unsupported" });
  assert.equal((await f.run(hover)).details.code, "LSP_METHOD_UNSUPPORTED");
  assert.equal((await f.run({ action: "workspaceSymbols", query: "x", path: "a.ts" })).details.code, "LSP_METHOD_UNSUPPORTED");
  assert.equal((await f.run({ action: "workspaceSymbols", query: "x".repeat(513) })).details.code, "INVALID_ARGUMENT");
});

test("crashing server receives at most two restarts within its window", async (t) => {
  const f = await fixture(t, { mode: "crash-on-hover" });
  for (let index = 0; index < 3; index++) assert.equal((await f.run(hover)).details.code, "LSP_SERVER_CRASHED");
  assert.equal((await f.run(hover)).details.code, "LSP_RESTART_LIMIT");
});

test("bad frames close transport and fragmented frames remain supported", async (t) => {
  const bad = await fixture(t, { mode: "bad-frame" });
  assert.equal((await bad.run(hover)).details.code, "LSP_FRAME_TOO_LARGE");
  const fragmented = await fixture(t, { mode: "fragmented" });
  assert.equal((await fragmented.run(hover)).details.ok, true);
});

test("push diagnostics reject old versions while waiting for matching clean results", async (t) => {
  const f = await fixture(t, { mode: "stale-first", text: "BROKEN" });
  assert.equal((await f.run({ action: "diagnostics", path: "a.ts" })).details.items.length, 1);
  await f.write("fixed");
  const result = await f.run({ action: "diagnostics", path: "a.ts" });
  assert.equal(result.details.fresh, true);
  assert.deepEqual(result.details.items, []);
});

test("pull diagnostics are correlated with the synchronized version", async (t) => {
  const f = await fixture(t, { mode: "pull", text: "BROKEN" });
  const result = await f.run({ action: "diagnostics", path: "a.ts" });
  assert.equal(result.details.fresh, true);
  assert.equal(result.details.items[0].code, "FAKE001");
});

test("versionless pushes from the latest sync are fresh and reach the edit hook", async (t) => {
  // jdtls 这类服务器推送不带 version：用「推送发生在该文档最近一次同步之后」关联，
  // 否则 Java 永远拿不到编辑后诊断。
  const f = await fixture(t, { mode: "versionless", text: "BROKEN", settings: fakeSettings("versionless", { diagnosticsWaitMs: 400 }) });
  const result = await f.run({ action: "diagnostics", path: "a.ts" });
  assert.equal(result.details.fresh, true);
  assert.equal(result.details.items.length, 1);
  const hook = await diagnosticsAfterEdit({ manager: f.manager, event: editEvent(), cwd: f.root, sessionId: "test" });
  assert.match(hook?.content?.at(-1)?.text ?? "", /FAKE001/);
});

test("versionless diagnostics from an older sync stay stale", async (t) => {
  const f = await fixture(t, { mode: "versionless-silent", text: "BROKEN", settings: fakeSettings("versionless-silent", { diagnosticsWaitMs: 120 }) });
  assert.equal((await f.run({ action: "diagnostics", path: "a.ts" })).details.fresh, true);
  await f.write("still BROKEN but edited");
  const stale = await f.run({ action: "diagnostics", path: "a.ts" });
  assert.equal(stale.details.fresh, false);
  const hook = await diagnosticsAfterEdit({ manager: f.manager, event: editEvent(), cwd: f.root, sessionId: "test" });
  assert.equal(hook, undefined);
});

test("edit hook preserves original blocks and warning severity/coordinates", async (t) => {
  const f = await fixture(t, { mode: "warning", text: "BROKEN" });
  const event = editEvent("Write");
  const original = structuredClone(event);
  const hook = await diagnosticsAfterEdit({ manager: f.manager, event, cwd: f.root, sessionId: "test" });
  assert.deepEqual(event, original);
  assert.deepEqual(hook.content[0], event.content[0]);
  assert.match(hook.content[1].text, /WARNING 1:1/);
  assert.ok(Buffer.byteLength(hook.content[1].text) <= 4096);
});

test("hook cold startup is bounded and failed edits never initialize LSP", async (t) => {
  const f = await fixture(t, { mode: "no-init", settings: fakeSettings("no-init", { diagnosticsWaitMs: 80 }) });
  assert.equal(await diagnosticsAfterEdit({ manager: f.manager, event: { ...editEvent(), isError: true }, cwd: f.root, sessionId: "test" }), undefined);
  assert.equal(f.manager.workspaces.size, 0);
  const start = performance.now();
  assert.equal(await diagnosticsAfterEdit({ manager: f.manager, event: editEvent(), cwd: f.root, sessionId: "test" }), undefined);
  assert.ok(performance.now() - start < 500);
});

test("configuration replacement stops the previous child without accumulating clients", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run(hover)).details.ok, true);
  const oldPid = (await f.client()).child.pid;
  f.update(fakeSettings("huge"));
  const result = await f.run(hover);
  assert.equal(result.details.truncated, true);
  assert.ok(result.content[0].text.length <= 12000);
  assert.equal(await running(oldPid), false);
  assert.equal(f.manager.workspaces.values().next().value.clients.size, 1);
});

test("stop cleans owned descendants as well as the immediate process", async (t) => {
  const f = await fixture(t, { mode: "tree" });
  const client = await f.client();
  const { pid, descendant } = await client.request("request-child-pid", {});
  assert.ok(descendant);
  assert.equal(await running(descendant), true);
  await client.stop();
  await until(async () => !await running(descendant));
  assert.equal(await running(pid), false);
});

test("open-document quota evicts the least recently used file instead of failing", async (t) => {
  const f = await fixture(t, { limits: { maxDocumentBytes: 50, maxOpenDocumentsPerWorkspace: 1 } });
  assert.equal((await f.run(hover)).details.ok, true);
  await f.write("const other = 1", "b.ts");
  // 配额只有 1 时，新文件仍然可以查询：旧文档被 didClose 淘汰，而不是让所有新查询失败。
  assert.equal((await f.run({ ...hover, path: "b.ts" })).details.ok, true);
  const state = await (await f.client()).request("request-child-pid", {});
  assert.deepEqual(state.documents.map((doc) => doc.uri.split("/").pop()), ["b.ts"]);
  await f.write("x".repeat(51));
  assert.equal((await f.run(hover)).details.code, "INVALID_ARGUMENT");
});

test("active sessions keep LSP warm; closing a session starts bounded idle retention", async (t) => {
  const f = await fixture(t, { limits: { idleShutdownMs: 40 } });
  assert.equal((await f.run(hover)).details.ok, true);
  const client = [...f.manager.workspaces.values()][0].clients.get("fake").client;
  await delay(100);
  assert.equal(client.state, "ready");
  assert.equal(f.manager.retainedSessions.size, 1);

  await f.manager.releaseSession(f.ctx);
  assert.equal(client.state, "ready");
  assert.equal(f.manager.workspaces.size, 1);
  await until(() => client.state === "stopped");
  assert.equal(f.manager.workspaces.size, 0);
  assert.equal((await f.run(hover)).details.ok, true);
});

test("idle workspace cap evicts the least-recently-used workspace but preserves active roots", async (t) => {
  const first = await fixture(t, { limits: { idleShutdownMs: 10000, maxIdleWorkspaces: 1 } });
  const second = await fixture(t);
  assert.equal((await first.run(hover)).details.ok, true);
  const firstClient = [...first.manager.workspaces.values()][0].clients.get("fake").client;

  await delay(15);
  assert.equal((await executeCodeIntel({ manager: first.manager, params: hover, cwd: second.root, sessionId: "second" })).details.ok, true);
  const firstRoot = [...first.manager.workspaces.keys()][0];
  const secondClient = [...first.manager.workspaces.values()].find((workspace) => workspace.root !== firstRoot)?.clients.get("fake").client;
  assert.ok(secondClient);
  await first.manager.releaseSession(first.ctx);
  assert.equal(firstClient.state, "ready");
  assert.equal(secondClient.state, "ready");

  await first.manager.releaseSession(context(second.root, "second"));
  await until(() => firstClient.state === "stopped");
  assert.equal(secondClient.state, "ready");
  assert.equal(first.manager.workspaces.size, 1);
  assert.equal([...first.manager.workspaces.values()][0].clients.get("fake").client, secondClient);
});

test("stopping during crash cleanup prevents a queued restart from escaping ownership", async (t) => {
  const f = await fixture(t);
  const client = await f.client();
  const originalTerminate = client.terminate;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  client.terminate = async (...args) => { await gate; return originalTerminate(...args); };
  client.child.kill();
  await until(() => Boolean(client.terminationPromise));
  const restarting = client.start().then(() => "ready", (error) => error.code);
  const stopping = client.stop();
  release();
  assert.equal(await restarting, "TOOL_ABORTED");
  await stopping;
  assert.equal(client.state, "stopped");
  assert.equal(client.child, null);
});

test("cancelling a queued sync never releases the underlying file queue early", async (t) => {
  const f = await fixture(t, { text: "old value" });
  const client = await f.client();
  const read = client.readDocument;
  let release;
  let captured;
  let reads = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  client.readDocument = async (...args) => {
    reads++;
    if (!captured) { captured = await read(...args); await gate; return captured; }
    return read(...args);
  };
  const file = (await f.manager.clientFor({ cwd: f.root, sessionId: "test", filePath: "a.ts" })).file;
  const first = client.syncDocument(file);
  await until(() => Boolean(captured));
  const controller = new AbortController();
  const second = client.syncDocument(file, controller.signal).catch((error) => error.code);
  controller.abort();
  assert.equal(await second, "TOOL_ABORTED");
  await f.write("new value");
  const third = client.syncDocument(file);
  await delay(25);
  const readsBeforeRelease = reads;
  release();
  await Promise.all([first, third]);
  assert.equal(readsBeforeRelease, 1);
  const remote = await client.request("request-child-pid", {});
  assert.equal(remote.documents[0].text, "new value");
  assert.equal(remote.documents[0].version, 2);
});

test("explicit pull diagnostics refresh after a synchronized dependency changes", async (t) => {
  const f = await fixture(t, { mode: "pull", text: "const value = 1" });
  assert.deepEqual((await f.run({ action: "diagnostics", path: "a.ts" })).details.items, []);
  await f.write("BROKEN dependency", "b.ts");
  assert.equal((await f.run({ ...hover, path: "b.ts" })).details.ok, true);
  const result = await f.run({ action: "diagnostics", path: "a.ts" });
  assert.equal(result.details.fresh, true);
  assert.equal(result.details.items[0]?.code, "FAKE001");
});

test("unsynchronized disk change in a dependency no longer yields a fresh answer", async (t) => {
  // 回归：b.ts 先被 synchronized，随后在磁盘上被改坏（Bash/git 路径），
  // 此时只查询 a.ts 不得返回 fresh:true 的空诊断。
  const f = await fixture(t, { mode: "pull", text: "// a\n" });
  await f.write("// b clean\n", "b.ts");
  assert.equal((await f.run({ ...hover, path: "b.ts" })).details.ok, true);
  const before = await f.run({ action: "diagnostics", path: "a.ts" });
  assert.deepEqual(before.details.items, []);
  await f.write("BROKEN dependency\n", "b.ts");
  const after = await f.run({ action: "diagnostics", path: "a.ts" });
  assert.equal(after.details.items.length, 1, "a.ts 必须看到刷新后的依赖");
  assert.equal(after.details.items[0].code, "FAKE001");
});

test("server-initiated UI requests are answered instead of rejected", async (t) => {
  const f = await fixture(t, { mode: "progress", text: "const value = 1;\n" });
  assert.equal((await f.run(hover)).details.ok, true);
  await until(async () => {
    const state = await (await f.client()).request("request-child-pid", {});
    return state.progressReply !== "none";
  }, 3000);
  const state = await (await f.client()).request("request-child-pid", {});
  const reply = JSON.parse(state.progressReply);
  assert.equal(reply.result, null);
  assert.equal(reply.error, undefined);
});

test("a deleted open document is closed instead of lingering in the server view", async (t) => {
  const f = await fixture(t, { text: "const value = 1;\n" });
  await f.write("// other\n", "b.ts");
  assert.equal((await f.run({ ...hover, path: "b.ts" })).details.ok, true);
  await rm(path.join(f.root, "b.ts"));
  assert.equal((await f.run(hover)).details.ok, true);
  const state = await (await f.client()).request("request-child-pid", {});
  assert.deepEqual(state.documents.map((doc) => doc.uri.split("/").pop()), ["a.ts"]);
});

test("prepareDocument reads an unchanged target only once", async (t) => {
  const f = await fixture(t);
  const client = await f.client();
  const read = client.readDocument;
  let reads = 0;
  client.readDocument = (...args) => { reads++; return read(...args); };
  const file = path.join(f.root, "a.ts");
  await client.prepareDocument(file);
  assert.equal(reads, 1);
  await client.prepareDocument(file);
  assert.equal(reads, 2);
});

test("dependency refresh preserves actual query recency for LRU eviction", async (t) => {
  const f = await fixture(t, { limits: { maxOpenDocumentsPerWorkspace: 2 } });
  await f.write("const b = 1;", "b.ts");
  await f.write("const c = 1;", "c.ts");
  for (const name of ["a.ts", "b.ts", "a.ts", "c.ts"]) {
    assert.equal((await f.run({ ...hover, path: name })).details.ok, true);
  }
  const state = await (await f.client()).request("request-child-pid", {});
  assert.deepEqual(state.documents.map((doc) => doc.uri.split("/").pop()).sort(), ["a.ts", "c.ts"]);
});

test("concurrent opens cannot exceed the document quota", async (t) => {
  const f = await fixture(t, { limits: { maxOpenDocumentsPerWorkspace: 1 } });
  await f.write("const b = 1;", "b.ts");
  const client = await f.client();
  const read = client.readDocument;
  let release;
  let reads = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  client.readDocument = async (...args) => { const bytes = await read(...args); reads++; await gate; return bytes; };
  const pending = ["a.ts", "b.ts"].map((name) => client.syncDocument(path.join(f.root, name)));
  try { await until(() => reads === 2); } finally { release(); }
  await Promise.all(pending);
  assert.equal(client.documents.size, 1);
  const state = await client.request("request-child-pid", {});
  assert.equal(state.documents.length, 1);
});

test("a pull response stays stale when a dependency changes while it is in flight", async (t) => {
  const f = await fixture(t, { mode: "pull" });
  const client = await f.client();
  await f.write("// clean", "b.ts");
  await client.prepareDocument(path.join(f.root, "b.ts"));
  const document = await client.prepareDocument(path.join(f.root, "a.ts"));
  const request = client.request.bind(client);
  let release;
  let captured = false;
  const gate = new Promise((resolve) => { release = resolve; });
  client.request = async (...args) => {
    const report = await request(...args);
    if (args[0] === "textDocument/diagnostic") { captured = true; await gate; }
    return report;
  };
  const pending = client.diagnosticsFor(document, { waitMs: 1000 });
  try {
    await until(() => captured);
    await f.write("BROKEN dependency", "b.ts");
    await client.prepareDocument(path.join(f.root, "b.ts"));
  } finally { release(); }
  const stale = await pending;
  assert.equal(stale.fresh, false);
  assert.deepEqual(stale.items, []);
  client.request = request;
  const current = await client.diagnosticsFor(document, { waitMs: 1000 });
  assert.equal(current.fresh, true);
  assert.equal(current.items[0].code, "FAKE001");
});

test("edit hooks leave missing or non-array original content untouched", async (t) => {
  const f = await fixture(t, { text: "BROKEN" });
  for (const content of [undefined, "edit-ok", { type: "text", text: "edit-ok" }]) {
    const event = { ...editEvent(), content };
    const original = structuredClone(event);
    assert.equal(await diagnosticsAfterEdit({ manager: f.manager, event, cwd: f.root, sessionId: "test" }), undefined);
    assert.deepEqual(event, original);
  }
});

test("initialize declares the workspace root without promising folder changes", async (t) => {
  // 回归：声明 workspace.workspaceFolders 会让 Pyright 1.1.408 在 initialized 后彻底不应答。
  // 本客户端只有一个固定根且从不发送 didChangeWorkspaceFolders，因此不该声明该能力。
  const f = await fixture(t);
  assert.equal((await f.run(hover)).details.ok, true);
  const { initialize } = await (await f.client()).request("request-child-pid", {});
  assert.equal(initialize.workspaceFolders.length, 1);
  assert.ok(initialize.rootUri.startsWith("file:///"));
  assert.equal(initialize.capabilities.workspace.workspaceFolders, undefined);
  assert.equal(initialize.capabilities.workspace.configuration, true);
});

test("configuration replies are empty objects so configuration-gated servers keep answering", async (t) => {
  // 回归：pyright 1.1.408 在部分环境收到 null 配置项后会停止应答所有请求（同一工作区回 {} 正常）。
  const f = await fixture(t, { mode: "config-gate" });
  assert.equal((await f.run(hover)).details.ok, true);
  const state = await (await f.client()).request("request-child-pid", {});
  assert.deepEqual(state.configReply, [{}]);
});

test("empty workspace symbol results explain the loaded-document boundary", async (t) => {
  const f = await fixture(t, { mode: "empty-symbols" });
  const result = await f.run({ action: "workspaceSymbols", query: "nothing" });
  assert.equal(result.details.ok, true);
  assert.deepEqual(result.details.items, []);
  assert.match(result.details.hint, /has loaded/);
});

test("server args expand workspace and data-directory placeholders", async (t) => {
  const settings = fakeSettings("normal");
  const servers = JSON.parse(settings.serversJson);
  const fake = servers.servers.at(-1);
  fake.args = [...fake.args, "--ws=${workspace}", "--data=${dataRoot}/jdtls/${workspaceHash}", "--keep=${unknown}"];
  settings.serversJson = JSON.stringify(servers);
  settings.dataRoot = "C:/plugin-data";
  const f = await fixture(t, { settings });
  assert.equal((await f.run(hover)).details.ok, true);
  const { argv } = await (await f.client()).request("request-child-pid", {});
  assert.ok(argv.includes(`--ws=${f.root}`), JSON.stringify(argv));
  assert.ok(argv.includes("--keep=${unknown}"), JSON.stringify(argv));
  const dataArg = argv.find((item) => item.startsWith("--data="));
  assert.match(dataArg, /^--data=C:\/plugin-data\/jdtls\/[0-9a-f]{12}$/);
});
