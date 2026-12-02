"use strict";

const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { contributes } = require("./manifest.json");

const DAEMON_PATH = path.join(__dirname, "bin", "fastsh.exe");
const DEFAULT_TIMEOUT_MS = 60000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 600000;
const MAX_BATCH_TIMEOUT_MS = 90000;
const BATCH_DISPATCH_MARGIN_MS = 15;
const MAX_BATCH = 20;
const MAX_BATCH_OUTPUT = 8 * 1024 * 1024;
const MAX_COMMAND_BYTES = 256 * 1024;
const MAX_PENDING_REQUESTS = 64;
const CANCEL_GRACE_MS = 3000;
const MAX_DAEMON_POOLS = 16;
const daemons = new Map();
let reqId = 0;
let loaded = false;

function notStarted(command, reason, message, fallback = true) {
  return { command, ok: false, executionState: "not_started", fallback, reason, ...(fallback ? { fallbackReason: reason } : {}), message };
}

function finishItem(state, item, result) {
  if (item.settled) return;
  item.settled = true;
  clearTimeout(item.queueTimer);
  clearTimeout(item.watchdog);
  clearTimeout(item.cancelTimer);
  item.signal?.removeEventListener("abort", item.onAbort);
  state.pending.delete(item.id);
  if (state.active === item) state.active = null;
  item.resolve(result);
  queueMicrotask(() => dispatchNext(state));
}

function stopDaemon(state, error, kill = true) {
  if (daemons.get(state.poolKey) === state) daemons.delete(state.poolKey);
  state.finishStart(error);
  const items = [...state.pending.values()];
  state.queue.length = 0;
  state.active = null;
  for (const item of items) {
    if (item.started) finishItem(state, item, { transportError: error, started: true });
    else finishItem(state, item, notStarted(item.request.command, "daemon_unavailable", "守护进程不可用，命令未发出。"));
  }
  if (kill && !state.child.killed && state.child.exitCode === null) {
    try { state.child.kill(); } catch { /* 进程已退出 */ }
  }
}

function startDaemon(poolKey) {
  if (!loaded) throw new Error("插件未加载");
  const existing = daemons.get(poolKey);
  if (!existing && daemons.size >= MAX_DAEMON_POOLS) {
	const idle = [...daemons.values()].find((state) => state.pending.size === 0 && !state.active && state.queue.length === 0);
	if (idle) stopDaemon(idle, new Error("回收空闲会话 daemon"));
	else throw new Error(`fastsh daemon 池已达 ${MAX_DAEMON_POOLS} 个上限`);
	}
  if (existing && !existing.child.killed && existing.child.exitCode === null && existing.child.signalCode === null) return existing.ready;
  const child = spawn(DAEMON_PATH, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const state = { child, poolKey, pending: new Map(), queue: [], active: null, dispatching: false };
  daemons.set(poolKey, state);
  state.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => stopDaemon(state, new Error("fastsh 守护进程启动超时")), 10000);
    state.finishStart = (error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(state);
    };
  });
  child.once("spawn", () => state.finishStart());
  child.on("error", (error) => stopDaemon(state, error));
  child.once("close", (code) => stopDaemon(state, new Error(`fastsh 守护进程退出 (${code})`), false));
  child.stdin.on("error", (error) => stopDaemon(state, error));
  child.stderr.resume();
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let result;
    try { result = JSON.parse(line); } catch { return; }
    if (!result || !Number.isSafeInteger(result.id)) return;
    const item = state.pending.get(result.id);
    if (!item) return;
    if (item.cancelRequested && result.executionState !== "unknown") {
      result = { ...result, ok: false, exitCode: null, executionState: "unknown", fallback: false,
        reason: item.cancelReason || "cancelled", message: "命令已取消，但副作用状态可能未知；请先核对，不要自动重跑。" };
    }
    finishItem(state, item, result);
  });
  return state.ready;
}

function writeProtocol(state, payload) {
  try {
    state.child.stdin.write(JSON.stringify(payload) + "\n", (error) => {
      if (error) stopDaemon(state, error);
    });
  } catch (error) {
    stopDaemon(state, error);
  }
}

