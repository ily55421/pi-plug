import { randomUUID } from "node:crypto";
import config from "../config.cjs";
import bindings from "../provider-binding.cjs";
const { bindModel, matchingIssue } = bindings;
const { normalize, systemTriggerMatches, signature, RUNTIME_VERSION, handoffMode } = config;
const PLUGIN_ID = "local.context-guard";

export function limitError(message) {
  if (message?.stopReason !== "error" && message?.status !== "error") return false;
  const text = [message.errorMessage, message.error?.code, message.error?.message,
    ...(Array.isArray(message.content) ? message.content.filter(block => block?.type === "text").map(block => block.text) : [])].filter(value => typeof value === "string").join("\n");
  return /session_turn_limit_exceeded|this conversation has reached\s+\d+\s+model turns|当前会话模型已回复\s*100\s*轮|context_length_exceeded|context_window_exceeded|maximum context length|prompt is too long/i.test(text);
}

const numeric = value => Number.isSafeInteger(value) && value >= 0;
export function contextUsage(ctx) {
  try {
    const value = ctx?.getContextUsage?.();
    const tokens = numeric(value?.tokens) ? value.tokens : null;
    const contextWindow = numeric(value?.contextWindow) && value.contextWindow > 0 ? value.contextWindow : null;
    const percent = Number.isFinite(value?.percent) ? Math.max(0, Math.min(100, Number(value.percent)))
      : tokens !== null && contextWindow !== null ? Math.max(0, Math.min(100, tokens * 100 / contextWindow)) : null;
    return tokens !== null || contextWindow !== null || percent !== null ? { tokens, contextWindow, percent } : null;
  } catch { return null; }
}
function usageDue(state, settings) {
  return !state.contextResetPending && Number.isFinite(state.contextUsage?.percent) && state.contextUsage.percent >= settings.contextThreshold;
}
function countDue(state, settings) { return state.requestSerial - state.checkpointSerial >= settings.threshold; }
function due(state, settings) { return countDue(state, settings) || usageDue(state, settings) || settings.rescueOnLimit && state.limitExceeded; }

