import { spawn } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { executableFor } from "./project.mjs";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const WORKER = fileURLToPath(new URL("./worker.ps1", import.meta.url));
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

// 独立于宿主 exec 的兜底：即使 exec 永不 settle，调用方也会按期返回。
function scopeFor(options, defaultTimeout) {
  const timeout = Number.isFinite(options.timeout) ? Math.max(1, options.timeout) : defaultTimeout;
  const deadline = Math.min(Date.now() + timeout, Number.isFinite(options.deadline) ? options.deadline : Infinity);
  const controller = new AbortController();
  const listeners = new Set();
  let stopped = false;
  let timedOut = false;
  let reason;
  let lease;
  let settle;
  const interrupted = new Promise((done) => { settle = done; });
  function stop(expired) {
    if (stopped) return;
    stopped = true;
    timedOut = expired;
    reason = expired ? "Command timed out (deadline exceeded)" : "Command aborted";
    if (lease) { try { unlinkSync(lease); } catch {} }
    controller.abort();
    for (const listener of listeners) listener();
    settle({ killed: true, timedOut, reason, stdout: "", stderr: "" });
  }
  const onAbort = () => stop(false);
  const timer = setTimeout(() => stop(true), Math.max(0, deadline - Date.now()));
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) stop(false);
  else if (Date.now() >= deadline) stop(true);
  return {
    deadline, controller, interrupted,
    get stopped() { return stopped; },
    get timedOut() { return timedOut; },
    get reason() { return reason; },
    check() {
      if (!stopped && Date.now() >= deadline) stop(true);
      return !stopped;
    },
    setLease(path) {
      lease = path;
      if (stopped) { try { unlinkSync(lease); } catch {} }
    },
    onStop(fn) { listeners.add(fn); if (stopped) fn(); },
    dispose() {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (lease) { try { unlinkSync(lease); } catch {} }
    },
  };
}

function limitFor(options) {
  return Number.isFinite(options.maxOutputBytes)
    ? Math.max(1, Math.min(MAX_OUTPUT_BYTES, Math.floor(options.maxOutputBytes)))
    : MAX_OUTPUT_BYTES;
}

async function temporaryDirectory(ctx) {
  const root = process.env.PI_SCRATCH_DIR || join(ctx?.cwd || process.cwd(), "Temp", "format-on-edit");
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, "foe-"));
}

async function cleanup(path) {
  if (!path) return;
  // worker 关闭继承句柄可能稍晚于宿主取消；删除 lease 已先阻止它继续执行。
  try { await rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 }); } catch {}
}

function windowsExecutable(command, cwd) {
  if (/\.(?:cmd|bat)$/i.test(command)) throw new Error("Windows .cmd/.bat launchers are not supported; use a native executable or a local JS entry");
  const explicit = isAbsolute(command) || /[\\/]/.test(command);
  const candidates = explicit ? [resolve(cwd, command)] : [cwd, ...(process.env.PATH || "").split(delimiter)].filter(Boolean).map((dir) => join(dir, command));
  for (const candidate of candidates) {
    for (const path of extname(candidate) ? [candidate] : [`${candidate}.exe`, `${candidate}.com`]) {
      if (existsSync(path)) return path;
    }
  }
  throw new Error(`Executable not found: ${command}`);
}