async function dispatchNext(state) {
  if (state.dispatching || state.active || daemons.get(state.poolKey) !== state || !state.child.stdin.writable) return;
  state.dispatching = true;
  try {
    while (!state.active && state.queue.length && daemons.get(state.poolKey) === state) {
      const item = state.queue.shift();
      if (item.settled) continue;
      if (item.signal?.aborted) {
        finishItem(state, item, notStarted(item.request.command, "cancelled", "命令在派发前已取消。", false));
        continue;
      }
      if (item.batchDeadline && item.batchDeadline - Date.now() <= BATCH_DISPATCH_MARGIN_MS) {
        finishItem(state, item, notStarted(item.request.command, "batch_deadline", "命令未提交：批量已到截止时间。", false));
        continue;
      }
      if (item.validateScope) {
        let valid = false;
        try { valid = await item.validateScope(); } catch { valid = false; }
        if (item.settled) continue;
        if (!valid) {
          finishItem(state, item, notStarted(item.request.command, "session_or_workspace_changed",
            "调用期间会话或工作区已切换；为避免在错误工作区执行，命令未提交。", false));
          continue;
        }
      }
      if (item.signal?.aborted) {
        finishItem(state, item, notStarted(item.request.command, "cancelled", "命令在派发前已取消。", false));
        continue;
      }
      if (item.batchDeadline && item.batchDeadline <= Date.now()) {
        finishItem(state, item, notStarted(item.request.command, "batch_deadline", "命令未提交：批量已到截止时间。", false));
        continue;
      }
      clearTimeout(item.queueTimer);
      item.started = true;
      state.active = item;
      item.watchdog = setTimeout(() => stopDaemon(state, new Error("等待 fastsh 响应超时")), item.request.timeoutMs + 5000);
      writeProtocol(state, {
        id: item.id,
        ...item.request,
        sessionId: item.sessionId,
        turnId: item.turnId,
        expiresAt: item.batchDeadline || 0,
      });
      break;
    }
  } finally {
    state.dispatching = false;
    if (!state.active && state.queue.length && daemons.get(state.poolKey) === state) queueMicrotask(() => dispatchNext(state));
  }
}

function send(state, request, batchDeadline, signal, scope, sessionId, turnId) {
  return new Promise((resolve) => {
    const id = ++reqId;
    const item = { id, request, batchDeadline, signal, validateScope: scope ? () => validateWorkspaceScope(scope, sessionId) : null,
      sessionId, turnId, resolve, started: false, settled: false, cancelRequested: false };
    item.onAbort = () => {
      if (item.settled) return;
      if (!item.started) {
        state.queue = state.queue.filter((queued) => queued !== item);
        finishItem(state, item, notStarted(request.command, "cancelled", "命令在派发前已取消。", false));
        return;
      }
      if (item.cancelRequested) return;
      item.cancelRequested = true;
      item.cancelReason = "cancelled";
      writeProtocol(state, { cancelId: id });
      item.cancelTimer = setTimeout(() => stopDaemon(state, new Error("取消后 daemon 未及时响应")), CANCEL_GRACE_MS);
    };
    if (signal?.aborted) {
      resolve(notStarted(request.command, "cancelled", "命令在派发前已取消。", false));
      return;
    }
    if (state.pending.size >= MAX_PENDING_REQUESTS) {
      resolve(notStarted(request.command, "queue_full", `此会话的 fastsh 队列最多 ${MAX_PENDING_REQUESTS} 个请求，命令未提交。`, false));
      return;
    }
    state.pending.set(id, item);
    state.queue.push(item);
    signal?.addEventListener("abort", item.onAbort, { once: true });
    if (batchDeadline) {
      item.queueTimer = setTimeout(() => {
        if (!item.started) {
          state.queue = state.queue.filter((queued) => queued !== item);
          finishItem(state, item, notStarted(request.command, "batch_deadline", "命令未提交：批量已到截止时间。", false));
        }
      }, Math.max(1, batchDeadline - Date.now()));
    }
    void dispatchNext(state);
  });
}

function isAbsolute(p) {
  return path.isAbsolute(p) && (process.platform !== "win32" || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(p));
}

function sessionIdentity(snapshot) {
  const id = snapshot?.sessionId ?? snapshot?.id;
  return typeof id === "string" && id.trim() && id.length <= 512 ? id.trim() : null;
}

function workspaceRoot(workspace) {
  const roots = typeof workspace === "string" ? [workspace]
    : [workspace?.root, workspace?.path, workspace?.directory, workspace?.cwd, workspace?.workspaceRoot, workspace?.rootPath];
  return roots.find((value) => typeof value === "string" && isAbsolute(value.trim()))?.trim() || null;
}

