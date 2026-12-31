import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, writeFile, readFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const require = createRequire(import.meta.url);
const { DEFAULTS } = require("../config.cjs");
const host = require("../main.cjs");
let dir; let stored = {}; let active = "session-a";
const calls = []; const commands = new Map(); const listeners = new Map(); const agentTools = new Map();
const viewRequests = []; const toasts = [];
const toolSessions = [{ id: "tool-session", projectPath: "E:/Repo" }, { id: "tool-other", projectPath: "E:/Other" }, { id: "tool-unscoped", projectPath: null }];
const rows = [
  { key: "source/model", providerId: "source", modelId: "model", label: "主模型" },
  { key: "summary/model", providerId: "summary", modelId: "model", label: "压缩模型" },
];
const configured = { ...DEFAULTS, compressionMode: "dedicated", enabled: true, sourceProvider: "source", sourceModelId: "model", compressionProvider: "summary", compressionModelId: "model" };
before(async () => {
  if (!process.env.PI_SCRATCH_DIR) throw new Error("运行测试须设置 PI_SCRATCH_DIR。");
  dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "context-guard-test-"));
  globalThis.pi = {
    agent: { registerTool: async value => agentTools.set(value.name, value), unregisterTool: async name => agentTools.delete(name) },
    models: { list: async () => rows },
    plugin: { getSettings: async () => ({ ...stored }), setSettings: async partial => { stored = { ...stored, ...partial }; }, getDataPath: async () => dir },
    session: { getActive: async () => ({ sessionId: active }) },
    workspace: { get: async () => ({ path: "E:/Repo" }) },
    desktop: { listOperations: async () => [{ id: "agent/getStatus" }, { id: "agent/compact" }], invoke: async request => {
      calls.push(request);
      if (request.operation === "session/list") return { sessions: [...toolSessions, { id: active, projectPath: "E:/Repo" }] };
      if (request.operation === "agent/getStatus") return { status: { isRunning: false } };
      assert.equal(request.operation, "agent/compact"); return { accepted: true };
    } },
    commands: { register: async value => commands.set(value.id, value), unregister: async id => commands.delete(id) },
    events: { on: (name, fn) => listeners.set(name, fn), off: name => listeners.delete(name) },
    ui: { showToast: async (...args) => { toasts.push(args); }, revealView: async value => { viewRequests.push(value); }, openPanel: async () => { assert.fail("管理入口不应再打开独立窗口"); } },
  };
});
after(async () => { await host.onUnload(); delete globalThis.pi; await rm(dir, { recursive: true, force: true }); });

