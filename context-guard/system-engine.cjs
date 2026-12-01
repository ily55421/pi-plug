"use strict";
const { normalize, systemTriggerMatches, signature, RUNTIME_VERSION } = require("./config.cjs");
const { matchingIssue } = require("./provider-binding.cjs");
function validId(id) { return typeof id === "string" && id.length > 0 && id.length <= 512; }
function numeric(value) { return Number.isSafeInteger(value) && value >= 0; }
function errorInfo(error) {
  const raw = String(error?.errorCode || error?.code || "");
  const text = String(error?.message || "");
  if (raw === "AGENT_BUSY" || /already has an active turn/i.test(text)) return { code: "AGENT_BUSY", message: "会话正在运行，已延后压缩；没有中断任务。" };
  if (/RATE_LIMIT|NETWORK|ECONN|EAI_AGAIN|HTTP_50[234]/i.test(raw) || /rate.?limit|network|fetch failed|HTTP 50[234]/i.test(text)) return { code: "TRANSIENT_FAILURE", retryable: true, message: "系统压缩暂时失败，冷却后有限重试；原计数保留。" };
  if (/PERMISSION|CONFIRMATION/.test(raw)) return { code: "PERMISSION_DENIED", message: "请在插件页授予 desktop.control 权限并重新加载插件。" };
  if (raw === "RESULT_UNKNOWN" || /TIMEOUT/.test(raw) || /timed? out|timeout/i.test(text)) return { code: "RESULT_UNKNOWN", message: "系统压缩结果暂未确认，请先刷新状态；不会自动重复执行。" };
  return { code: "COMPACTION_FAILED", message: "系统压缩未完成，已暂停自动重试；可在空闲时手动重试或使用 /compact。" };
}
function countOf(telemetry, control) {
  if (telemetry?.schemaVersion !== 2 || !numeric(telemetry.requestSerial)) return null;
  const base = Math.max(numeric(telemetry.checkpointSerial) ? telemetry.checkpointSerial : 0, numeric(control.baseSerial) ? control.baseSerial : 0);
  return telemetry.requestSerial >= base ? telemetry.requestSerial - base : null;
}
function contextPercent(telemetry) {
  const percent = telemetry?.contextUsage?.percent;
  return Number.isFinite(percent) ? Math.max(0, Math.min(100, Number(percent))) : null;
}
function contextDue(telemetry, settings, control = {}) {
  const percent = contextPercent(telemetry);
  if (percent === null || percent < settings.contextThreshold) return false;
  const lastCompactAt = Math.max(control.lastCompactAt || 0, telemetry.lastCompactAt || 0);
  const updatedAt = telemetry.contextObservedAt ?? telemetry.updatedAt ?? 0;
  return !lastCompactAt || updatedAt > lastCompactAt;
}
function limitDue(telemetry, settings, control = {}) {
  return telemetry?.limitExceeded === true && settings.rescueOnLimit && (telemetry.limitAt || 0) > Math.max(control.lastCompactAt || 0, telemetry.lastCompactAt || 0);
}
function createSystemEngine({ getSettings, readTelemetry, readControl, writeControl, getCapabilities, invoke, handoff = null, now = Date.now, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const flights = new Map();
  const cache = new Map();
  const handled = new Set();
  let disposed = false;
  async function controlOf(id) {
    if (!cache.has(id)) cache.set(id, await readControl(id) || {});
    return cache.get(id);
  }
  async function store(id, control) { cache.set(id, control); await writeControl(id, control); }
  async function snapshot(sessionId) {
    const settings = normalize(await getSettings());
    const capabilities = await getCapabilities();
    if (!validId(sessionId)) return { phase: "waiting", capability: capabilities.available ? "system" : "permissionRequired", systemAvailable: false, compressionMode: settings.compressionMode, count: null, threshold: settings.threshold, contextThreshold: settings.contextThreshold, contextUsage: null, message: "打开一个普通桌面会话后可使用系统压缩。" };
    const [telemetry, control] = await Promise.all([readTelemetry(sessionId), controlOf(sessionId)]);
    const isNative = sessionId.startsWith("native-pi:");
    const systemAvailable = capabilities.available && !isNative;
    const t = telemetry?.schemaVersion === 2 && telemetry.sessionId === sessionId ? telemetry : {};
    const count = countOf(t, control);
    const contextIsDue = contextDue(t, settings, control);
    const lastCompactAt = Math.max(t.lastCompactAt || 0, control.lastCompactAt || 0) || null;
    const extensionCurrent = t.runtimeVersion === RUNTIME_VERSION && t.compressionMode === settings.compressionMode;
    const base = { sessionId, systemAvailable, capability: systemAvailable ? "system" : isNative && t.capability === "native" ? "native" : "permissionRequired", compressionMode: settings.compressionMode,
      runtimeVersion: t.runtimeVersion || null, expectedVersion: RUNTIME_VERSION, extensionCurrent, telemetryAt: t.updatedAt || null,
      count, countExact: t.countExact === true && numeric(t.requestSerial) && count !== null, threshold: settings.threshold, contextThreshold: settings.contextThreshold,
      contextUsage: t.contextUsage || null, contextDue: contextIsDue, model: t.model || null, lastCompactAt, updatedAt: now(),
      handoff: control.handoff || null, newSessionFallback: settings.newSessionFallback !== false };
    if (settings.compressionMode === "dedicated") return { ...base, capability: t.capability === "native" ? "native" : "unsupported", phase: t.capability === "native" ? t.phase || "waiting" : "unsupported", message: t.capability === "native" ? t.message : "当前桌面会话不支持独立摘要模型；请选择系统原生压缩，或直接点击立即系统压缩。" };
    if (!systemAvailable) {
      if (extensionCurrent && t.boundaryAvailable) return { ...base, capability: isNative ? "native" : "boundary", phase: t.phase || "ready", message: t.message || "模型请求边界压缩可用，手动桌面压缩接口不可用。" };
      if (settings.enabled && !extensionCurrent && !isNative) return { ...base, phase: "reloadRequired", message: "当前 Agent 尚未加载本版扩展；安装新版后请完整退出并重启 PI-Desktop。" };
      return { ...base, phase: "unsupported", message: isNative ? "当前是 Native Pi 会话，请使用该会话自身的 /compact。" : capabilities.message };
    }
    if (flights.has(sessionId)) return { ...base, phase: "compacting", message: "系统原生压缩执行中，主模型保持不变。" };
    try {
      const live = (await invoke("agent/getStatus", [sessionId]))?.status;
      if (!live || typeof live.isRunning !== "boolean") return { ...base, phase: "waiting", systemAvailable: false, message: "尚不能确认会话运行状态，请刷新后再压缩。" };
      base.running = live.isRunning;
      if (live.isRunning) {
        if (live.activity?.phase === "compacting") return { ...base, phase: "compacting", message: "系统正在压缩上下文。" };
        if (settings.enabled && !extensionCurrent) return { ...base, phase: "reloadRequired", message: "当前会话仍在运行旧版或尚未加载压缩扩展。安装新版后请完整退出并重启 PI-Desktop，再继续原会话；只关闭插件面板不会刷新 Agent。" };
        if (!settings.enabled) return { ...base, phase: "disabled", message: "自动规则已关闭，不会自动压缩。" };
        const issue = matchingIssue(t.model, settings, contextIsDue);
        if (issue) return { ...base, ...issue };
        return { ...base, phase: t.queued ? "queued" : "busy", message: t.queued ? "已请求在下一模型请求前压缩，等待宿主检查点确认。" : "正在监测当前任务，达到阈值后在模型请求边界提前压缩。" };
      }
    } catch { return { ...base, phase: "error", systemAvailable: false, message: "系统状态查询失败，请刷新后再试；仍可使用 /compact。" }; }
    if (control.phase === "success" && control.settingsSignature === signature(settings) && now() - control.updatedAt < 30000) return { ...base, phase: "success", message: control.message };
    if (!settings.enabled) return { ...base, phase: "disabled", message: "自动规则已关闭；仍可点击立即系统压缩。" };
    if (control.handoff?.delivered === true && t.limitExceeded === true) return { ...base, phase: "handedOff", message: "已达会话轮次上限，已新建继续会话并发送交接指令；原会话保留，可随时查看。" };
    if (!extensionCurrent) return { ...base, phase: "reloadRequired", message: "当前会话没有运行本版压缩扩展。请安装新版后完整退出并重启 PI-Desktop，再继续原会话；手动系统压缩仍可使用。" };
    const issue = matchingIssue(t.model, settings, contextIsDue);
    if (issue) return { ...base, ...issue };
    if (control.blocked && control.settingsSignature === signature(settings) && (!t.lastCompactAt || t.lastCompactAt <= control.updatedAt)) return { ...base, phase: "cooldown", message: control.message };
    if (t.queued && (contextIsDue || count >= settings.threshold || t.limitExceeded)) return { ...base, phase: "queued", message: "已请求系统压缩；等待宿主完成或在本轮任务结束后补执行。" };
    if (contextIsDue) return { ...base, phase: "ready", message: `上下文占用率已达到 ${settings.contextThreshold}%，空闲后将调用系统压缩。` };
    return { ...base, phase: "ready", message: count === null ? "系统压缩可用；旧会话可先立即压缩一次建立计数基线。" : `已记录 ${count} 次模型轮次。计数可能不完整，不包含 HTTP 内部重试。` };
  }
  async function perform(sessionId, options) {
    let telemetry = await readTelemetry(sessionId) || {};
    const settings = normalize(await getSettings());
    const sig = signature(settings);
    const automatic = options.manual !== true;
    const previous = await controlOf(sessionId);
    if (automatic && (!systemTriggerMatches(telemetry.model, settings, contextDue(telemetry, settings, previous)) || options.expectedSignature && options.expectedSignature !== sig)) return { ok: false, code: "CANCELLED", message: "规则已经关闭或变更，未发起系统压缩。" };
    const capabilities = await getCapabilities();
    if (!capabilities.available || sessionId.startsWith("native-pi:")) return { ok: false, code: "UNSUPPORTED", message: capabilities.message || "此会话不能使用桌面系统压缩。" };
    if (automatic && previous.blocked && previous.settingsSignature === sig && (!telemetry.lastCompactAt || telemetry.lastCompactAt <= previous.updatedAt)
      && (!previous.retryAt || now() < previous.retryAt)) return { ok: false, code: "COOLDOWN", message: "压缩失败冷却中，请稍后重试或手动压缩。" };
    try {
      const state = (await invoke("agent/getStatus", [sessionId]))?.status;
      if (!state || typeof state.isRunning !== "boolean") return { ok: false, code: "STATUS_UNKNOWN", message: "无法确认会话空闲状态，未发起压缩。" };
      if (state.isRunning) return { ok: false, code: "AGENT_BUSY", message: "会话正在运行，等待结束后再压缩。" };
      await store(sessionId, { ...previous, phase: "compacting", blocked: false, settingsSignature: sig, updatedAt: now() });
      const current = normalize(await getSettings());
      telemetry = await readTelemetry(sessionId) || {};
      if (disposed || automatic && (!systemTriggerMatches(telemetry.model, current, contextDue(telemetry, current, previous)) || signature(current) !== sig)) return { ok: false, code: "CANCELLED", message: "规则已经关闭或变更，未发起压缩。" };
      if (automatic) {
        const count = countOf(telemetry, previous);
        const context = contextDue(telemetry, current, previous);
        const limit = limitDue(telemetry, current, previous);
        if (!(count !== null && count >= current.threshold) && !context && !limit) return { ok: false, code: "NOT_DUE", message: "本轮已压缩或尚未达到阈值，跳过重复请求。" };
      }
      // 官方命令会再次检查忙碌状态；不调用 abort，不修改模型，也不发送新消息。
      const result = await invoke("agent/compact", [{ sessionId }]);
      if (result?.accepted !== true) throw Object.assign(new Error("unconfirmed"), { code: "RESULT_UNKNOWN" });
      const completedAt = now();
      const next = { ...previous, phase: "success", blocked: false, retryAt: null, failureCount: 0, settingsSignature: signature(await getSettings()),
        baseSerial: numeric(telemetry.requestSerial) ? telemetry.requestSerial : 0, lastCompactAt: completedAt, updatedAt: completedAt,
        message: "系统压缩已完成，主模型保持不变；现在可以点击继续或发送下一条请求。" };
      try { await store(sessionId, next); } catch { next.message += " 本地状态保存失败，请刷新确认。"; }
      return { ok: true, runtime: { ...(await snapshot(sessionId)), phase: "success", message: next.message, lastCompactAt: completedAt } };
    } catch (error) {
      const info = errorInfo(error);
      const failureCount = (previous.settingsSignature === sig ? previous.failureCount || 0 : 0) + 1;
      const next = { ...previous, phase: info.code === "AGENT_BUSY" ? "queued" : "cooldown", blocked: info.code !== "AGENT_BUSY", failureCount,
        retryAt: info.retryable && failureCount < 3 ? now() + 15000 * failureCount : null, settingsSignature: sig, message: info.message, updatedAt: now() };
      try { await store(sessionId, next); } catch { /* 原始结果已保留在当前进程缓存，不盲目重试。 */ }
      return { ok: false, ...info };
    }
  }
  async function compact(sessionId, options = {}) {
    if (!validId(sessionId)) return { ok: false, code: "NO_SESSION", message: "请先打开目标会话。" };
    if (disposed) return { ok: false, code: "UNLOADED", message: "插件已卸载。" };
    if (flights.has(sessionId)) return { ok: false, code: "AGENT_BUSY", message: "该会话已在压缩，请勿重复点击。" };
    // 在第一个 await 之前加锁，阻止手动和自动请求重复执行。
    const operation = Promise.resolve().then(() => perform(sessionId, options));
    flights.set(sessionId, operation);
    try { return await operation; } finally { if (flights.get(sessionId) === operation) flights.delete(sessionId); }
  }
  const NO_FALLBACK = new Set(["AGENT_BUSY", "RESULT_UNKNOWN"]);
  // 只有明确的上限错误且压缩没有恢复时才新建继续会话；未知结果不重复执行。
  async function withHandoff(sessionId, settings, result, reason) {
    if (!handoff || settings.newSessionFallback === false) return result;
    if (result?.ok === true || NO_FALLBACK.has(String(result?.code || ""))) return result;
    const outcome = await handoff.run(sessionId, { reason });
    // 交接执行器已经把结果写进 control 文件；丢弃本地缓存，下一次快照读回真实状态。
    cache.delete(sessionId);
    if (!outcome?.ok) return { ...(result || {}), handoff: outcome };
    return { ...(result || {}), ok: false, code: "HANDOFF_STARTED", handoff: outcome, message: outcome.message };
  }
  async function onTurnEnded(raw) {
    const event = raw?.payload || raw;
    if (disposed || !validId(event?.sessionId) || typeof event.turnId !== "string" || event.reason === "aborted") return;
    const token = JSON.stringify([event.sessionId, event.turnId]);
    if (handled.has(token)) return;
    handled.add(token); if (handled.size > 512) handled.delete(handled.values().next().value);
    // 宿主完成通知和扩展的私有文件落盘是独立通道，给最后一条遥测有限的刷新机会。
    await delay(120);
    const settings = normalize(await getSettings());
    if (!settings.enabled || settings.compressionMode !== "system") return;
    let telemetry = await readTelemetry(event.sessionId) || {};
    if (event.reason === "error" && settings.rescueOnLimit && !telemetry.limitExceeded) {
      await delay(120); telemetry = await readTelemetry(event.sessionId) || {};
    }
    const control = await controlOf(event.sessionId);
    const count = countOf(telemetry, control);
    const context = contextDue(telemetry, settings, control);
    const limit = limitDue(telemetry, settings, control);
    if (event.reason === "error" && !limit && !context) return;
    if (!limit && !context && !(count !== null && count >= settings.threshold)) return;
    let result;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (disposed) return;
      result = await compact(event.sessionId, { expectedSignature: signature(settings) });
      if (result?.code !== "AGENT_BUSY") break;
      if (attempt < 2) await delay(200);
    }
    if (limit && result?.ok !== true) return withHandoff(event.sessionId, settings, result, "limit");
    return result;
  }
  async function probe(sessionId) {
    if (disposed || !validId(sessionId)) return;
    const settings = normalize(await getSettings());
    if (!settings.enabled || settings.compressionMode !== "system") return;
    const telemetry = await readTelemetry(sessionId) || {};
    const control = await controlOf(sessionId);
    const count = countOf(telemetry, control);
    const limit = limitDue(telemetry, settings, control);
    if (!contextDue(telemetry, settings, control) && !limit && !(count !== null && count >= settings.threshold)) return;
    const result = await compact(sessionId, { expectedSignature: signature(settings) });
    if (limit && result?.ok !== true) return withHandoff(sessionId, settings, result, "limit");
    return result;
  }
  return { snapshot, compact, probe, onTurnEnded, invalidate(sessionId) { cache.delete(sessionId); }, dispose() { disposed = true; } };
}
module.exports = { createSystemEngine, countOf, contextDue, errorInfo };