function pathKey(value) {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function activeSessionId() {
  if (typeof globalThis.pi?.session?.getActive !== "function") return null;
  try { return sessionIdentity(await globalThis.pi.session.getActive()); } catch { return null; }
}

async function resolveCwd(requested, context = {}) {
  const target = typeof requested === "string" ? requested.trim() : "";
  if (isAbsolute(target)) return { cwd: path.normalize(target), scope: null };
  if (process.platform === "win32" && /^(?:[a-z]:|[\\/])/i.test(target)) return null;
  const sessionId = sessionIdentity({ sessionId: context?.sessionId });
  if (!sessionId) return null;
  const before = await activeSessionId();
  if (before !== sessionId) return null;
  let workspace;
  try { workspace = await globalThis.pi?.workspace?.get?.(); } catch { return null; }
  const root = workspaceRoot(workspace);
  if (!root) return null;
  const after = await activeSessionId();
  if (after !== sessionId) return null;
  return { cwd: path.resolve(root, target), scope: { sessionId, root, key: pathKey(root) } };
}

async function validateWorkspaceScope(scope, sessionId) {
  if (!scope) return true;
  if (sessionId !== scope.sessionId || await activeSessionId() !== scope.sessionId) return false;
  let workspace;
  try { workspace = await globalThis.pi?.workspace?.get?.(); } catch { return false; }
  const root = workspaceRoot(workspace);
  if (!root || pathKey(root) !== scope.key) return false;
  return await activeSessionId() === scope.sessionId;
}

function normalizeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(n), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}
const round2 = (n) => Math.round(n * 100) / 100;

function formatResult(r, command, timings) {
  const state = r.executionState || (r.fallback ? "not_started" : "finished");
  const fallback = state === "not_started" && r.fallback === true;
  const reason = r.reason || undefined;
  return {
    command,
    ok: r.ok === true,
    exitCode: state === "unknown" ? null : r.exitCode ?? null,
    executionState: state,
    fallback,
    ...(reason ? { reason } : {}),
    ...(fallback ? { fallbackReason: reason } : {}),
    timings,
    durationMs: r.durationMs ?? null,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    ...(r.stdoutTruncated ? { stdoutTruncated: true } : {}),
    ...(r.stderrTruncated ? { stderrTruncated: true } : {}),
    message: state === "unknown" ? "执行结果未知，请先核对副作用，不要自动重跑。"
      : fallback ? `命令未执行（${reason}）。请根据原因选择执行通道或修正工作目录。`
      : state === "not_started" ? `命令未开始（${reason}）。`
      : r.ok ? "执行成功。" : `执行失败，退出码 ${r.exitCode}。`,
  };
}

async function runOne(command, cwd, timeoutMs, cwdMs, signal, scope, sessionId, turnId, batchDeadline = 0, outputLimit) {
  const t0 = performance.now();
  const stopped = () => signal?.aborted ? "cancelled"
    : batchDeadline && batchDeadline - Date.now() <= BATCH_DISPATCH_MARGIN_MS ? "batch_deadline" : null;
  let reason = stopped();
  if (reason) return notStarted(command, reason, "命令未提交：工具已取消或批量已到截止时间。", false);
  let state;
  try { state = await startDaemon(sessionId || `cwd:${pathKey(cwd)}`); }
  catch (error) {
    reason = stopped();
    if (reason) return notStarted(command, reason, "命令未提交：工具已取消或批量已到截止时间。", false);
    return notStarted(command, "daemon_unavailable", `无法启动 fastsh（${error.message}）。命令未发出。`);
  }
  reason = stopped();
  if (reason) return notStarted(command, reason, "命令未提交：工具已取消或批量已到截止时间。", false);
  if (daemons.get(state.poolKey) !== state || !state.child.stdin.writable || state.child.exitCode !== null || state.child.signalCode !== null) {
    return notStarted(command, "daemon_unavailable", "守护进程不可用，命令未发出。");
  }
  if (Buffer.byteLength(command, "utf8") > MAX_COMMAND_BYTES) {
    return notStarted(command, "command_too_large", `命令超过 ${MAX_COMMAND_BYTES} 字节限制，未执行。`);
  }
  const request = { command, cwd, timeoutMs, outputLimit };
  const r = await send(state, request, batchDeadline, signal, scope, sessionId, turnId);
  if (r?.transportError) {
    return formatResult({ executionState: "unknown", reason: stopped() || (r.started ? "response_lost" : "daemon_unavailable"), stderr: r.transportError.message }, command,
      { pluginMs: round2(performance.now() - t0), cwdMs, daemonMs: null });
  }
  return formatResult(r, command, { pluginMs: round2(performance.now() - t0), cwdMs, daemonMs: r.durationMs ?? null });
}