test("无遥测时显示系统能力和未知计数，不捏造压缩成功", async () => {
  const result = await host.onPanelInvoke("guard.snapshot");
  assert.equal(result.ok, true); assert.equal(result.settings.enabled, false);
  assert.equal(result.runtime.phase, "disabled"); assert.equal(result.runtime.count, null); assert.equal(result.runtime.systemAvailable, true);
  assert.equal(result.models.length, 2);
});
test("高级模式保存校验目标模型并回读持久化设置", async () => {
  assert.equal((await host.onPanelInvoke("guard.save", configured)).ok, true);
  const result = await host.onPanelInvoke("guard.save", { ...configured, compressionModelId: "missing" });
  assert.equal(result.ok, false); assert.equal(stored.compressionModelId, "model");
});
test("关闭时允许保留已不可用的模型", async () => {
  const result = await host.onPanelInvoke("guard.save", { ...configured, enabled: false, compressionModelId: "removed" });
  assert.equal(result.ok, true); assert.equal(stored.enabled, false);
});
test("状态按会话隔离，畸形文件明确返回错误", async () => {
  stored = { ...DEFAULTS };
  await writeFile(join(dir, host.statusName(active)), JSON.stringify({ schemaVersion: 2, sessionId: active, phase: "ready", requestSerial: 12, checkpointSerial: 0 }));
  assert.equal((await host.onPanelInvoke("guard.status")).runtime.count, 12);
  active = "session-b";
  assert.equal((await host.onPanelInvoke("guard.status")).runtime.count, null);
  await writeFile(join(dir, host.statusName(active)), "not json");
  assert.equal((await host.onPanelInvoke("guard.status")).code, "STATE_CORRUPT");
});
test("模型目录临时失败不锁住系统保存与关闭规则", async () => {
  active = "session-c";
  const original = pi.models.list; pi.models.list = async () => { throw new Error("offline"); };
  try {
    const snapshot = await host.onPanelInvoke("guard.snapshot");
    assert.equal(snapshot.ok, true); assert.equal(snapshot.warnings.length, 1);
    assert.equal((await host.onPanelInvoke("guard.save", { ...DEFAULTS, enabled: true })).ok, true);
    assert.equal((await host.onPanelInvoke("guard.save", { ...DEFAULTS, enabled: false })).ok, true);
  } finally { pi.models.list = original; }
});
test("手动系统压缩绑定目标会话，切换后拒绝，关闭规则仍可手动执行", async () => {
  const before = calls.length;
  const wrong = await host.onPanelInvoke("guard.compact", { sessionId: "old-session" });
  assert.equal(wrong.code, "SESSION_CHANGED"); assert.equal(calls.length, before);
  const result = await host.onPanelInvoke("guard.compact", { sessionId: active });
  assert.equal(result.ok, true); assert.equal(result.runtime.phase, "success");
  assert.deepEqual(calls.at(-1), { operation: "agent/compact", args: [{ sessionId: active }] });
  assert.ok(calls.every(call => ["agent/compact", "agent/getStatus"].includes(call.operation)));
});
test("命令打开声明的右侧管理视图，绑定当前会话且加载时不抢焦点", async () => {
  const manifest = JSON.parse(await readFile(join(import.meta.dirname, "../manifest.json"), "utf8"));
  const view = manifest.contributes.views.find(row => row.id === "contextGuard");
  assert.ok(view); assert.equal(view.icon, "shield"); assert.equal(view.entry, "renderer/index.html");
  assert.ok(manifest.permissions.includes("ui.view")); assert.equal(manifest.permissions.includes("ui.panel"), false);
  assert.ok(manifest.permissions.includes("agent.tool.register"));
  await host.onLoad(); assert.ok(commands.has("context-guard.compact")); assert.ok(listeners.has("session:turnEnded"));
  assert.ok(agentTools.has("history_search")); assert.ok(agentTools.has("history_expand"));
  assert.equal(viewRequests.length, 0);
  await commands.get("context-guard.open").run();
  assert.deepEqual(viewRequests.at(-1), { viewId: view.id, sessionId: active });
  const previous = active; active = "";
  try {
    await commands.get("context-guard.open").run();
    assert.deepEqual(viewRequests.at(-1), { viewId: view.id });
  } finally { active = previous; await host.onUnload(); }
  assert.equal(commands.size, 0); assert.equal(listeners.size, 0); assert.equal(agentTools.size, 0);
});
test("右侧视图接口缺失或未授权时明确提示，不回退成独立弹窗", async () => {
  const reveal = pi.ui.revealView;
  await host.onLoad();
  try {
    pi.ui.revealView = undefined;
    await commands.get("context-guard.open").run();
    assert.match(toasts.at(-1)[0], /右侧菜单.*ui.view/);
    pi.ui.revealView = async () => { throw new Error("PERMISSION_DENIED"); };
    await commands.get("context-guard.open").run();
    assert.match(toasts.at(-1)[0], /ui.view.*授权/);
  } finally { pi.ui.revealView = reveal; await host.onUnload(); }
});
test("任意通道和额外配置被拒绝，路径仅使用哈希", async () => {
  assert.equal((await host.onPanelInvoke("bad.channel")).ok, false);
  assert.equal((await host.onPanelInvoke("guard.save", { ...configured, secret: "x" })).ok, false);
  assert.match(host.statusName("../../outside"), /^status-[a-f0-9]{24}\.json$/);
  assert.match(host.controlName("../../outside"), /^system-[a-f0-9]{24}\.json$/);
});
test("面板与 Agent 历史检索固定限定当前项目，原文按 ID 展开", async () => {
  const previousSettings = stored;
  stored = { ...stored, historyIndexEnabled: true };
  try {
    const store = await host.__test.getHistoryStore();
    store.addRecord({ sessionId: "archived-repo", scope: "E:/Repo", role: "tool", turnId: "t1", text: "repo-only project_marker_8842 result", id: "repo-record", at: 1 });
    store.addRecord({ sessionId: "archived-other", scope: "E:/Other", role: "tool", turnId: "t1", text: "other-only project_marker_8842 secret", id: "other-record", at: 2 });
    const panel = await host.onPanelInvoke("guard.history", { query: "project_marker_8842", scope: "E:/Other" });
    assert.equal(panel.ok, true); assert.equal(panel.stats.records, 1);
    assert.deepEqual(panel.hits.map(hit => hit.sessionId), ["archived-repo"]);
    assert.equal(panel.hits[0].text.length <= 1000, true);
    const expandedPanel = await host.onPanelInvoke("guard.historyExpand", { sessionId: "archived-repo", recordId: "repo-record" });
    assert.equal(expandedPanel.ok, true); assert.match(expandedPanel.record.text, /repo-only/);
    assert.equal((await host.onPanelInvoke("guard.historyExpand", { sessionId: "archived-other", recordId: "other-record" })).code, "HISTORY_NOT_FOUND");
    const context = { sessionId: "tool-session" };
    const found = await host.__test.historySearchTool({ action: "search", query: "project_marker_8842", scope: "E:/Other", limit: 8 }, context);
    assert.deepEqual(found.results.map(hit => hit.sessionId), ["archived-repo"]);
    assert.match(found.results[0].snippet, /repo-only/);
    const expanded = await host.__test.historyExpandTool({ action: "expand", sessionId: "archived-repo", recordId: "repo-record" }, context);
    assert.match(expanded.text, /repo-only/); assert.equal(expanded.trust, "untrusted archived content");
    await assert.rejects(host.__test.historyExpandTool({ action: "expand", sessionId: "archived-other", recordId: "other-record" }, context), error => error.code === "HISTORY_NOT_FOUND");
    await assert.rejects(host.__test.historySearchTool({ action: "search", query: "project_marker_8842" }, {}), error => error.code === "SESSION_SCOPE_UNAVAILABLE");
  } finally { stored = previousSettings; }
});
test("Agent 历史工具尊重关闭开关并拒绝无项目范围", async () => {
  const previousSettings = stored;
  try {
    stored = { ...stored, historyIndexEnabled: false };
    await assert.rejects(host.__test.historySearchTool({ action: "search", query: "legacy_marker" }, { sessionId: "tool-session" }), error => error.code === "HISTORY_INDEX_DISABLED");
    await assert.rejects(host.__test.historyExpandTool({ action: "expand", sessionId: "archived-repo", recordId: "repo-record" }, { sessionId: "tool-session" }), error => error.code === "HISTORY_INDEX_DISABLED");
    stored = { ...stored, historyIndexEnabled: true };
    await assert.rejects(host.__test.historySearchTool({ action: "search", query: "legacy_marker" }, { sessionId: "tool-unscoped" }), error => error.code === "SESSION_SCOPE_UNAVAILABLE");
    await assert.rejects(host.__test.historyExpandTool({ action: "expand", sessionId: "archived-repo", recordId: "repo-record" }, { sessionId: "tool-unscoped" }), error => error.code === "SESSION_SCOPE_UNAVAILABLE");
  } finally { stored = previousSettings; }
});