async function invokeWorker(pi, ctx, options, prepare) {
  const scope = scopeFor(options, 12000);
  let directory;
  const operation = (async () => {
    if (!scope.check()) return {};
    directory = await temporaryDirectory(ctx);
    const lease = join(directory, "lease");
    await writeFile(lease, "active");
    scope.setLease(lease);
    if (!scope.check()) return {};
    const request = await prepare(directory, scope);
    if (!scope.check()) return {};
    Object.assign(request, { lease, deadline: scope.deadline, parentPid: process.pid });
    const requestPath = join(directory, "request.json");
    const resultPath = join(directory, "result.json");
    request.result = resultPath;
    await writeFile(requestPath, JSON.stringify(request), "utf8");
    if (!scope.check()) return {};
    const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const hostResult = await pi.exec(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", WORKER, "-RequestPath", requestPath], {
      cwd: options.cwd || ctx?.cwd || process.cwd(),
      timeout: Math.max(1, scope.deadline - Date.now()),
      signal: scope.controller.signal,
      env: { ...process.env, TEMP: directory, TMP: directory },
      maxBuffer: 64 * 1024,
    });
    if (!scope.check()) return {};
    if (hostResult?.killed) return { killed: true, timedOut: true, reason: "Worker was killed or timed out", stdout: "", stderr: "" };
    if (hostResult?.code !== 0) throw new Error(hostResult?.stderr || `Worker failed (${hostResult?.code ?? "no exit code"})`);
    const result = JSON.parse(await readFile(resultPath, "utf8"));
    if (!scope.check()) return {};
    if (request.mode === "run") {
      result.stdout = "";
      result.stderr = "";
      if (!result.killed && Number.isInteger(result.code)) {
        const [outStat, errStat] = await Promise.all([stat(request.stdout), stat(request.stderr)]);
        if (outStat.size + errStat.size > request.maxOutputBytes) return { killed: true, reason: "Output limit exceeded", stdout: "", stderr: "" };
        const [out, err] = await Promise.all([readFile(request.stdout), readFile(request.stderr)]);
        if (out.length + err.length > request.maxOutputBytes) return { killed: true, reason: "Output limit exceeded", stdout: "", stderr: "" };
        result.stdout = out.toString("utf8");
        result.stderr = err.toString("utf8");
      }
      if (result.code === null) delete result.code;
    }
    return scope.check() ? result : {};
  })().catch((error) => ({ ok: false, killed: false, stdout: "", stderr: "", reason: message(error) }))
    .finally(() => scope.stopped ? cleanup(directory) : undefined);
  try {
    const result = await Promise.race([operation, scope.interrupted]);
    if (!scope.check()) return { ok: false, killed: true, stdout: "", stderr: "", timedOut: scope.timedOut, reason: scope.reason };
    return result;
  } finally {
    scope.dispose();
    // 已撤销的 lease 必须保持不存在；即使宿主延迟启动 worker，它也不能启动命令/提交。
    await cleanup(directory);
  }
}