export function createSystemTracker({ readSettings, readState = () => ({}), readControl = () => ({}), readBinding = () => null, publish, now = Date.now, isNative, autoRequests, strategyState = null }) {
  const sessions = new Map();
  const instanceId = randomUUID();
  // 宿主选中本插件的滚动窗口策略后 activate() 会把它置为 true；此时宿主不再运行摘要检查点。
  const strategyActive = () => strategyState?.active === true;
  function nativeContext(ctx) {
    if (isNative(ctx)) return true;
    try {
      return Boolean(ctx.sessionManager?.getSessionId?.()?.startsWith("native-pi:")
        || ctx.sessionManager?.getSessionFile?.() || ctx.sessionManager?.getLeafId?.());
    } catch { return true; }
  }
  function modelFor(ctx, state) {
    let binding = null;
    try { binding = readBinding(state.sessionId); } catch { /* 身份未知时不扩大匹配范围。 */ }
    const bound = bindModel(ctx.model, state.sessionId, binding, now(), state.identityAfter || 0);
    // 宿主上下文策略的 project() 拿不到会话模型；把最近一次解析结果留给策略里读取。
    if (strategyState && typeof strategyState === "object") { strategyState.model = bound; strategyState.sessionId = state.sessionId; }
    return bound;
  }
  function resetAfterCompact(state, at, serial) {
    state.lastCompactAt = at;
    if (numeric(serial) && serial <= state.requestSerial) state.checkpointSerial = Math.max(state.checkpointSerial, serial);
    state.limitExceeded = false; state.limitAt = 0; state.queued = false; state.queuedAt = null;
    state.countExact = true; state.blockedSignature = null; state.failures = 0; state.retryAt = 0;
    // 检查点确认时不重新发布压缩前的占用率；下一次模型请求重新采样。
    state.contextUsage = null; state.contextObservedAt = 0; state.contextResetPending = true;
  }
  // 主进程完成交接后重建基线：旧会话不再按交接前的计数或占用率重复触发交接。
  function resetAfterHandoff(state, at, serial) {
    state.lastHandoffAt = at;
    if (numeric(serial) && serial <= state.requestSerial) state.checkpointSerial = Math.max(state.checkpointSerial, serial);
    state.limitExceeded = false; state.limitAt = 0; state.queued = false; state.queuedAt = null;
    state.countExact = true; state.blockedSignature = null; state.failures = 0; state.retryAt = 0;
    state.contextUsage = null; state.contextObservedAt = 0; state.contextResetPending = true;
  }
  function stateFor(ctx) {
    let id;
    try { id = ctx.sessionManager.getSessionId(); } catch { return null; }
    if (typeof id !== "string" || !id) return null;
    if (!sessions.has(id)) {
      let previous = {};
      try { previous = readState(id) || {}; } catch { /* 旧状态不能作为完整基线。 */ }
      const valid = previous.schemaVersion === 2 && previous.sessionId === id;
      sessions.set(id, { sessionId: id, requestSerial: valid && numeric(previous.requestSerial) ? previous.requestSerial : 0,
        checkpointSerial: valid && numeric(previous.checkpointSerial) ? previous.checkpointSerial : 0,
        countExact: false, queued: false, queuedAt: null, running: false, lastIndex: null,
        lastCompactAt: valid ? previous.lastCompactAt || null : null,
        contextUsage: null, contextObservedAt: 0, contextResetPending: false,
        limitExceeded: valid && previous.limitExceeded === true, limitAt: valid ? previous.limitAt || 0 : 0,
        lastHandoffAt: valid ? previous.lastHandoffAt || null : null,
        blockedSignature: null, failures: 0, retryAt: 0 });
    }
    const state = sessions.get(id);
    try {
      const control = readControl(id);
      if (control?.lastCompactAt > (state.lastCompactAt || 0)) resetAfterCompact(state, control.lastCompactAt, control.baseSerial);
      else if (control?.handoffAt > (state.lastHandoffAt || 0)) resetAfterHandoff(state, control.handoffAt, control.baseSerial);
    } catch { /* 不把读取失败伪造成压缩成功。 */ }
    return state;
  }
  function sample(ctx, state, newRequest = false) {
    if (newRequest) state.contextResetPending = false;
    if (state.contextResetPending) return;
    const usage = contextUsage(ctx);
    if (usage) { state.contextUsage = usage; state.contextObservedAt = now(); }
  }
  function report(ctx, state, settings, phase, message) {
    if (!state) return Promise.resolve();
    const model = modelFor(ctx, state);
    const mode = handoffMode(model, settings);
    const snapshot = { schemaVersion: 2, runtimeVersion: RUNTIME_VERSION, instanceId, sessionId: state.sessionId, capability: nativeContext(ctx) ? "native" : "system",
      compressionMode: "system", phase, message, requestSerial: state.requestSerial, checkpointSerial: state.checkpointSerial,
      count: Math.max(0, state.requestSerial - state.checkpointSerial), countExact: state.countExact,
      contextUsage: state.contextUsage, contextObservedAt: state.contextObservedAt,
      queued: state.queued, queuedAt: state.queuedAt, boundaryAvailable: typeof ctx.compact === "function",
      running: state.running, limitExceeded: state.limitExceeded, limitAt: state.limitAt,
      model, identityAfter: state.identityAfter || 0, handoffMode: mode === "handoff", handoffPending: mode === "pending",
      contextStrategy: strategyActive(),
      threshold: settings.threshold, contextThreshold: settings.contextThreshold, lastCompactAt: state.lastCompactAt, updatedAt: now(), settingsSignature: signature(settings) };
    try {
      const usage = Number.isFinite(state.contextUsage?.percent) ? ` · ${Math.round(state.contextUsage.percent)}%` : "";
      const short = !settings.enabled ? "自动规则关闭"
        : strategyActive() ? (mode === "handoff" ? `交接滚动策略 · ${snapshot.count}/${settings.threshold} 轮${usage}` : "交接滚动策略生效 · 由滚动窗口管理上下文")
        : mode === "pending" ? "等待供应商身份 · 不会自动压缩"
        : mode === "handoff" ? (due(state, settings) ? `已达交接阈值，等待空闲交接 · ${snapshot.count}/${settings.threshold} 轮${usage}` : `交接模式 · ${snapshot.count}/${settings.threshold} 轮${usage}`)
        : phase === "notMatched" ? "未匹配规则 · 不会自动压缩"
        : phase === "waitingIdentity" ? "等待供应商身份 · 不会自动压缩"
        : phase === "cooldown" ? "失败冷却中" : phase === "compacting" ? "正在压缩"
        : phase === "success" ? "压缩检查点已确认" : state.queued ? "已请求压缩，等待检查点"
        : due(state, settings) ? `已达阈值，等待压缩 · ${snapshot.count}/${settings.threshold} 轮${usage}`
        : `监测中 · ${snapshot.count}/${settings.threshold} 轮${usage}`;
      ctx.ui?.setStatus?.(PLUGIN_ID, `续航压缩：${short}`);
    } catch { /* 无界面宿主也能工作。 */ }
    return Promise.resolve().then(() => publish(snapshot)).catch(() => {});
  }
  function phaseFor(ctx, settings, state) {
    if (!settings.enabled) return ["disabled", "系统压缩可用，自动规则已关闭。"];
    const model = modelFor(ctx, state);
    const mode = handoffMode(model, settings);
    if (strategyActive()) {
      // 滚动窗口策略接管上下文：宿主检查点停机，插件不再因占用率请求压缩或提前交接，只保留轮次交接。
      if (mode === "handoff") {
        const count = Math.max(0, state.requestSerial - state.checkpointSerial);
        if (count >= settings.threshold || settings.rescueOnLimit && state.limitExceeded) {
          return ["handoffDue", `交接滚动策略生效：已达交接阈值（${count}/${settings.threshold} 轮），原会话空闲后先生成 HANDOFF.md；不调用摘要压缩。`];
        }
        return ["handoffReady", `交接滚动策略生效：上下文由滚动窗口处理，不调用摘要压缩；达到 ${settings.threshold} 轮后先生成 HANDOFF.md，再开启继续会话。`];
      }
      return ["strategy", "交接滚动策略生效：上下文由插件滚动窗口处理，不再请求宿主摘要压缩。"];
    }
    if (mode === "pending") return ["waitingIdentity", "正在核对会话的供应商身份；确认前不会压缩，也不会提前交接。"];
    if (mode === "handoff") {
      if (due(state, settings)) {
        const usage = Number.isFinite(state.contextUsage?.percent) ? `、上下文 ${Math.round(state.contextUsage.percent)}%` : "";
        return ["handoffDue", `已达交接阈值（${Math.max(0, state.requestSerial - state.checkpointSerial)}/${settings.threshold} 轮${usage}），原会话空闲后先生成 HANDOFF.md。`];
      }
      return ["handoffReady", `当前模型不做摘要压缩：达到 ${settings.threshold} 轮或 ${settings.contextThreshold}% 后先生成 HANDOFF.md，再开启继续会话。`];
    }
    const contextThresholdDue = usageDue(state, settings);
    const issue = matchingIssue(model, settings, contextThresholdDue);
    if (issue) return [issue.phase, issue.message];
    if (state.blockedSignature === signature(settings)) return ["cooldown", state.failures >= 3 ? "连续压缩失败，已暂停自动重试；请手动重试。" : "压缩失败，冷却后将有限重试；原计数保留。"];
    if (state.queued) return ["queued", "已向宿主请求压缩，等待模型请求边界或任务空闲时执行；收到检查点后才确认完成。"];
    if (usageDue(state, settings)) return ["ready", `上下文占用率达到 ${settings.contextThreshold}%，将在下一次模型请求前请求压缩。`];
    return ["ready", typeof ctx.compact === "function" ? "正在监测模型轮次和上下文，在模型请求边界提前压缩。" : "正在监测，当前宿主仅支持任务空闲后系统压缩。"];
  }
  function requestBoundary(ctx, state, settings) {
    // 滚动窗口策略生效：上下文由宿主调用本插件策略的 project() 管理，绝不请求宿主摘要压缩。
    if (strategyActive()) return;
    const model = modelFor(ctx, state);
    // 交接模式或供应商身份待核对：绝不请求宿主摘要压缩——宿主摘要请求不带工具，会被这类提供方直接拒绝并中断会话。
    if (handoffMode(model, settings) !== "none") return;
    if (!systemTriggerMatches(model, settings, usageDue(state, settings)) || state.queued || !due(state, settings) || typeof ctx.compact !== "function") return;
    if (state.blockedSignature === signature(settings)) {
      if (state.failures >= 3 || now() < state.retryAt) return;
      state.blockedSignature = null;
    }
    const native = nativeContext(ctx);
    // 桌面兼容桥只设置 pending，在 prepareNextTurn 中执行；不能用流式 isIdle 把它拦掉。
    // Native SDK 的 compact 会主动启动压缩，必须等自身空闲。
    if (native && (typeof ctx.isIdle !== "function" || !ctx.isIdle() || ctx.hasPendingMessages?.())) return;
    try {
      const latest = readSettings();
      if (latest?.then || signature(latest) !== signature(settings)) return;
      state.queued = true; state.queuedAt = now(); autoRequests.set(state.sessionId, signature(settings));
      ctx.compact();
    } catch {
      state.queued = false; state.queuedAt = null; state.blockedSignature = signature(settings);
      state.failures++; state.retryAt = now() + 15000 * state.failures; autoRequests.delete(state.sessionId);
    }
  }
  function refresh(_event, ctx, raw) {
    const state = stateFor(ctx); if (!state) return;
    sample(ctx, state);
    const settings = normalize(raw);
    return report(ctx, state, settings, ...phaseFor(ctx, settings, state));
  }
  function boundary(ctx, state, raw) {
    const settings = normalize(raw);
    sample(ctx, state);
    requestBoundary(ctx, state, settings);
    return report(ctx, state, settings, ...phaseFor(ctx, settings, state));
  }
  const handlers = {
    session_start: refresh,
    session_switch: refresh,
    model_select(event, ctx, raw) {
      const state = stateFor(ctx); if (state) state.identityAfter = now();
      return refresh(event, ctx, raw);
    },
    agent_start(event, ctx, raw) {
      const state = stateFor(ctx); if (!state) return;
      state.running = true; state.lastIndex = null;
      return boundary(ctx, state, raw);
    },
    turn_start(event, ctx, raw) {
      const state = stateFor(ctx); if (!state) return;
      const index = Number.isInteger(event.turnIndex) ? event.turnIndex : event.timestamp;
      if (index !== undefined && state.lastIndex === index) return;
      state.lastIndex = index; state.running = true; state.requestSerial++;
      sample(ctx, state, true);
      return boundary(ctx, state, raw);
    },
    turn_end(event, ctx, raw) {
      const state = stateFor(ctx); if (!state) return;
      if (limitError(event.message)) { state.limitExceeded = true; state.limitAt = now(); }
      return boundary(ctx, state, raw);
    },
    message_end(event, ctx, raw) {
      const state = stateFor(ctx); if (!state) return;
      if (limitError(event.message)) { state.limitExceeded = true; state.limitAt = now(); }
      return boundary(ctx, state, raw);
    },
    tool_result(_event, ctx, raw) {
      const state = stateFor(ctx); if (state) return boundary(ctx, state, raw);
    },
    agent_end: refresh,
    agent_settled(_event, ctx, raw) {
      const state = stateFor(ctx); if (!state) return;
      state.running = false;
      return boundary(ctx, state, raw);
    },
    session_before_compact(_event, ctx, raw) {
      const state = stateFor(ctx); if (!state) return;
      const settings = normalize(raw);
      if (strategyActive()) {
        // 插件策略生效时宿主的摘要路径已由策略的 project() 接管（不发起模型摘要请求），这里不取消，避免挡住手动检查点。
        state.queued = false; state.queuedAt = null; autoRequests.delete(state.sessionId);
        return report(ctx, state, settings, "compacting", "宿主正在按交接滚动策略整理检查点…").then(() => undefined);
      }
      const mode = handoffMode(modelFor(ctx, state), settings);
      if (mode !== "none") {
        // 取消宿主自己发起的摘要（手动 /compact 或硬阈值触发）：这类提供方拒绝无工具请求，发出必然 400 并中断会话。
        state.queued = false; state.queuedAt = null; autoRequests.delete(state.sessionId);
        const phase = mode === "handoff" ? "handoffReady" : "waitingIdentity";
        const message = mode === "handoff"
          ? "已取消宿主摘要压缩：当前模型提供方拒绝无工具请求，交接前须在原会话生成 HANDOFF.md。"
          : "正在核对会话的供应商身份，已取消本次摘要压缩。";
        return report(ctx, state, settings, phase, message).then(() => ({ cancel: true }));
      }
      return report(ctx, state, settings, "compacting", "宿主正在压缩，等待检查点确认完成。").then(() => undefined);
    },
    session_compact(_event, ctx, raw) {
      const state = stateFor(ctx); if (!state) return;
      resetAfterCompact(state, now(), state.requestSerial);
      autoRequests.delete(state.sessionId);
      return report(ctx, state, normalize(raw), "success", "系统压缩检查点已确认，后续模型请求继续使用主模型。");
    },
    session_compact_failed(_event, ctx, raw) {
      const state = stateFor(ctx); if (!state) return;
      state.queued = false; state.queuedAt = null; state.blockedSignature = signature(raw);
      state.failures++; state.retryAt = now() + 15000 * state.failures; autoRequests.delete(state.sessionId);
      return report(ctx, state, normalize(raw), ...phaseFor(ctx, normalize(raw), state));
    },
    session_shutdown(_event, ctx) {
      try { const id = ctx.sessionManager.getSessionId(); sessions.delete(id); autoRequests.delete(id); ctx.ui?.setStatus?.(PLUGIN_ID, undefined); } catch { /* 会话可能已释放。 */ }
    },
  };
  return { handlers, cancel(id) { const state = sessions.get(id); if (state) { state.queued = false; state.queuedAt = null; } autoRequests.delete(id); } };
}