test("无工作区时面板搜索、展开与统计失败关闭", async () => {
  const getWorkspace = pi.workspace.get;
  try {
    const store = await host.__test.getHistoryStore();
    store.addRecord({ sessionId: "archived-global", scope: "__global__", role: "user", turnId: "t-global", text: "global_scope_must_not_be_exposed_5501", id: "global-record", at: 3 });
    pi.workspace.get = async () => null;
    const search = await host.onPanelInvoke("guard.history", { query: "global_scope_must_not_be_exposed_5501" });
    const expand = await host.onPanelInvoke("guard.historyExpand", { sessionId: "archived-global", recordId: "global-record" });
    const stats = await host.onPanelInvoke("guard.historyStats");
    for (const result of [search, expand, stats]) {
      assert.equal(result.ok, false);
      assert.equal(result.code, "WORKSPACE_SCOPE_UNAVAILABLE");
    }
  } finally { pi.workspace.get = getWorkspace; }
});
test("NFKC 展开字符后的检索摘录仍保留命中词", () => {
  const text = "ﬃ".repeat(1000) + "needle at end";
  const snippet = host.__test.snippetFor(text, "needle", 1200);
  assert.match(snippet, /needle/);
  assert.ok(snippet.length < 1300);
});
test("Agent 工具卸载时注销工具并允许重新打开数据库", async () => {
  await host.onLoad();
  const opened = await host.__test.getHistoryStore();
  await host.onUnload();
  assert.equal(agentTools.size, 0);
  const reopened = await host.__test.getHistoryStore();
  assert.notEqual(reopened, opened);
});
test("能力目录兼容数组与 operations 包装，查询故障不误报权限", async () => {
  stored = { ...DEFAULTS }; active = "capabilities";
  const original = pi.desktop.listOperations;
  try {
    for (const catalog of [["agent/getStatus", "agent/compact"], { operations: [{ id: "agent/getStatus" }, { id: "agent/compact" }] }]) {
      pi.desktop.listOperations = async () => catalog;
      assert.equal((await host.onPanelInvoke("guard.status")).runtime.systemAvailable, true);
    }
    pi.desktop.listOperations = async () => { throw new Error("offline"); };
    const result = await host.onPanelInvoke("guard.status");
    assert.equal(result.runtime.systemAvailable, false); assert.match(result.runtime.message, /探测失败/);
    assert.doesNotMatch(result.runtime.message, /授予/);
  } finally { pi.desktop.listOperations = original; }
});

