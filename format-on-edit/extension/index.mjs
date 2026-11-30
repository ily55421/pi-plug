/** 编辑后的受保护处理：隔离计算、条件提交、结果同步和强制重读。 */
import { readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import {
  MAX_FORMAT_BYTES, VERIFY_TIMEOUT_MS, formatNotice, planFormat, planVerify, tagOf, verifyNotice,
} from "./core.mjs";
import { executableFor, findProjectFile, projectDeclares } from "./project.mjs";
import * as defaultExecution from "./execution.mjs";
import { ReadFence } from "./fence.mjs";
import {
  PLUGIN_VERSION, appendNotice, pathKey, reconcileResult, replaceStaleTag, resolvePath, resultRecord,
} from "./result.mjs";
import { readPluginSettings } from "./settings.mjs";

const MAX_POSTPROCESS_MS = 24000;
const FALLBACK = "__fallback__";
const stats = new Map();

function statsFor(key) {
  let entry = stats.get(key);
  if (!entry) {
    entry = { considered: 0, formatted: 0, skipped: 0, failed: 0, verifySkipped: 0, verifyPassed: 0, verifyFailed: 0, last: null, lastVerify: null };
    stats.set(key, entry);
  }
  return entry;
}

function sessionKeyOf(event, ctx) {
  const supplied = event?.sessionId ?? event?.session_id;
  if (typeof supplied === "string" && supplied) return supplied;
  try {
    const key = ctx?.sessionManager?.getSessionId?.();
    if (typeof key === "string" && key) return key;
  } catch { /* 会话关闭期间保持兜底。 */ }
  return FALLBACK;
}

function isEnabled() { return readPluginSettings().formatOnEdit === true; }
function isVerifyEnabled() { return readPluginSettings().verifyOnEdit === true; }
function inputPath(event) {
  const args = event?.input;
  return typeof args?.path === "string" && args.path ? args.path : typeof args?.file_path === "string" ? args.file_path : "";
}
function countLines(text) {
  if (!text) return 0;
  const lf = text.replace(/\r\n?/g, "\n");
  return lf.split("\n").length - (lf.endsWith("\n") ? 1 : 0);
}

function snapshotSignature(info) {
  const mtime = typeof info.mtimeNs === "bigint" ? info.mtimeNs : info.mtimeMs;
  const ctime = typeof info.ctimeNs === "bigint" ? info.ctimeNs : info.ctimeMs;
  return `${info.dev}:${info.ino}:${info.size}:${mtime}:${ctime}`;
}

async function snapshotOf(path, signal) {
  try {
    const info = await stat(path, { bigint: true });
    if (!info.isFile()) return { tag: null, reason: "not a regular file" };
    const signature = snapshotSignature(info);
    if (info.size > BigInt(MAX_FORMAT_BYTES)) return { tag: null, size: Number(info.size), signature, reason: "file too large" };
    const bytes = await readFile(path, { signal });
    if (bytes.length > MAX_FORMAT_BYTES) return { tag: null, size: bytes.length, reason: "file too large" };
    return { bytes, size: bytes.length, tag: tagOf(bytes), lines: countLines(bytes.toString("utf8")), signature };
  } catch (error) {
    return { tag: null, reason: `cannot read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 高精度身份快照避免 checker 前的完整读取；时间精度不足时退回完整快照。 */
async function identitySnapshot(path, signal) {
  try {
    const info = await stat(path, { bigint: true });
    if (!info.isFile()) return { tag: null, reason: "not a regular file" };
    const signature = snapshotSignature(info);
    if (info.size > BigInt(MAX_FORMAT_BYTES)) return { tag: null, size: Number(info.size), signature, reason: "file too large" };
    if (typeof info.mtimeNs !== "bigint" || typeof info.ctimeNs !== "bigint") return snapshotOf(path, signal);
    return { tag: null, size: Number(info.size), signature, identityOnly: true };
  } catch (error) {
    return { tag: null, reason: `cannot read: ${error instanceof Error ? error.message : String(error)}` };
  }
}
function sameSnapshot(left, right) {
  if (left?.bytes && right?.bytes) return left.bytes.equals(right.bytes);
  return Boolean(left?.signature && right?.signature && left.signature === right.signature);
}
function expired(control) { return control.signal?.aborted || Date.now() >= control.deadline; }

/** 只向执行模块提交字节快照，formatter 不能直接写源码。 */
async function applyFormat(pi, event, ctx, entry, cache = new Map(), control = {}) {
  const execution = control.execution ?? defaultExecution;
  const path = inputPath(event);
  const absolutePath = path ? resolvePath(path, ctx) : "";
  const plan = planFormat({
    toolName: event?.toolName, args: { ...event?.input, path: absolutePath }, isError: event?.isError === true,
    exists: (name) => projectDeclares(name, absolutePath, ctx, cache),
  });
  if (!plan.format) {
    entry.skipped += 1;
    entry.last = { tool: event?.toolName, file: path, reason: plan.reason };
    return undefined;
  }
  const before = await snapshotOf(absolutePath, control.signal);
  if (!before.bytes) {
    entry.skipped += 1;
    entry.last = { tool: event.toolName, file: path, reason: before.reason };
    return undefined;
  }
  const receiptTag = resultRecord(event)?.tag;
  if (receiptTag && String(receiptTag).toUpperCase() !== before.tag) {
    entry.skipped += 1;
    entry.last = { tool: event.toolName, file: path, reason: "file changed after the tool result" };
    return { before, snapshot: before, status: "skipped", reason: entry.last.reason, requiresRead: true };
  }
  let outcome;
  let committed;
  try {
    outcome = await execution.renderFormat(pi, plan.formatter, absolutePath, before.bytes, ctx, cache, control);
    if (outcome.ok && !Buffer.isBuffer(outcome.output)) outcome = { ok: false, reason: "formatter returned no complete byte output" };
    if (outcome.ok && outcome.output.length > MAX_FORMAT_BYTES) outcome = { ok: false, reason: "formatter output exceeds 2 MiB" };
    if (outcome.ok && expired(control)) outcome = { ok: false, reason: "formatting cancelled or exceeded the post-processing deadline" };
    if (outcome.ok && !before.bytes.equals(outcome.output)) {
      committed = await execution.commitFormatted(pi, absolutePath, before.bytes, outcome.output, ctx, control);
    } else if (outcome.ok) committed = { ok: true, changed: false };
  } catch (error) {
    outcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  // 取消时仍读取已落盘状态；读失败会移除旧锚点并要求 Read。
  const snapshot = await snapshotOf(absolutePath);
  let status;
  let reason;
  if (!outcome?.ok) {
    status = "failed";
    reason = outcome?.reason ?? "formatting failed";
    entry.failed += 1;
  } else if (!committed?.ok) {
    status = "skipped";
    reason = committed?.reason ?? "protected commit refused the write";
    entry.skipped += 1;
  } else {
    status = "formatted";
    reason = "formatted";
    entry.formatted += 1;
  }
  entry.last = { tool: event.toolName, file: path, reason, oldTag: before.tag, newTag: snapshot.tag };
  return {
    before, snapshot, status, reason, formatterId: plan.formatter.id,
    requiresRead: !snapshot.tag || !sameSnapshot(before, snapshot) || committed?.conflict === true,
  };
}

/** 验证结束后重新检查源码，包含自定义 --fix 命令的修改。 */
async function applyVerify(pi, event, ctx, entry, _content, settings = readPluginSettings(), cache = new Map(), control = {}) {
  const execution = control.execution ?? defaultExecution;
  const path = inputPath(event);
  const absolutePath = path ? resolvePath(path, ctx) : "";
  const plan = planVerify({
    toolName: event?.toolName, args: { ...event?.input, path: absolutePath }, isError: event?.isError === true,
    exists: (name) => projectDeclares(name, absolutePath, ctx, cache), command: settings.verifyCommand,
  });
  if (!plan.verify) {
    entry.verifySkipped += 1;
    entry.lastVerify = { tool: event?.toolName, file: path, reason: plan.reason, skipped: true };
    return undefined;
  }
  let cwd = ctx?.cwd || process.cwd();
  const config = plan.checker.id === "tsc" ? findProjectFile("tsconfig.json", absolutePath, ctx) : null;
  if (plan.checker.id === "tsc" && !config) {
    entry.verifySkipped += 1;
    entry.lastVerify = { tool: event.toolName, file: path, reason: "no tsconfig.json in project", skipped: true };
    return { notice: verifyNotice({ filePath: path, skippedReason: entry.lastVerify.reason }) };
  }
  const before = await identitySnapshot(absolutePath, control.signal);
  let result;
  let output = "";
  try {
    if (plan.checker.error) throw new Error(plan.checker.error);
    if (expired(control)) throw new Error("verification cancelled or exceeded the post-processing deadline");
    const executable = plan.checker.id === "custom" ? { command: plan.checker.command, args: [] } : executableFor(plan.checker.command, absolutePath, ctx, cache);
    const args = [...executable.args, ...plan.checker.args.map((arg) => arg.replaceAll("{file}", absolutePath))];
    if (config) { cwd = dirname(config); args.push("--project", config); }
    result = await execution.runCommand(pi, executable.command, args, ctx, { ...control, cwd, timeout: VERIFY_TIMEOUT_MS, maxOutputBytes: 16384 });
    output = [result.stdout, result.stderr, result.reason].filter((value) => typeof value === "string" && value.trim()).join("\n").trim();
    if (typeof result.code !== "number" && !output) output = "Checker returned no exit code.";
  } catch (error) {
    result = { killed: false };
    output = error instanceof Error ? error.message : String(error);
  }
  const snapshot = await snapshotOf(absolutePath);
  const ok = result.code === 0 && result.killed !== true && !expired(control);
  if (ok) entry.verifyPassed += 1; else entry.verifyFailed += 1;
  const changed = !sameSnapshot(before, snapshot);
  entry.lastVerify = { tool: event.toolName, file: path, checker: plan.checker.id, ok, exitCode: result.code, changed };
  return {
    before, snapshot, requiresRead: changed || !snapshot.tag,
    notice: verifyNotice({ filePath: path, checkerId: plan.checker.id, ok, exitCode: result.code, output, timedOut: result.timedOut || result.killed })
      + (changed ? "\n[format-on-edit] File content changed during verification; the final tag has been refreshed." : ""),
  };
}

export default function formatOnEdit(pi, options = {}) {
  const execution = options.execution ?? defaultExecution;
  const fence = new ReadFence();
  const active = new Map();
  const operations = new Set();

  pi.on("tool_call", async (event, ctx) => {
    const path = inputPath(event);
    if (!path || !["Read", "Edit", "Write"].includes(event?.toolName)) return undefined;
    const key = pathKey(path, ctx);
    const waitUntil = Date.now() + 25000;
    while (active.has(key)) {
      const left = waitUntil - Date.now();
      if (left <= 0) return { block: true, reason: `[format-on-edit] Post-processing is still active for ${path}; retry after it finishes.` };
      let timer;
      try { await Promise.race([active.get(key).promise, new Promise((resolve) => { timer = setTimeout(resolve, left); })]); }
      finally { clearTimeout(timer); }
    }
    if (event.toolName === "Edit") {
      const pending = fence.get(sessionKeyOf(event, ctx), path, ctx);
      if (pending) return { block: true, reason: `[format-on-edit] ${pending.reason}. Read ${path} successfully before the next Edit; a refreshed tag alone does not refresh line numbers.` };
    }
    return undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    const session = sessionKeyOf(event, ctx);
    if (event?.toolName === "Read") {
      await fence.observeRead(session, event, ctx);
      return undefined;
    }
    if (event?.toolName !== "Edit" && event?.toolName !== "Write") return undefined;
    const path = inputPath(event);
    if (!path) return undefined;
    const absolutePath = resolvePath(path, ctx);
    if (event.isError !== true && event.toolName === "Write") fence.clear(session, path, ctx);
    const settings = readPluginSettings();
    if (settings.formatOnEdit !== true && settings.verifyOnEdit !== true) return undefined;
    const entry = statsFor(session);
    entry.considered += 1;
    const data = resultRecord(event);
    if (event.isError === true || data?.deleted === true || data?.movedFrom) {
      if (settings.formatOnEdit === true) { entry.skipped += 1; entry.last = { tool: event.toolName, file: path, reason: event.isError ? "tool call failed" : "file deleted or moved" }; }
      if (settings.verifyOnEdit === true) { entry.verifySkipped += 1; entry.lastVerify = { tool: event.toolName, file: path, skipped: true, reason: entry.last?.reason ?? "file deleted or moved" }; }
      if (data?.deleted || data?.movedFrom) fence.clear(session, path, ctx);
      return undefined;
    }
    const key = pathKey(path, ctx);
    const previous = active.get(key)?.promise;
    const controller = new AbortController();
    let release;
    const done = new Promise((resolve) => { release = resolve; });
    const operation = { session, controller, promise: previous ? previous.then(() => done) : done };
    active.set(key, operation);
    operations.add(operation);
    const control = { execution, signal: controller.signal, deadline: Date.now() + MAX_POSTPROCESS_MS };
    try {
      if (previous) {
        let timer;
        try {
          await Promise.race([previous, new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Post-processing queue deadline exceeded")), Math.max(0, control.deadline - Date.now()));
          })]);
        } finally { clearTimeout(timer); }
      }
      if (controller.signal.aborted) return undefined;
      const cache = new Map();
      const formatted = settings.formatOnEdit === true ? await applyFormat(pi, event, ctx, entry, cache, control) : undefined;
      const verified = settings.verifyOnEdit === true ? await applyVerify(pi, event, ctx, entry, event.content, settings, cache, control) : undefined;
      if (!formatted && !verified) return undefined;
      if (controller.signal.aborted) return undefined;
      const snapshot = verified?.snapshot ?? formatted?.snapshot;
      const receiptTag = resultRecord(event)?.tag;
      const receiptChanged = Boolean(snapshot?.tag && receiptTag && snapshot.tag !== String(receiptTag).toUpperCase());
      const requiresRead = formatted?.requiresRead === true || verified?.requiresRead === true || receiptChanged;
      const reason = requiresRead ? "Post-processing changed the file or could not confirm its final state" : "";
      if (requiresRead) fence.mark(session, path, ctx, reason);
      let out = snapshot ? reconcileResult(event, absolutePath, snapshot, ctx, { requiresRead, reason }) : { content: event.content };
      if (formatted) {
        const notice = formatted.status === "formatted"
          ? formatNotice({ filePath: path, oldTag: formatted.before?.tag, newTag: snapshot?.tag, changedLines: snapshot?.lines === undefined ? undefined : snapshot.lines - formatted.before.lines, formatterId: formatted.formatterId, requiresRead })
          : `\n\n[format-on-edit] skipped formatting ${path}: ${formatted.reason}.${snapshot?.tag ? ` Current file tag: ${snapshot.tag}.` : ""}`;
        out.content = appendNotice(out.content, notice);
        if (entry.last && snapshot) entry.last = { ...entry.last, newTag: snapshot.tag };
      }
      if (verified?.notice) out.content = appendNotice(out.content, verified.notice);
      if (requiresRead) out.content = appendNotice(out.content, `\n[format-on-edit] REQUIRED: Read ${path} before another Edit. Previous line numbers must not be reused.`);
      return out;
    } catch (error) {
      if (controller.signal.aborted) return undefined;
      entry.failed += 1;
      fence.mark(session, path, ctx, "Post-processing ended unexpectedly");
      try { pi.log?.("warn", "format-on-edit post-processing failed", { error: String(error) }); } catch { /* 日志不影响编辑结果。 */ }
      const snapshot = await snapshotOf(absolutePath);
      const out = reconcileResult(event, absolutePath, snapshot, ctx, { requiresRead: true, reason: "post-processing failed" });
      out.content = appendNotice(out.content, `\n[format-on-edit] Post-processing failed: ${String(error)}. Read ${path} before another Edit.`);
      return out;
    } finally {
      release();
      operations.delete(operation);
      if (active.get(key) === operation) active.delete(key);
    }
  });

  pi.on("session_shutdown", (event, ctx) => {
    const session = sessionKeyOf(event, ctx);
    for (const operation of operations) if (operation.session === session) operation.controller.abort();
    fence.shutdown(session);
    stats.delete(session);
  });

  pi.registerTool({
    name: "format_on_edit_status", label: "Format on Edit status",
    description: "Report formatting and verification switches, counters, recent decisions and pending required Reads. Read-only.",
    parameters: { type: "object", properties: {}, required: [] },
    execute(_id, _params, _signal, _onUpdate, ctx) {
      const session = sessionKeyOf(undefined, ctx);
      const entry = statsFor(session);
      const settings = readPluginSettings();
      const enabled = settings.formatOnEdit === true;
      const verifyEnabled = settings.verifyOnEdit === true;
      const pendingReads = fence.count(session);
      const lines = [
        `version: ${PLUGIN_VERSION}`, `formatting: ${enabled}`, `verification: ${verifyEnabled}`,
        `considered: ${entry.considered}, formatted: ${entry.formatted}, skipped: ${entry.skipped}, failed: ${entry.failed}`,
        `verify: passed ${entry.verifyPassed}, failed ${entry.verifyFailed}, skipped ${entry.verifySkipped}`,
        `required Reads pending: ${pendingReads}`,
        entry.last ? `last format: ${entry.last.tool} ${entry.last.file} → ${entry.last.reason}${entry.last.oldTag && entry.last.newTag ? ` (tag ${entry.last.oldTag} → ${entry.last.newTag})` : ""}` : "last format: (nothing yet)",
        entry.lastVerify ? `last verify: ${entry.lastVerify.tool} ${entry.lastVerify.file} → ${entry.lastVerify.skipped ? `skipped: ${entry.lastVerify.reason}` : `${entry.lastVerify.checker} ${entry.lastVerify.ok ? "passed" : `failed${typeof entry.lastVerify.exitCode === "number" ? ` (exit ${entry.lastVerify.exitCode})` : ""}`}`}` : "last verify: (nothing yet)",
      ];
      return { content: [{ type: "text", text: lines.join("\n") }], details: { version: PLUGIN_VERSION, enabled, verifyEnabled, pendingReads, stats: { ...entry } } };
    },
  });
}

export { MAX_POSTPROCESS_MS, applyFormat, applyVerify, countLines, identitySnapshot, isEnabled, isVerifyEnabled, projectDeclares, replaceStaleTag, resolvePath, sessionKeyOf, snapshotOf, statsFor };
