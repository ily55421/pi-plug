"use strict";
const { normalize, systemTriggerMatches, signature, RUNTIME_VERSION, handoffMode } = require("./config.cjs");
const { matchingIssue } = require("./provider-binding.cjs");
// 交接后的占用率滞回：避免原会话此后每一轮都被判定“到阈值”而重复新建会话。
const HANDOFF_CONTEXT_STEP = 5;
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
  const base = Math.max(numeric(telemetry.checkpointSerial) ? telemetry.checkpointSerial : 0, numeric(control?.baseSerial) ? control.baseSerial : 0);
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
// 交接模式没有压缩检查点可重置上下文：交接后要求占用率在新采样中继续涨过滞回线才算再次到期。
function handoffContextDue(telemetry, settings, control = {}) {
  const percent = contextPercent(telemetry);
  if (percent === null) return false;
  const observedAt = telemetry.contextObservedAt ?? telemetry.updatedAt ?? 0;
  if (control.handoffAt) {
    if (observedAt <= control.handoffAt) return false;
    const base = Number.isFinite(control.handoffPercent) ? control.handoffPercent : settings.contextThreshold;
    return percent >= Math.max(settings.contextThreshold, base + HANDOFF_CONTEXT_STEP);
  }
  return percent >= settings.contextThreshold;
}
function limitDue(telemetry, settings, control = {}) {
  const baseline = Math.max(control.lastCompactAt || 0, telemetry.lastCompactAt || 0, control.handoffAt || 0);
  return telemetry?.limitExceeded === true && settings.rescueOnLimit && (telemetry.limitAt || 0) > baseline;
}
function providerCallsDue(telemetry, control = {}) {
  if (telemetry?.providerCallsExhausted !== true) return false;
  const baseline = Math.max(control.lastCompactAt || 0, telemetry.lastCompactAt || 0, control.handoffAt || 0);
  return (telemetry.limitAt || 0) > baseline;
}
function handoffDue(telemetry, settings, control = {}) {
  const count = countOf(telemetry, control);
  return limitDue(telemetry, settings, control) || providerCallsDue(telemetry, control)
    || handoffContextDue(telemetry, settings, control)
    || (count !== null && count >= settings.threshold);
}
// 滚动窗口策略生效时上下文由策略投影处理：不再按占用率交接，只保留轮次阈值与上限救援。
function strategyHandoffDue(telemetry, settings, control = {}) {
  const count = countOf(telemetry, control);
  return limitDue(telemetry, settings, control) || providerCallsDue(telemetry, control)
    || (count !== null && count >= settings.threshold);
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
  // 只有系统模式才谈得上交接触发；dedicated 模式保持原有独立摘要路径。
  function modeOf(telemetry, settings) {
    return settings.compressionMode === "system" ? handoffMode(telemetry?.model, settings) : "none";
  }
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
    const mode = modeOf(t, settings);
    const strategyActive = t.contextStrategy === true && settings.compressionMode === "system";
    const handoffContextIsDue = handoffContextDue(t, settings, control);
    const lastCompactAt = Math.max(t.lastCompactAt || 0, control.lastCompactAt || 0) || null;
    const extensionCurrent = t.runtimeVersion === RUNTIME_VERSION && t.compressionMode === settings.compressionMode;
    const base = { sessionId, systemAvailable, capability: systemAvailable ? "system" : isNative && t.capability === "native" ? "native" : "permissionRequired", compressionMode: settings.compressionMode,
      handoffMode: mode !== "none", handoffAvailable: mode === "handoff" && settings.newSessionFallback !== false, strategyActive,
      runtimeVersion: t.runtimeVersion || null, expectedVersion: RUNTIME_VERSION, extensionCurrent, telemetryAt: t.updatedAt || null,
      count, countExact: t.countExact === true && numeric(t.requestSerial) && count !== null, threshold: settings.threshold, contextThreshold: settings.contextThreshold,
      contextUsage: t.contextUsage || null, contextDue: mode === "none" ? contextIsDue : strategyActive ? false : handoffContextIsDue, model: t.model || null, lastCompactAt, updatedAt: now(),
      handoff: control.handoff || null, newSessionFallback: settings.newSessionFallback !== false };
    if (settings.compressionMode === "dedicated") return { ...base, capability: t.capability === "native" ? "native" : "unsupported", phase: t.capability === "native" ? t.phase || "waiting" : "unsupported", message: t.capability === "native" ? t.message : "当前桌面会话不支持独立摘要模型；请选择系统原生压缩，或直接点击立即系统压缩。" };
    if (!systemAvailable) {
      if (extensionCurrent && t.boundaryAvailable) return { ...base, capability: isNative ? "native" : "boundary", phase: t.phase || "ready", message: t.message || "模型请求边界压缩可用，手动桌面压缩接口不可用。" };
      if (settings.enabled && !extensionCurrent && !isNative) return { ...base, phase: "reloadRequired", message: "当前 Agent 尚未加载本版扩展；安装新版后请完整退出并重启 PI-Desktop。" };
      return { ...base, phase: "unsupported", message: isNative ? "当前是 Native Pi 会话，请使用该会话自身的 /compact。" : capabilities.message };
    }
    if (strategyActive) {
      // 宿主已选中本插件的滚动窗口策略：经典摘要检查点停机（usesCheckpoints=false），这里只做状态展示与轮次交接。
      if (mode === "none") {
        if (!settings.enabled) return { ...base, phase: "disabled", message: "自动规则已关闭；宿主所选插件上下文策略仍生效：普通模型只在超出窗口时应急裁剪，不会调用摘要压缩。" };
        return { ...base, phase: "strategy", message: "插件上下文策略生效：滚动窗口只作用于交接模式模型；当前普通模型不主动裁剪，仅在上下文超出窗口时应急裁剪（宿主摘要压缩在该策略下停用）。" };
      }
      if (handoff?.isRunning?.(sessionId) || flights.has(sessionId)) return { ...base, phase: "handoffPreparing", message: "正在原会话准备并校验 HANDOFF.md；完成前不会启动新会话。" };
      try {
        const live = (await invoke("agent/getStatus", [sessionId]))?.status;
        if (live && typeof live.isRunning === "boolean") base.running = live.isRunning;
      } catch { /* 运行状态未知时仍按空闲展示，实际交接前会再次核对状态。 */ }
      if (control.blocked && control.settingsSignature === signature(settings) && (control.handoffBlockedAt || 0) > (control.handoffAt || 0)) {
        return { ...base, phase: "cooldown", message: control.message || "上次交接未成功，已暂停自动重试；可在原会话检查后手动重试。" };
      }
      if (!settings.enabled) return { ...base, phase: "disabled", message: "自动规则已关闭；该模型不做摘要压缩，需要交接时请点“新建继续会话”。" };
      if (!extensionCurrent) return { ...base, phase: "reloadRequired", message: "当前会话没有运行本版压缩扩展。请安装新版后完整退出并重启 PI-Desktop，再继续原会话；手动新建继续会话仍可使用。" };
      const due = strategyHandoffDue(t, settings, control);
      if (control.handoff?.delivered === true && !due) return { ...base, phase: "handedOff", message: control.handoff.file ? `已验证 HANDOFF.md，并启动继续会话 ${control.handoff.sessionId}；原会话保留。` : `已新建继续会话 ${control.handoff.sessionId} 并发送交接指令；原会话保留。` };
      if (due) {
        if (settings.newSessionFallback === false) return { ...base, phase: "handoffBlocked", message: "已达轮次阈值，但“启用自动交接与上限兜底”已关闭；请手动新建会话继续。" };
        return { ...base, phase: "handoffDue", message: `交接滚动策略生效：已达轮次阈值（${count === null ? "?" : count}/${settings.threshold} 轮），空闲后先生成 HANDOFF.md，验证后才开启继续会话。` };
      }
      return { ...base, phase: "handoffReady", message: `交接滚动策略生效：不调用摘要压缩；达到 ${settings.threshold} 轮后先生成 HANDOFF.md，再开启继续会话。` };
    }
    if (mode === "pending" && settings.enabled) return { ...base, phase: "waitingIdentity", message: "正在核对当前会话的供应商身份；确认前不会压缩，也不会提前交接。" };
    if (handoff?.isRunning?.(sessionId) || flights.has(sessionId) && mode === "handoff") return { ...base, phase: "handoffPreparing", message: "正在原会话准备并校验 HANDOFF.md；完成前不会启动新会话。" };
    if (flights.has(sessionId)) return { ...base, phase: "compacting", message: "系统原生压缩执行中，主模型保持不变。" };
    try {
      const live = (await invoke("agent/getStatus", [sessionId]))?.status;
      if (!live || typeof live.isRunning !== "boolean") return { ...base, phase: "waiting", systemAvailable: false, message: "尚不能确认会话运行状态，请刷新后再压缩。" };
      base.running = live.isRunning;
      if (live.isRunning) {
        if (live.activity?.phase === "compacting") return { ...base, phase: "compacting", message: "系统正在压缩上下文。" };
        if (settings.enabled && !extensionCurrent) return { ...base, phase: "reloadRequired", message: "当前会话仍在运行旧版或尚未加载压缩扩展。安装新版后请完整退出并重启 PI-Desktop，再继续原会话；只关闭插件面板不会刷新 Agent。" };
        if (!settings.enabled) return { ...base, phase: "disabled", message: "自动规则已关闭，不会自动压缩。" };
        if (mode === "handoff") return { ...base, phase: "handoffReady", message: "正在监测当前任务；达阈值后将在空闲的原会话里先生成 HANDOFF.md，再启动续接会话。" };
        const issue = matchingIssue(t.model, settings, contextIsDue);
        if (issue) return { ...base, ...issue };
        return { ...base, phase: t.queued ? "queued" : "busy", message: t.queued ? "已请求在下一模型请求前压缩，等待宿主检查点确认。" : "正在监测当前任务，达到阈值后在模型请求边界提前压缩。" };
      }
    } catch { return { ...base, phase: "error", systemAvailable: false, message: "系统状态查询失败，请刷新后再试；仍可使用 /compact。" }; }
    if (mode === "handoff") {
      if (control.blocked && control.settingsSignature === signature(settings) && (control.handoffBlockedAt || 0) > (control.handoffAt || 0)) {
        return { ...base, phase: "cooldown", message: control.message || "上次交接未成功，已暂停自动重试；可在原会话检查后手动重试。" };
      }
      if (!settings.enabled) return { ...base, phase: "disabled", message: "自动规则已关闭；该模型不做摘要压缩，需要交接时请点“新建继续会话”。" };
      if (!extensionCurrent) return { ...base, phase: "reloadRequired", message: "当前会话没有运行本版压缩扩展。请安装新版后完整退出并重启 PI-Desktop，再继续原会话；手动新建继续会话仍可使用。" };
      const due = handoffDue(t, settings, control);
      if (control.handoff?.delivered === true && !due) return { ...base, phase: "handedOff", message: control.handoff.file ? `已验证 HANDOFF.md，并启动继续会话 ${control.handoff.sessionId}；原会话保留。` : `已新建继续会话 ${control.handoff.sessionId} 并发送交接指令；原会话保留。` };
      if (due) {
        if (settings.newSessionFallback === false) return { ...base, phase: "handoffBlocked", message: "当前模型不支持摘要压缩，但“新建继续会话”兜底已关闭；请手动新建会话继续，不要在此会话继续堆积上下文。" };
        const percent = contextPercent(t);
        const usage = percent === null ? "" : `、上下文 ${Math.round(percent)}%`;
        return { ...base, phase: "handoffDue", message: `已达交接阈值（${count === null ? "?" : count}/${settings.threshold} 轮${usage}），空闲后先生成 HANDOFF.md，验证后才开启继续会话。` };
      }
      return { ...base, phase: "handoffReady", message: `当前模型不做摘要压缩；达到 ${settings.threshold} 轮或 ${settings.contextThreshold}% 后先生成 HANDOFF.md，再开启继续会话。` };
    }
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
  // 交接成功后的统一记账：重建轮次基线、记录占用率滞回起点，下一次快照读回真实状态。
  async function recordHandoff(sessionId, telemetry, outcome, settingsSignature) {
    cache.delete(sessionId);
    const latest = await readControl(sessionId) || {};
    const current = telemetry || {};
    const completedAt = now();
    // 交接执行器通常已写好 handoff 记录；若结果里只有会话 ID，也补一条最小记录让面板能显示去向。
    const record = latest.handoff?.sessionId === outcome?.sessionId && outcome?.sessionId
      ? latest.handoff
      : { ...(latest.handoff || {}), sessionId: outcome?.sessionId || latest.handoff?.sessionId || null, at: completedAt,
          opened: outcome?.opened === true, delivered: Boolean(outcome?.sessionId), reason: latest.handoff?.reason || "handoff" };
    const next = { ...latest, handoff: record, phase: "success", blocked: false, retryAt: null, failureCount: 0, handoffFailureCount: 0, handoffBlockedAt: 0, settingsSignature,
      baseSerial: numeric(current.requestSerial) ? current.requestSerial : (latest.baseSerial || 0),
      handoffAt: completedAt, handoffPercent: contextPercent(current), updatedAt: completedAt,
      message: outcome?.message || "已新建继续会话并发送交接指令；原会话保留，可随时查看。" };
    try { await store(sessionId, next); } catch { /* 状态保存失败不影响已建立的继续会话；下一次刷新会读回宿主真实状态。 */ }
    return next;
  }
  // 交接模式：该模型提供方拒绝无工具请求，宿主摘要压缩必然 400，所以从不调用 agent/compact，只在阈值处交接。
  async function performHandoff(sessionId, options, { telemetry, settings, sig, automatic, previous, strategyActive = false }) {
    const capabilities = await getCapabilities();
    if (!capabilities.available || sessionId.startsWith("native-pi:")) return { ok: false, code: "UNSUPPORTED", message: capabilities.message || "此会话不能使用桌面系统压缩与交接。" };
    if (!automatic) return { ok: false, code: "HANDOFF_ONLY", message: "该模型提供方拒绝无工具摘要请求，摘要压缩必然失败；请使用“新建继续会话”交接。" };
    if (modeOf(telemetry, settings) !== "handoff") return { ok: false, code: "MODEL_UNCONFIRMED", message: "尚未核对原会话的供应商，未发起交接。" };
    if (options.expectedSignature && options.expectedSignature !== sig) return { ok: false, code: "CANCELLED", message: "规则已经关闭或变更，未发起交接。" };
    if (!handoff || settings.newSessionFallback === false) {
      const dueNow = strategyActive ? strategyHandoffDue(telemetry, settings, previous) : handoffDue(telemetry, settings, previous);
      return dueNow
        ? { ok: false, code: "HANDOFF_DISABLED", message: "当前模型不支持摘要压缩，但“新建继续会话”兜底已关闭；请在面板开启或手动新建会话。" }
        : { ok: false, code: "NOT_DUE", message: "尚未达到交接阈值，跳过。" };
    }
    if (previous.blocked && previous.settingsSignature === sig && (previous.handoffBlockedAt || 0) > (previous.handoffAt || 0)
      && (!previous.retryAt || now() < previous.retryAt)
      // 提供方“会话 API 调用上限”已耗尽时准备回合永远无法成功，冷却不再阻挡降级交接。
      && telemetry.providerCallsExhausted !== true) {
      return { ok: false, code: "COOLDOWN", message: "上次交接未成功，冷却中；请稍后重试或手动新建会话。" };
    }
    try {
      const state = (await invoke("agent/getStatus", [sessionId]))?.status;
      if (!state || typeof state.isRunning !== "boolean") return { ok: false, code: "STATUS_UNKNOWN", message: "无法确认会话空闲状态，未发起交接。" };
      if (state.isRunning) return { ok: false, code: "AGENT_BUSY", message: "会话正在运行，等待结束后再交接。" };
      const current = normalize(await getSettings());
      const fresh = await readTelemetry(sessionId) || {};
      if (disposed || signature(current) !== sig) return { ok: false, code: "CANCELLED", message: "规则已经关闭或变更，未发起交接。" };
      if (modeOf(fresh, current) !== "handoff") return { ok: false, code: "CANCELLED", message: "当前会话模型已不匹配交接列表，未发起交接。" };
      const freshDue = fresh.contextStrategy === true ? strategyHandoffDue(fresh, current, previous) : handoffDue(fresh, current, previous);
      if (!freshDue) return { ok: false, code: "NOT_DUE", message: "本轮已交接或尚未达到阈值，跳过重复请求。" };
      await store(sessionId, { ...previous, phase: "handoff", blocked: false, settingsSignature: sig, updatedAt: now() });
      const outcome = await handoff.run(sessionId, { reason: "handoff", canContinue: async summary => {
        const saved = normalize(await getSettings());
        return !disposed && signature(saved) === sig && handoffMode({ configuredProviderId: summary.providerId, id: summary.modelId }, saved) === "handoff";
      } });
      if (outcome?.ok) {
        const latestTelemetry = await readTelemetry(sessionId).catch(() => null);
        await recordHandoff(sessionId, latestTelemetry?.schemaVersion === 2 ? latestTelemetry : fresh, outcome, sig);
        return { ok: true, code: "HANDOFF_STARTED", handoff: outcome, message: outcome.message };
      }
      cache.delete(sessionId);
      const latest = await readControl(sessionId) || {};
      const code = String(outcome?.code || "HANDOFF_FAILED");
      const failureCount = (previous.settingsSignature === sig ? previous.handoffFailureCount || 0 : 0) + 1;
      const retryable = outcome?.retryable !== false && !/PERMISSION|CONFIRMATION/.test(code);
      const next = { ...latest, phase: "cooldown", blocked: true, handoffFailureCount: failureCount,
        retryAt: retryable && failureCount < 3 ? now() + 15000 * failureCount : null,
        handoffBlockedAt: now(), settingsSignature: sig, updatedAt: now(),
        message: outcome?.message || "新建继续会话失败；原会话保留，可稍后重试或手动新建会话。" };
      try { await store(sessionId, next); } catch { /* 原始结果已保留在当前进程缓存，不盲目重试。 */ }
      return { ok: false, code, handoff: outcome || null, message: next.message };
    } catch (error) {
      const info = errorInfo(error);
      const failureCount = (previous.settingsSignature === sig ? previous.handoffFailureCount || 0 : 0) + 1;
      const next = { ...previous, phase: info.code === "AGENT_BUSY" ? "handoffDue" : "cooldown", blocked: info.code !== "AGENT_BUSY", handoffFailureCount: failureCount,
        retryAt: info.retryable && failureCount < 3 ? now() + 15000 * failureCount : null, settingsSignature: sig, message: info.message, updatedAt: now() };
      if (info.code !== "AGENT_BUSY") next.handoffBlockedAt = now();
      try { await store(sessionId, next); } catch { /* 原始结果已保留在当前进程缓存，不盲目重试。 */ }
      return { ok: false, ...info };
    }
  }
  async function perform(sessionId, options) {
    let telemetry = await readTelemetry(sessionId) || {};
    const settings = normalize(await getSettings());
    const sig = signature(settings);
    const automatic = options.manual !== true;
    const previous = await controlOf(sessionId);
    const mode = modeOf(telemetry, settings);
    const strategyActive = telemetry.contextStrategy === true;
    if (mode !== "none") return performHandoff(sessionId, options, { telemetry, settings, sig, automatic, previous, strategyActive });
    // 滚动窗口策略生效时宿主不再接受插件发起的摘要压缩：普通模型直接不请求。
    if (strategyActive) return { ok: false, code: "STRATEGY_ACTIVE", message: automatic ? "交接滚动策略生效，不需要宿主摘要压缩。" : "当前会话由交接滚动策略管理上下文；不会调用宿主摘要压缩。" };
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
    if (flights.has(sessionId) || handoff?.isRunning?.(sessionId)) return { ok: false, code: "AGENT_BUSY", message: "该会话已在压缩或准备交接，请勿重复操作。" };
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
  // 手动“新建继续会话”成功后由主进程调用：让旧会话也重建基线，避免下一次巡检再次自动交接。
  async function markHandedOff(sessionId, telemetry, outcome) {
    if (!validId(sessionId)) return;
    const settings = normalize(await getSettings());
    await recordHandoff(sessionId, telemetry, outcome, signature(settings));
  }
  async function markHandoffFailed(sessionId, outcome, settings) {
    if (disposed || signature(await getSettings()) !== signature(settings)) return;
    const latest = await readControl(sessionId) || {};
    const at = now();
    try { await store(sessionId, { ...latest, phase: "cooldown", blocked: true, retryAt: null,
      handoffBlockedAt: at, settingsSignature: signature(settings), updatedAt: at, message: outcome.message }); }
    catch { /* 保留当前进程内的失败状态，不重复创建会话。 */ }
  }
  async function handoffStateOf(sessionId) {
    if (!validId(sessionId)) return "none";
    const settings = normalize(await getSettings());
    const telemetry = await readTelemetry(sessionId) || {};
    return modeOf(telemetry, settings);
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
    const mode = modeOf(telemetry, settings);
    const strategyActive = telemetry.contextStrategy === true;
    if (strategyActive && mode === "none") return; // 滚动窗口策略接管上下文，普通模型无需任何压缩请求
    const count = countOf(telemetry, control);
    const context = mode === "none" ? contextDue(telemetry, settings, control) : strategyActive ? false : handoffContextDue(telemetry, settings, control);
    const limit = limitDue(telemetry, settings, control);
    const providerCalls = providerCallsDue(telemetry, control);
    if (mode === "none" && event.reason === "error" && !limit && !context) return;
    if (!limit && !context && !providerCalls && !(count !== null && count >= settings.threshold)) return;
    let result;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (disposed) return;
      result = await compact(event.sessionId, { expectedSignature: signature(settings) });
      if (result?.code !== "AGENT_BUSY") break;
      if (attempt < 2) await delay(200);
    }
    if (mode !== "none") return result;
    if (limit && result?.ok !== true) return withHandoff(event.sessionId, settings, result, "limit");
    return result;
  }
  async function probe(sessionId) {
    if (disposed || !validId(sessionId)) return;
    const settings = normalize(await getSettings());
    if (!settings.enabled || settings.compressionMode !== "system") return;
    const telemetry = await readTelemetry(sessionId) || {};
    const control = await controlOf(sessionId);
    const mode = modeOf(telemetry, settings);
    const strategyActive = telemetry.contextStrategy === true;
    if (strategyActive && mode === "none") return; // 滚动窗口策略接管上下文，普通模型无需任何压缩请求
    const count = countOf(telemetry, control);
    const limit = limitDue(telemetry, settings, control);
    const context = mode === "none" ? contextDue(telemetry, settings, control) : strategyActive ? false : handoffContextDue(telemetry, settings, control);
    if (!context && !limit && !providerCallsDue(telemetry, control) && !(count !== null && count >= settings.threshold)) return;
    const result = await compact(sessionId, { expectedSignature: signature(settings) });
    if (mode !== "none") return result;
    if (limit && result?.ok !== true) return withHandoff(sessionId, settings, result, "limit");
    return result;
  }
  return { snapshot, compact, probe, onTurnEnded, markHandedOff, markHandoffFailed, handoffStateOf, isBusy: id => flights.has(id), invalidate(sessionId) { cache.delete(sessionId); }, dispose() { disposed = true; } };
}
module.exports = { createSystemEngine, countOf, contextDue, handoffContextDue, handoffDue, strategyHandoffDue, errorInfo };
