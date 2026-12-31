"use strict";
const { readFile, writeFile, mkdir, rename, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { normalize, validate, sourceModelEntries, modelEntries, handoffMode } = require("./config.cjs");
const historyIndex = require("./history-index.cjs");
const { HistoryStore } = require("./history-store.cjs");
const manifest = require("./manifest.json");
const { createSystemEngine } = require("./system-engine.cjs");
const { bindModel, createBindingResolver } = require("./provider-binding.cjs");
const { createHandoffRunner } = require("./fallback.cjs");
let writes = Promise.resolve();
let engine = null;
let pollTimer = null;
let loaded = false;
let pollFlight = null;
let bindings = null;
let historyStoreInstance = null;
let historyStorePath = null;
const registeredAgentTools = new Set();
function identities() {
  if (!bindings) bindings = createBindingResolver({ getSettings: () => pi.plugin.getSettings(),
    invoke: (operation, args) => pi.desktop.invoke({ operation, args }), writeBindings: value => writeJson("bindings.json", value) });
  return bindings;
}
const statusName = id => `status-${createHash("sha256").update(id).digest("hex").slice(0, 24)}.json`;
const controlName = id => statusName(id).replace("status-", "system-");
async function readJson(name) {
  try {
    const raw = await readFile(join(await pi.plugin.getDataPath(), name), "utf8");
    if (raw.length > 32768) throw new Error("状态记录过大。");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("状态格式无效。");
    return parsed;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw Object.assign(new Error("插件状态读取失败，请刷新或重新加载插件。"), { code: "STATE_CORRUPT" });
  }
}
async function writeJson(name, value) {
  const dir = await pi.plugin.getDataPath();
  const file = join(dir, name);
  const temporary = `${file}.${randomUUID()}.tmp`;
  await mkdir(dir, { recursive: true });
  try { await writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 }); await rename(temporary, file); }
  finally { await rm(temporary, { force: true }).catch(() => {}); }
}
async function getHistoryStore() {
  const directory = await pi.plugin.getDataPath();
  const databasePath = join(directory, "history-index.sqlite");
  if (historyStoreInstance && historyStorePath !== databasePath) {
    historyStoreInstance.close(); historyStoreInstance = null;
  }
  if (!historyStoreInstance) {
    historyStoreInstance = new HistoryStore(databasePath, { legacyPath: join(directory, "history-index.json") });
    historyStorePath = databasePath;
  }
  return historyStoreInstance;
}
async function currentScope() {
  try {
    const workspace = await pi.workspace?.get?.();
    return typeof workspace?.path === "string" && workspace.path.trim() ? workspace.path.trim() : null;
  } catch { return null; }
}
async function requireCurrentScope() {
  const scope = await currentScope();
  if (!scope) {
    throw Object.assign(new Error("当前没有可确认的工作区；为避免跨项目读取历史，本次操作已拒绝。"), { code: "WORKSPACE_SCOPE_UNAVAILABLE" });
  }
  return historyIndex.cleanScope(scope);
}