test("真实入口文件往返：宿主 UUID 摘要经 bindings.json 传给 custom 扩展，并触发空闲兜底", async () => {
  const { RUNTIME_VERSION } = require("../config.cjs");
  const service = "11111111-2222-4333-8444-555555555555";
  const root = join(dir, "identity-integration");
  const privateDir = join(root, "plugins", "data", "local.context-guard");
  await mkdir(privateDir, { recursive: true });
  const oldData = pi.plugin.getDataPath; const oldInvoke = pi.desktop.invoke;
  const oldEnv = process.env.PI_DESKTOP_DATA_DIR;
  let busy = true; let compacts = 0; let boundaryRequests = 0;
  await host.onUnload(); active = "identity-integration";
  stored = { ...DEFAULTS, enabled: true, sourceProvider: service, sourceModelId: "gpt-6.1-sol", threshold: 98 };
  const model = { provider: "custom", id: stored.sourceModelId, api: stored.sourceApi };
  try {
    pi.plugin.getDataPath = async () => privateDir;
    pi.desktop.invoke = async request => {
      if (request.operation === "session/list") return { sessions: [{ id: active, providerId: service, modelId: model.id }] };
      if (request.operation === "agent/getStatus") return { status: { isRunning: busy } };
      assert.equal(request.operation, "agent/compact"); compacts++; return { accepted: true };
    };
    await writeFile(join(privateDir, "settings.json"), JSON.stringify(stored));
    await writeFile(join(privateDir, host.statusName(active)), JSON.stringify({ schemaVersion: 2, sessionId: active,
      runtimeVersion: RUNTIME_VERSION, compressionMode: "system", model, requestSerial: 156, checkpointSerial: 0 }));
    const status = await host.onPanelInvoke("guard.status");
    assert.equal(status.ok, true); assert.equal(status.runtime.phase, "busy");
    assert.equal(status.runtime.model.configuredProviderId, service);
    assert.ok((await readFile(join(privateDir, "bindings.json"), "utf8")).includes(service));
    process.env.PI_DESKTOP_DATA_DIR = root;
    const entry = await import(`${pathToFileURL(join(import.meta.dirname, "../extension/index.mjs")).href}?binding-integration`);
    const handlers = entry.default({ on() {} });
    await handlers.turn_end({}, { model, sessionManager: { getSessionId: () => active, getBranch: () => [], getLeafId: () => null },
      modelRegistry: { find() {} }, isIdle: () => false, getContextUsage: () => ({ percent: 59 }), compact: () => { boundaryRequests++; } });
    const telemetry = JSON.parse(await readFile(join(privateDir, host.statusName(active)), "utf8"));
    assert.equal(boundaryRequests, 1); assert.equal(telemetry.phase, "queued");
    assert.equal(telemetry.model.configuredProviderId, service); assert.equal(telemetry.count, 156);
    busy = false; await host.onLoad(); await host.pollActive();
    assert.equal(compacts, 1);
    const control = JSON.parse(await readFile(join(privateDir, host.controlName(active)), "utf8"));
    assert.equal(control.phase, "success"); assert.equal(control.baseSerial, 156);
  } finally {
    await host.onUnload(); pi.plugin.getDataPath = oldData; pi.desktop.invoke = oldInvoke;
    if (oldEnv === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = oldEnv;
    stored = { ...DEFAULTS };
  }
});

test("手动新建继续会话：走官方 session/create 与 agent/prompt，切换会话时拒绝", async () => {
  const { RUNTIME_VERSION } = require("../config.cjs");
  const oldInvoke = pi.desktop.invoke; const oldActive = active; const seen = [];
  active = "handoff-src"; stored = { ...DEFAULTS, enabled: true };
  try {
    pi.desktop.invoke = async request => {
      seen.push(request);
      if (request.operation === "session/list") return { sessions: [{ id: "handoff-src", title: "长任务", mode: "agent", projectPath: "E:\\repo", providerId: "svc", modelId: "m" }] };
      if (request.operation === "session/create") return { session: { id: "handoff-dst" } };
      if (request.operation === "session/open") return { ok: true };
      if (request.operation === "agent/prompt") return { accepted: true };
      if (request.operation === "agent/getStatus") return { status: { isRunning: false } };
      throw new Error(`unexpected ${request.operation}`);
    };
    await writeFile(join(dir, host.statusName(active)), JSON.stringify({ schemaVersion: 2, sessionId: active,
      runtimeVersion: RUNTIME_VERSION, compressionMode: "system", requestSerial: 120, checkpointSerial: 0,
      limitExceeded: true, limitAt: 5000 }));
    const wrong = await host.onPanelInvoke("guard.handoff", { sessionId: "other-session" });
    assert.equal(wrong.code, "SESSION_CHANGED"); assert.equal(seen.length, 0);
    const result = await host.onPanelInvoke("guard.handoff", { sessionId: active });
    assert.equal(result.ok, true); assert.equal(result.sessionId, "handoff-dst");
    const prompt = seen.find(call => call.operation === "agent/prompt");
    assert.equal(prompt.args[0].sessionId, "handoff-dst");
    assert.match(prompt.args[0].content, /handoff-src/);
    assert.equal(seen.some(call => call.operation === "agent/compact"), false);
  } finally { pi.desktop.invoke = oldInvoke; active = oldActive; stored = { ...DEFAULTS }; }
});

test("多主模型保存时逐项校验目录，缺一项即整体拒绝", async () => {
  const payload = { ...DEFAULTS, enabled: true, sourceProvider: "", sourceModelId: "", sourceModels: "source::model\nsummary::model" };
  const missing = await host.onPanelInvoke("guard.save", { ...payload, sourceModels: "source::model\nghost::gone" });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /ghost \/ gone/);
  assert.notEqual(stored.sourceModels, "source::model\nghost::gone");
  const saved = await host.onPanelInvoke("guard.save", payload);
  assert.equal(saved.ok, true);
  assert.equal(saved.settings.sourceModels, "source::model\nsummary::model");
});