async function runPosix(command, args, ctx, options) {
  const scope = scopeFor(options, 12000);
  const limit = limitFor(options);
  let child;
  let killTimer;
  const operation = new Promise((done) => {
    let settled = false;
    let failure;
    let bytes = 0;
    const out = [];
    const err = [];
    function killGroup() {
      if (!child?.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }
    function finish(code) {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      killGroup();
      done(failure ? { killed: true, stdout: "", stderr: "", ...failure } : {
        ...(Number.isInteger(code) ? { code } : {}), killed: false,
        stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"),
      });
    }
    function fail(reason, timedOut = false) {
      failure ||= { reason, timedOut };
      killGroup();
      killTimer ||= setTimeout(() => finish(), 150);
    }
    scope.onStop(() => fail(scope.reason, scope.timedOut));
    if (!scope.check()) return finish();
    try {
      child = spawn(command, args, { cwd: options.cwd || ctx?.cwd || process.cwd(), detached: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
      const collect = (chunks) => (chunk) => {
        bytes += chunk.length;
        if (bytes > limit) fail("Output limit exceeded");
        else if (!failure) chunks.push(chunk);
      };
      child.stdout.on("data", collect(out));
      child.stderr.on("data", collect(err));
      child.stdin.on("error", () => {});
      child.on("error", (error) => { failure = { reason: message(error) }; finish(); });
      child.on("exit", () => killGroup());
      child.on("close", (code) => finish(code));
      child.stdin.end(options.input || Buffer.alloc(0));
    } catch (error) {
      failure = { reason: message(error) };
      finish();
    }
  });
  try {
    const result = await Promise.race([operation, scope.interrupted]);
    if (!scope.check()) return { killed: true, timedOut: scope.timedOut, reason: scope.reason, stdout: "", stderr: "" };
    return result;
  } finally { scope.dispose(); }
}

/** 无 shell 的进程执行；失败或取消绝不会触发提交。 */
async function runCommand(pi, command, args, ctx, options = {}) {
  if (typeof command !== "string" || !command || !Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0")) || command.includes("\0")) {
    return { stdout: "", stderr: "", killed: false, reason: "Invalid executable or argument" };
  }
  if (process.platform !== "win32") return runPosix(command, args, ctx, options);
  const result = await invokeWorker(pi, ctx, options, async (directory) => {
    const cwd = resolve(options.cwd || ctx?.cwd || process.cwd());
    const input = join(directory, "stdin");
    await writeFile(input, options.input || Buffer.alloc(0));
    return { mode: "run", command: windowsExecutable(command, cwd), args, cwd, input,
      stdout: join(directory, "stdout"), stderr: join(directory, "stderr"), maxOutputBytes: limitFor(options) };
  });
  return {
    ...(Number.isInteger(result.code) ? { code: result.code } : {}),
    stdout: result.stdout || "", stderr: result.stderr || "", killed: result.killed === true,
    ...(typeof result.timedOut === "boolean" ? { timedOut: result.timedOut } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

/** formatter 只能读取 stdin、写 stdout，源码路径仅用于解析器/配置识别。 */
async function renderFormat(pi, formatter, absolutePath, beforeBuffer, ctx, cache = new Map(), options = {}) {
  try {
    const before = Buffer.from(beforeBuffer);
    const hasBom = before.subarray(0, 3).equals(BOM);
    const text = decoder.decode(hasBom ? before.subarray(3) : before);
    const crlf = text.includes("\r\n");
    if (/\r(?!\n)/.test(text) || (crlf && /(?<!\r)\n/.test(text))) return { ok: false, reason: "Mixed or unsupported source newline style" };
    const id = typeof formatter === "string" ? formatter : formatter?.id;
    const formatArgs = {
      prettier: ["--stdin-filepath", absolutePath],
      biome: ["format", `--stdin-file-path=${absolutePath}`],
      ruff: ["format", "--stdin-filename", absolutePath, "-"],
      gofmt: [],
      rustfmt: ["--edition", "2021", "--emit", "stdout"],
      shfmt: ["-filename", absolutePath],
    }[id];
    if (!formatArgs) return { ok: false, reason: `Unsupported formatter: ${id}` };
    const executable = executableFor(id, absolutePath, ctx, cache);
    const result = await runCommand(pi, executable.command, [...executable.args, ...formatArgs], ctx, {
      ...options, timeout: 8000, input: Buffer.from(text, "utf8"), maxOutputBytes: MAX_OUTPUT_BYTES,
    });
    if (result.killed || result.code !== 0 || result.reason) return {
      ok: false, ...(result.timedOut ? { timedOut: true } : {}),
      reason: result.reason || result.stderr.trim() || (result.code === undefined ? "Formatter returned no exit code" : `Formatter exited with code ${result.code}`),
    };
    if (options.signal?.aborted || (Number.isFinite(options.deadline) && Date.now() >= options.deadline)) return { ok: false, timedOut: !options.signal?.aborted, reason: "Formatting cancelled or deadline exceeded" };
    let formatted = decoder.decode(Buffer.from(result.stdout, "utf8")).replace(/^\uFEFF/, "").replace(/\r\n|\r/g, "\n");
    if (crlf) formatted = formatted.replace(/\n/g, "\r\n");
    const output = Buffer.from(`${hasBom ? "\uFEFF" : ""}${formatted}`, "utf8");
    if (output.length > MAX_OUTPUT_BYTES) return { ok: false, reason: "Output limit exceeded after restoring newline style" };
    return { ok: true, output };
  } catch (error) { return { ok: false, reason: message(error) }; }
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Windows 原地、持锁 compare-and-write；不具备同等保护的平台明确拒绝。 */
async function commitFormatted(pi, absolutePath, beforeBuffer, afterBuffer, ctx, options = {}) {
  if (options.signal?.aborted || (Number.isFinite(options.deadline) && Date.now() >= options.deadline)) return { ok: false, reason: "Commit cancelled or deadline exceeded" };
  const before = Buffer.from(beforeBuffer);
  const after = Buffer.from(afterBuffer);
  if (before.equals(after)) return { ok: true, changed: false };
  if (process.platform !== "win32") return { ok: false, reason: "Atomic compare-and-write with an OS write exclusion is only supported on Windows" };
  const result = await invokeWorker(pi, ctx, options, async (directory) => {
    const path = resolve(absolutePath);
    const initial = await lstat(path, { bigint: true });
    if (!initial.isFile() || initial.isSymbolicLink()) throw new Error("Commit refuses symlinks or non-regular source files");
    // 拒绝祖先目录 junction/symlink，避免 stat 与打开之间跟随不同路径。
    let current = dirname(path);
    for (;;) {
      if ((await lstat(current)).isSymbolicLink()) throw new Error("Commit refuses symlink/reparse ancestors");
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const canonical = await realpath(path);
    if (resolve(canonical).toLowerCase() !== path.toLowerCase()) throw new Error("Source resolves through a different path");
    const latest = await lstat(path, { bigint: true });
    if (!sameIdentity(initial, latest)) throw new Error("Source identity changed while inspecting it");
    const beforePath = join(directory, "before");
    const afterPath = join(directory, "after");
    await Promise.all([writeFile(beforePath, before), writeFile(afterPath, after)]);
    return { mode: "commit", path, before: beforePath, after: afterPath, device: String(initial.dev), inode: String(initial.ino), maxOutputBytes: MAX_OUTPUT_BYTES };
  });
  return { ok: result.ok === true, ...(result.conflict ? { conflict: true } : {}), ...(typeof result.changed === "boolean" ? { changed: result.changed } : {}), ...(result.reason ? { reason: result.reason } : {}) };
}

export { renderFormat, commitFormatted, runCommand };
