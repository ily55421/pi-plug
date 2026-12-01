"use strict";
const { readFile, writeFile, mkdir, rename, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { normalize, validate } = require("./config.cjs");
const historyIndex = require("./history-index.cjs");
const { createSystemEngine } = require("./system-engine.cjs");
const { bindModel, createBindingResolver } = require("./provider-binding.cjs");
const { createHandoffRunner } = require("./fallback.cjs");
let writes = Promise.resolve();
let engine = null;
let pollTimer = null;
let loaded = false;
let pollFlight = null;
let bindings = null;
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
async function readHistoryArchive() {
  try {
    const raw = await readFile(join(await pi.plugin.getDataPath(), "history-index.json"), "utf8");
    if (Buffer.byteLength(raw, "utf8") > 8 * 1024 * 1024) throw Object.assign(new Error("历史索引超过大小上限。"), { code: "HISTORY_TOO_LARGE" });
    return historyIndex.normalizeArchive(JSON.parse(raw));
  } catch (error) {
    if (error.code === "ENOENT") return historyIndex.emptyArchive();
    throw Object.assign(new Error("历史索引读取失败，请刷新或重新加载插件。"), { code: error.code || "HISTORY_CORRUPT" });
  }
}
async function currentScope() {
  try {
    const workspace = await pi.workspace?.get?.();
    return typeof workspace?.path === "string" && workspace.path.trim() ? workspace.path.trim() : null;
  } catch { return null; }
}
async function historySearch(payload = {}) {
  const query = typeof payload.query === "string" ? payload.query.trim().slice(0, 512) : "";
  const archive = await readHistoryArchive();
  const scope = typeof payload.scope === "string" && payload.scope.trim() ? payload.scope.trim() : await currentScope();
  const options = { limit: Number.isInteger(payload.limit) ? payload.limit : 8, ...(scope ? { scope } : {}) };
  const hits = query ? historyIndex.searchArchive(archive, query, options) : [];
  return { ok: true, query, scope: scope || null, hits, recent: historyIndex.recentDirectories(archive, { ...(scope ? { scope } : {}), limit: 8 }),
    stats: historyIndex.stats(archive), recall: historyIndex.renderRecall(hits) };
}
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
function system() {
  if (!engine) engine = createSystemEngine({
    getSettings: () => pi.plugin.getSettings(),
    readTelemetry: async id => {
      const value = await readJson(statusName(id));
      if (value.sessionId !== id) return {};
      const resolver = identities(); await resolver.refresh();
      return { ...value, model: bindModel(value.model, id, resolver.get(id), Date.now(), value.identityAfter || 0) };
    },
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
    if (channel === "guard.historyStats") return { ok: true, stats: historyIndex.stats(await readHistoryArchive()) };
    if (channel === "guard.handoff") {
      if (!payload || typeof payload.sessionId !== "string") throw new Error("请刷新并确认目标会话。");
      if (await activeId() !== payload.sessionId) return { ok: false, code: "SESSION_CHANGED", message: "会话已切换，请刷新后再操作；没有新建会话。" };
      const outcome = await handoff().run(payload.sessionId, { force: true, reason: "limit" });
      system().invalidate?.(payload.sessionId);
      return { ...outcome, runtime: await runtimeStatus() };
    }
    if (channel === "guard.compact") {
      if (!payload || typeof payload.sessionId !== "string") throw new Error("请刷新并确认目标会话。");
      return compactActive(payload.sessionId);
    }
    if (channel === "guard.save") {
      const settings = validate(payload);
      const operation = writes.then(async () => {
        const selected = [];
        if (settings.sourceProvider && settings.sourceModelId) selected.push([settings.sourceProvider, settings.sourceModelId]);
        if (settings.compressionMode === "dedicated") selected.push([settings.compressionProvider, settings.compressionModelId]);
        if (settings.enabled && selected.length) {
          const catalog = await models();
          for (const [provider, model] of selected) if (!catalog.some(row => row.providerId === provider && row.modelId === model)) throw new Error(`模型不可用：${provider} / ${model}。请先在宿主中配置该模型。`);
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
function turnEnded(event) { if (loaded) void system().onTurnEnded(event).catch(() => {}); }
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
  handoffRunner = null;
  bindings?.dispose(); bindings = null;
  await pi.commands.unregister("context-guard.open");
  await pi.commands.unregister("context-guard.compact");
}
module.exports = { onLoad, onUnload, onPanelInvoke, statusName, controlName, turnEnded, pollActive };