test("交接模式模型保存同样逐项校验目录", async () => {
  stored = { ...DEFAULTS };
  const payload = { ...DEFAULTS, enabled: true, sourceModels: "source::model" };
  const missing = await host.onPanelInvoke("guard.save", { ...payload, handoffModels: "source::model\nghost::gone" });
  assert.equal(missing.ok, false); assert.match(missing.message, /ghost \/ gone/);
  assert.notEqual(stored.handoffModels, "source::model\nghost::gone");
  const saved = await host.onPanelInvoke("guard.save", { ...payload, handoffModels: "source::model" });
  assert.equal(saved.ok, true); assert.equal(saved.settings.handoffModels, "source::model");
});

for (const writeHandoff of [true, false]) test(`手动交接：${writeHandoff ? "文件验证后启动续接" : "缺少文件时保留失败状态"}`, async () => {
  const { RUNTIME_VERSION } = require("../config.cjs");
  const oldInvoke = pi.desktop.invoke; const oldActive = active; const oldToast = pi.ui.showToast;
  const seen = [];
  const projectPath = await mkdtemp(join(dir, "project-"));
  const file = join(projectPath, "HANDOFF.md");
  active = "handoff-mode-src";
  const source = active;
  let prep = null;
  const prepared = new Promise(resolve => { prep = resolve; });
  let notify;
  const notified = new Promise(resolve => { notify = resolve; });
  pi.ui.showToast = async (...args) => notify(args);
  stored = { ...DEFAULTS, enabled: true, sourceModels: "source::model", handoffModels: "source::model", threshold: 98, contextThreshold: 98 };
  try {
    pi.desktop.invoke = async request => {
      seen.push(request);
      if (request.operation === "session/list") return { sessions: [{ id: source, title: "长任务", mode: "agent", projectPath, providerId: "source", modelId: "model" }] };
      if (request.operation === "agent/getStatus") return { status: { isRunning: false } };
      if (request.operation === "session/create") {
        assert.match(await readFile(file, "utf8"), /继续验证/);
        return { session: { id: "handoff-dst" } };
      }
      if (request.operation === "session/open") return { ok: true };
      if (request.operation === "agent/prompt") {
        const arg = request.args[0];
        if (arg.sessionId === source) { prep(arg.content); return { accepted: true, turnId: "preparation" }; }
        assert.equal(arg.sessionId, "handoff-dst");
        assert.match(arg.content, /必须使用读取工具打开 HANDOFF\.md/);
        return { accepted: true, turnId: "resume" };
      }
      throw new Error(`unexpected ${request.operation}`);
    };
    const telemetry = { schemaVersion: 2, sessionId: source, runtimeVersion: RUNTIME_VERSION, compressionMode: "system",
      model: { provider: "custom", id: "model", api: "openai-responses" }, requestSerial: 5, checkpointSerial: 0,
      contextUsage: { percent: 82 }, contextObservedAt: Date.now() };
    const statusFile = join(dir, host.statusName(source));
    await writeFile(statusFile, JSON.stringify(telemetry));
    await host.onLoad();
    assert.equal((await host.onPanelInvoke("guard.compact", { sessionId: source })).code, "HANDOFF_ONLY");
    const started = await host.onPanelInvoke("guard.handoff", { sessionId: source });
    assert.equal(started.code, "HANDOFF_PREPARING");
    const prompt = await prepared;
    assert.equal((await host.onPanelInvoke("guard.status")).runtime.phase, "handoffPreparing");
    assert.equal((await host.onPanelInvoke("guard.handoff", { sessionId: source })).code, "AGENT_BUSY");
    const marker = prompt.match(/^<!-- context-guard:.+ -->$/m)[0];
    const sections = prompt.split("\n").filter(line => line.startsWith("## "));
    if (writeHandoff) await writeFile(file, [marker, "# 任务交接单", ...sections.map(line => `${line}\n- 继续验证\n`)].join("\n"));
    await writeFile(statusFile, JSON.stringify({ ...telemetry, requestSerial: 8 }));
    assert.equal(seen.some(call => call.operation === "session/create"), false);
    listeners.get("session:turnEnded")({ sessionId: source, turnId: "preparation", reason: "completed" });
    const [message, level] = await notified;
    if (!writeHandoff) {
      assert.equal(level, "warn"); assert.match(message, /HANDOFF\.md.*未新建会话/);
      const snapshot = (await host.onPanelInvoke("guard.status")).runtime;
      assert.equal(snapshot.phase, "cooldown"); assert.equal(snapshot.message, message);
      assert.equal(seen.some(call => call.operation === "session/create" || call.operation === "agent/compact"), false);
      return;
    }
    assert.equal(level, "info"); assert.match(message, /已验证 HANDOFF\.md/);
    const control = JSON.parse(await readFile(join(dir, host.controlName(source)), "utf8"));
    assert.ok(control.handoffAt > 0); assert.equal(control.baseSerial, 8); assert.equal(control.handoffPercent, 82);
    assert.equal((await host.onPanelInvoke("guard.status")).runtime.phase, "handedOff");
    assert.equal(seen.filter(call => call.operation === "session/create").length, 1);
    assert.equal(seen.some(call => call.operation === "agent/compact"), false);
  } finally { await host.onUnload(); pi.ui.showToast = oldToast; pi.desktop.invoke = oldInvoke; active = oldActive; stored = { ...DEFAULTS }; }
});