// 批量按输入顺序扣减预算，不在 UTF-8 字符中间截断。
function capBatchResult(result, budget) {
  for (const key of ["stdout", "stderr"]) {
    const text = result[key] || "";
    const bytes = Buffer.byteLength(text);
    if (bytes <= budget) { budget -= bytes; continue; }
    const data = Buffer.from(text);
    let end = budget;
    while (end > 0 && (data[end] & 0xc0) === 0x80) end--;
    result[key] = data.subarray(0, end).toString();
    result[`${key}Truncated`] = true;
    budget = 0;
  }
  return budget;
}

async function executeFastsh(args, context = {}) {
  const t0 = performance.now();
  const signal = context?.signal;
  const sessionId = sessionIdentity({ sessionId: context?.sessionId });
  const turnId = typeof context?.turnId === "string" && context.turnId.length <= 512 ? context.turnId : null;
  const isBatch = Array.isArray(args?.commands) && args.commands.length > 0;
  const list = isBatch ? args.commands : [args?.command];
  if (list.length > MAX_BATCH) return notStarted(undefined, "batch_too_large", `批量最多 ${MAX_BATCH} 条，请拆分。`);
  if (!list.some((s) => typeof s === "string" && s.trim())) return notStarted(undefined, "empty_command", "缺少有效命令。");
  const deadline = isBatch ? Date.now() + Math.min(normalizeTimeout(args.batchTimeoutMs || MAX_BATCH_TIMEOUT_MS), MAX_BATCH_TIMEOUT_MS) : 0;
  const tCwd = performance.now();
  let resolved;
  try { resolved = await resolveCwd(args.cwd, context); } catch { resolved = null; }
  const cwdMs = round2(performance.now() - tCwd);
  if (!resolved) {
    const reason = isAbsolute(typeof args.cwd === "string" ? args.cwd.trim() : "") ? "cwd_not_found" : "session_scope_unavailable";
    return notStarted(undefined, reason, reason === "session_scope_unavailable"
      ? "无法把调用 session 与当前工作区可靠绑定；命令未执行。请确认会话仍处于活动状态，或指定绝对 cwd。"
      : "无法确定工作目录，命令未执行；请指定有效绝对 cwd。");
  }
  const cwd = resolved.cwd;
  const scope = resolved.scope;
  const timeoutMs = normalizeTimeout(args.timeoutMs);
  if (!isBatch) return runOne(list[0], cwd, timeoutMs, cwdMs, signal, scope, sessionId, turnId);
  let budget = MAX_BATCH_OUTPUT;
  const results = [];
  for (const cmd of list) {
    const result = typeof cmd === "string" && cmd.trim()
      ? await runOne(cmd, cwd, timeoutMs, cwdMs, signal, scope, sessionId, turnId, deadline, budget)
      : notStarted(cmd, "empty_command", "空命令已跳过。", false);
    budget = capBatchResult(result, budget);
    results.push(result);
  }
  const okCount = results.filter((r) => r.ok).length;
  return { ok: okCount === results.length, batch: true, count: results.length, okCount, results,
    timings: { pluginMs: round2(performance.now() - t0), cwdMs },
    message: `批量执行 ${results.length} 条命令，${okCount} 条成功。结果按输入顺序返回。` };
}

async function onLoad() {
  await pi.agent.registerTool({ ...contributes.agentTools[0], execute: executeFastsh });
  loaded = true;
}

async function onUnload() {
  loaded = false;
  for (const state of [...daemons.values()]) stopDaemon(state, new Error("插件已卸载"));
  try { await pi.agent.unregisterTool("fastsh_run"); } catch { /* 宿主可能已经卸载 */ }
}

module.exports = { onLoad, onUnload, __test: { normalizeTimeout, formatResult, resolveCwd, DAEMON_PATH,
  daemonPid: (sessionId) => daemons.get(sessionId)?.child.pid ?? null,
  daemonPids: () => [...daemons.values()].map((state) => state.child.pid).filter(Boolean) } };