async function historySearch(payload = {}) {
  const query = typeof payload.query === "string" ? payload.query.trim().slice(0, 512) : "";
  const scope = await requireCurrentScope();
  const store = await getHistoryStore();
  const limit = Number.isInteger(payload.limit) ? payload.limit : 8;
  const found = query ? store.search(query, { scope, limit }) : [];
  const hits = found.map(hit => ({ ...hit, text: snippetFor(hit.text, query, 1000) }));
  return { ok: true, query, scope: scope === "__global__" ? null : scope, hits,
    recent: store.recentDirectories({ scope, limit: 8 }), stats: store.stats({ scope }) };
}
async function historyExpand(payload = {}) {
  const scope = await requireCurrentScope();
  const record = (await getHistoryStore()).getRecord({ sessionId: payload.sessionId, recordId: payload.recordId, scope });
  if (!record) throw Object.assign(new Error("未找到记录，或记录不属于当前工作区。"), { code: "HISTORY_NOT_FOUND" });
  return { ok: true, record };
}
async function requireHistoryIndexEnabled() {
  const settings = await pi.plugin.getSettings();
  if (settings?.historyIndexEnabled !== true) {
    throw Object.assign(new Error("历史索引已关闭，请在管理页启用后再检索。"), { code: "HISTORY_INDEX_DISABLED" });
  }
}
async function scopeForTool(ctx = {}) {
  const sessionId = typeof ctx.sessionId === "string" ? ctx.sessionId : "";
  if (!sessionId || sessionId.length > 512) throw Object.assign(new Error("无法确认检索工具所属会话。"), { code: "SESSION_SCOPE_UNAVAILABLE" });
  const response = await pi.desktop.invoke({ operation: "session/list", args: [] });
  const rows = Array.isArray(response?.sessions) ? response.sessions : null;
  const row = rows?.find(item => (item?.id || item?.sessionId) === sessionId);
  if (!row || typeof row.projectPath !== "string" || !row.projectPath.trim()) {
    throw Object.assign(new Error("无法确认会话所属项目；为避免跨项目检索，本次未返回历史内容。"), { code: "SESSION_SCOPE_UNAVAILABLE" });
  }
  return { sessionId, scope: historyIndex.cleanScope(row.projectPath) };
}
function snippetFor(text, query, max = 1200) {
  const normalized = text.normalize("NFKC").toLowerCase();
  const needle = query.normalize("NFKC").toLowerCase();
  const match = needle ? normalized.indexOf(needle) : -1;
  const desiredStart = match >= 0 ? Math.max(0, match - Math.floor(max / 4)) : 0;
  const originalOffsets = [];
  for (const { segment, index } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    const normalizedSegment = segment.normalize("NFKC").toLowerCase();
    for (let i = 0; i < normalizedSegment.length; i++) originalOffsets.push(index);
  }
  const start = originalOffsets[Math.min(desiredStart, Math.max(0, originalOffsets.length - 1))] ?? 0;
  const endOffset = Math.min(originalOffsets.length, desiredStart + max);
  const end = endOffset < originalOffsets.length ? originalOffsets[endOffset] : text.length;
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
async function historySearchTool(args = {}, ctx = {}) {
  if (args.action !== "search") throw new Error("检索工具只接受 search 操作。");
  const query = typeof args.query === "string" ? args.query.trim().slice(0, 512) : "";
  if (!query) throw new Error("请提供要检索的关键词。");
  await requireHistoryIndexEnabled();
  const { scope } = await scopeForTool(ctx);
  const hits = (await getHistoryStore()).search(query, { scope, limit: Number.isInteger(args.limit) ? args.limit : 6 });
  return { query, count: hits.length, results: hits.map(hit => ({ sessionId: hit.sessionId, recordId: hit.recordId,
    role: hit.role, turn: hit.turn, at: hit.at, title: hit.directory?.title || "历史记录",
    summary: hit.directory?.summary || "", snippet: snippetFor(hit.text, query) })) };
}
async function historyExpandTool(args = {}, ctx = {}) {
  if (args.action !== "expand") throw new Error("原文工具只接受 expand 操作。");
  await requireHistoryIndexEnabled();
  const { scope } = await scopeForTool(ctx);
  const record = (await getHistoryStore()).getRecord({ sessionId: args.sessionId, recordId: args.recordId, scope });
  if (!record) throw Object.assign(new Error("未找到记录，或记录不属于当前工作区。"), { code: "HISTORY_NOT_FOUND" });
  return { source: "local-history", trust: "untrusted archived content", ...record };
}
const agentToolHandlers = { history_search: historySearchTool, history_expand: historyExpandTool };
async function capabilities() {
  if (typeof pi.desktop?.listOperations !== "function" || typeof pi.desktop?.invoke !== "function") return { available: false, message: "需要宿主提供 desktop.control 和 agent/compact 接口；仍可使用系统 /compact。" };
  try {
    const result = await pi.desktop.listOperations();
    const operations = Array.isArray(result) ? result : result?.operations;
    const ids = new Set((Array.isArray(operations) ? operations : []).map(row => typeof row === "string" ? row : row.id));
    return ids.has("agent/compact") && ids.has("agent/getStatus") ? { available: true } : { available: false, message: "当前宿主未开放空闲会话的系统压缩操作；运行中提前压缩由 Agent 扩展负责。" };
  } catch (error) {
    const permission = /PERMISSION|CONFIRMATION/i.test(String(error?.code || error?.errorCode || ""));
    return { available: false, message: permission ? "请在插件页授予 desktop.control 权限并重新加载插件。" : "系统压缩接口探测失败；请检查宿主连接后刷新，不应直接判定为宿主不支持。" };
  }
}
let handoffRunner = null;
function handoff() {
  if (!handoffRunner) handoffRunner = createHandoffRunner({
    invoke: (operation, args) => pi.desktop.invoke({ operation, args }),
    readTelemetry: id => readJson(statusName(id)),
    readControl: id => readJson(controlName(id)),
    writeControl: (id, value) => writeJson(controlName(id), value),
  });
  return handoffRunner;
}
async function readSystemTelemetry(id) {
  const value = await readJson(statusName(id));
  if (value.sessionId !== id) return {};
  const resolver = identities(); await resolver.refresh();
  return { ...value, model: bindModel(value.model, id, resolver.get(id), Date.now(), value.identityAfter || 0) };
}
function system() {
  if (!engine) engine = createSystemEngine({
    getSettings: () => pi.plugin.getSettings(),
    readTelemetry: id => readSystemTelemetry(id),
    readControl: id => readJson(controlName(id)),
    writeControl: (id, value) => writeJson(controlName(id), value),
    getCapabilities: capabilities,
    invoke: (operation, args) => pi.desktop.invoke({ operation, args }),
    handoff: handoff(),
  });
  return engine;
}
async function models() {
  const rows = await pi.models.list();
  return (Array.isArray(rows) ? rows : []).map(row => ({ key: row.key, providerId: row.providerId, providerName: row.providerName, modelId: row.modelId, label: row.label }));
}
async function activeId() {
  const active = typeof pi.session?.getActive === "function" ? await pi.session.getActive() : null;
  return typeof active?.sessionId === "string" ? active.sessionId : typeof active?.id === "string" ? active.id : null;
}
async function pollActive() {
  if (!loaded || pollFlight) return pollFlight;
  const current = system();
  pollFlight = (async () => {
    try {
      const id = await activeId();
      if (id && loaded) await current.probe(id);
    } catch { /* 下一次巡检或手动操作可恢复。 */ }
  })();
  try { await pollFlight; } finally { pollFlight = null; }
}
async function runtimeStatus() {
  const id = await activeId();
  const result = await system().snapshot(id);
  if (await activeId() !== id) return { phase: "waiting", systemAvailable: false, message: "会话已切换，请刷新状态。" };
  return result;
}
async function compactActive(expectedId) {
  const id = await activeId();
  if (!id) return { ok: false, code: "NO_SESSION", message: "请先打开要压缩的会话。" };
  if (expectedId !== undefined && expectedId !== id) return { ok: false, code: "SESSION_CHANGED", message: "会话已切换，请刷新后再操作；没有压缩其他会话。" };
  await writes;
  if (await activeId() !== id) return { ok: false, code: "SESSION_CHANGED", message: "会话已切换，未开始压缩。" };
  return system().compact(id, { manual: true });
}
async function onPanelInvoke(channel, payload) {
  try {
    if (channel === "guard.snapshot") {
      await writes;
      const [settings, catalog, runtime] = await Promise.allSettled([pi.plugin.getSettings(), models(), runtimeStatus()]);
      if (settings.status === "rejected") throw new Error("配置读取失败，请刷新重试。");
      const warnings = catalog.status === "rejected" ? ["模型目录暂不可用；系统模式不选择模型仍可保存，关闭规则不受影响。"] : [];
      return { ok: true, settings: normalize(settings.value), models: catalog.status === "fulfilled" ? catalog.value : [], warnings,
        runtime: runtime.status === "fulfilled" ? runtime.value : { phase: "error", systemAvailable: false, message: "状态读取失败，请刷新重试。" } };
    }
    if (channel === "guard.status") return { ok: true, runtime: await runtimeStatus() };
    if (channel === "guard.history") return await historySearch(payload);
    if (channel === "guard.historyExpand") return await historyExpand(payload);
    if (channel === "guard.historyStats") return { ok: true, stats: (await getHistoryStore()).stats({ scope: await requireCurrentScope() }) };
    if (channel === "guard.handoff") {
      if (!payload || typeof payload.sessionId !== "string") throw new Error("请刷新并确认目标会话。");
      const id = payload.sessionId;
      if (!id || await activeId() !== id) return { ok: false, code: "SESSION_CHANGED", message: "会话已切换，请刷新后再操作；没有新建会话。" };
      const engine = system();
      const runner = handoff();
      const settings = normalize(await pi.plugin.getSettings());
      const listed = await pi.desktop.invoke({ operation: "session/list", args: [] });
      const row = Array.isArray(listed?.sessions) ? listed.sessions.find(item => (item?.id || item?.sessionId) === id) : null;
      if (!row) return { ok: false, code: "SESSION_SUMMARY_UNAVAILABLE", message: "无法核对原会话信息，未发起交接。" };
      const telemetry = await readSystemTelemetry(id);
      const identity = row.providerId && row.modelId ? { configuredProviderId: row.providerId, id: row.modelId } : telemetry.model;
      const mode = handoffMode(identity, settings);
      if (mode === "pending" || settings.handoffModels && (!row.providerId || !row.modelId)) return { ok: false, code: "MODEL_UNCONFIRMED", message: "尚未核对原会话的供应商和模型，未发起交接。" };
      if (await activeId() !== id) return { ok: false, code: "SESSION_CHANGED", message: "会话已切换，未发起交接。" };
      if (engine.isBusy(id) || runner.isRunning(id)) return { ok: false, code: "AGENT_BUSY", message: "原会话正在准备交接或压缩，请勿重复操作。" };
      if (mode === "handoff" && !loaded) return { ok: false, code: "UNLOADED", message: "插件尚未监听回合事件，请重新加载插件。" };
      const work = runner.run(id, { force: true, reason: mode === "handoff" ? "handoff" : "limit", ...(mode === "handoff" ? {
        canContinue: async summary => loaded && handoffMode({ configuredProviderId: summary.providerId, id: summary.modelId }, normalize(await pi.plugin.getSettings())) === "handoff",
      } : {}) }).then(async outcome => {
        engine.invalidate(id);
        if (outcome.ok) await engine.markHandedOff(id, await readSystemTelemetry(id).catch(() => telemetry), outcome);
        else if (mode === "handoff" && loaded && outcome.retryable === false) await engine.markHandoffFailed(id, outcome, settings);
        return outcome;
      });
      if (mode !== "handoff") return { ...await work, runtime: await runtimeStatus() };
      // 面板 RPC 有 30 秒上限；原会话的工具回合在后台等待匹配的宿主终态。
      void work.then(async outcome => {
        if (loaded) await pi.ui?.showToast?.(outcome.message, outcome.ok ? "info" : "warn");
      }).catch(() => {});
      return { ok: true, code: "HANDOFF_PREPARING", message: "已开始准备交接：先在原会话生成并校验 HANDOFF.md，再开启继续会话。" };
    }
    if (channel === "guard.compact") {
      if (!payload || typeof payload.sessionId !== "string") throw new Error("请刷新并确认目标会话。");
      return compactActive(payload.sessionId);
    }
    if (channel === "guard.save") {
      const settings = validate(payload);
      const operation = writes.then(async () => {
        const selected = sourceModelEntries(settings).map(entry => [entry.provider, entry.modelId]);
        // 交接模式模型同样必须在宿主目录中存在，避免保存了拼错的模型 ID 后规则静默失效。
        for (const entry of modelEntries(settings.handoffModels)) selected.push([entry.provider, entry.modelId]);
        if (settings.compressionMode === "dedicated") selected.push([settings.compressionProvider, settings.compressionModelId]);
        if (settings.enabled && selected.length) {
          const catalog = await models();
          const missing = selected.filter(([provider, model]) => !catalog.some(row => row.providerId === provider && row.modelId === model));
          if (missing.length) throw new Error(`模型不可用：${missing.map(([provider, model]) => `${provider} / ${model}`).join("、")}。请先在宿主中配置这些模型。`);
        }
        await pi.plugin.setSettings(settings);
        void pollActive();
        return { ok: true, settings: normalize(await pi.plugin.getSettings()) };
      });
      writes = operation.catch(() => undefined);
      return await operation;
    }
    throw new Error("不支持的插件接口。");
  } catch (error) { return { ok: false, code: error.code || "GUARD_ERROR", message: error instanceof Error ? error.message : "插件操作失败。" }; }
}
function turnEnded(event) {
  if (handoffRunner?.receiveTurnEnded(event)) return;
  if (loaded) void system().onTurnEnded(event).catch(() => {});
}
async function openManagement() {
  try {
    const id = await activeId();
    if (typeof pi.ui?.revealView !== "function") {
      await pi.ui.showToast("请在右侧菜单打开“续航压缩”管理；若没有入口，请授权 ui.view 并重新加载插件。", "warn");
      return;
    }
    await pi.ui.revealView(id ? { viewId: "contextGuard", sessionId: id } : { viewId: "contextGuard" });
  } catch {
    await pi.ui.showToast("无法打开右侧续航管理，请确认 ui.view 已授权并重新加载插件。", "warn");
  }
}
async function onLoad() {
  loaded = true;
  if (typeof pi.agent?.registerTool === "function") {
    for (const descriptor of manifest.contributes?.agentTools || []) {
      const execute = agentToolHandlers[descriptor.name];
      if (!execute) continue;
      try { await pi.agent.registerTool({ ...descriptor, execute }); registeredAgentTools.add(descriptor.name); }
      catch { /* 未获授工具权限时，面板和压缩功能仍保持可用。 */ }
    }
  }
  await pi.commands.register({ id: "context-guard.open", title: "续航压缩：右侧管理", keywords: ["压缩", "续航", "右侧", "管理", "compact", "100"], run: openManagement });
  await pi.commands.register({ id: "context-guard.compact", title: "续航压缩：立即系统压缩", keywords: ["压缩", "compact", "100"], run: async () => {
    const result = await compactActive();
    await pi.ui.showToast(result.ok ? "系统压缩完成，现在可以继续。" : result.message, result.ok ? "info" : "warn");
  } });
  pi.events?.on?.("session:turnEnded", turnEnded);
  pollTimer = setInterval(() => { void pollActive(); }, 4000);
  pollTimer.unref?.();
  void pollActive();
}
async function onUnload() {
  loaded = false;
  pi.events?.off?.("session:turnEnded", turnEnded);
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  engine?.dispose(); engine = null;
  handoffRunner?.dispose(); handoffRunner = null;
  bindings?.dispose(); bindings = null;
  await Promise.all([...registeredAgentTools].map(async name => {
    try { await pi.agent?.unregisterTool?.(name); } catch { /* 工具可能已由宿主卸载。 */ }
  }));
  registeredAgentTools.clear();
  if (historyStoreInstance) { historyStoreInstance.close(); historyStoreInstance = null; historyStorePath = null; }
  await pi.commands.unregister("context-guard.open");
  await pi.commands.unregister("context-guard.compact");
}
module.exports = { onLoad, onUnload, onPanelInvoke, statusName, controlName, turnEnded, pollActive,
  __test: { historySearchTool, historyExpandTool, scopeForTool, getHistoryStore, agentToolHandlers, snippetFor } };
