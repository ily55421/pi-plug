/**
 * Learn —— agent extension 入口。
 *
 * **不重复造注入半场**：PI-Desktop 已经原生实现「读文件时带出该子树
 * AGENTS.md」（`runtime.ts:5127 loadPathInstructions`，在 Read/Write/Edit/
 * BrowserPreview 执行前按 `params.path` 重建指令链）。本插件只补宿主没有的
 * 回写半场：把洞见按作用域写进就近那一层的 AGENTS.md。
 *
 * 两个工具：
 *   - `learn_scope`：只读，告诉模型这条洞见该写进哪个文件、以及现有预算占用；
 *   - `learn_append`：真正写入。默认关闭，需要显式开启。
 *
 * 安全：
 *   - 作用域必须在 workspace 内（core.recommendScope 做段级路径消解）；
 *   - 只写宿主认可的四种指令文件；
 *   - 拒绝会话细节、显然事实、超长洞见；
 *   - 不超过单文件上限，也不超过当前目标路径在宿主指令链中的剩余预算。
 *
 * 权限：只有 `agent.extension`。
 *
 * 为什么不要 `fs.read` / `fs.write`：规范原文是「fs.* permissions gate the
 * plugin API, not the process」（04-plugin-security.md）——这里的文件读写走
 * sidecar 内的 node:fs，属于进程能力，那两项权限根本不生效，声明只会误导用户。
 * 真正的保护来自本文件与 core.mjs 里的路径消解、文件名白名单、体积上限与内容校验。
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  INSTRUCTION_NAMES,
  MAX_FILE_BYTES,
  mergeInsight,
  recommendScope,
  summarizeFile,
  validateInsight,
} from "./core.mjs";
import { pluginDataDir, readPluginSettings } from "./settings.mjs";

/** 兜底键。 */
const FALLBACK = "__fallback__";
const GLOBAL_INSTRUCTION_PATH = join(homedir(), ".pi", "agent", "AGENTS.md");
const LOCK_STALE_MS = 60_000;

/** 每次会话的写入计数，供状态排查。 */
const writes = new Map();

function writeLog(key) {
  let entry = writes.get(key);
  if (!entry) {
    entry = { appended: 0, duplicates: 0, rejected: 0, last: null };
    writes.set(key, entry);
  }
  return entry;
}

/** 会话键。 */
function sessionKeyOf(event, ctx) {
  const fromEvent = event && (event.sessionId ?? event.session_id);
  if (typeof fromEvent === "string" && fromEvent) return fromEvent;
  try {
    const fromCtx = ctx?.sessionManager?.getSessionId?.();
    if (typeof fromCtx === "string" && fromCtx) return fromCtx;
  } catch {
    // runner 销毁后不可用。
  }
  return FALLBACK;
}

/**
 * 工作区根。
 *
 * `agent.extension` 的 ctx 没有直接的 workspaceRoot 字段；可用的是
 * `ctx.cwd`（会话工作目录）。这里以 cwd 为根 —— 与宿主
 * `loadInstructionChain(projectPath)` 的 projectPath 语义一致。
 */
function workspaceRootOf(ctx) {
  const cwd = typeof ctx?.cwd === "string" ? ctx.cwd.trim() : "";
  return cwd || "";
}

/** 写入是否被允许。默认关闭 —— 自动改用户的项目文件，没有明确许可不做。 */
function isWriteEnabled() {
  return readPluginSettings().learnAppend === true;
}

/**
 * 写入前的最后一道防线：用 realpath 校验目标不链出 workspace。
 *
 * core.mjs 的段级消解只防词法逃逸（`.`/`..`），防不了符号链接：workspace
 * 里一个指向外部的目录链接，或本身就是符号链接的 AGENTS.md，都能把内容
 * 写到工作区外。宿主读侧有 realpath 防线（project-instructions.ts 的
 * canonicalFile/canonicalRoot），写侧对齐它：
 *   1. 目标目录 realpath 后必须仍在 workspace realpath 之内；
 *   2. 目标文件若已存在，其 realpath 必须等于 realpath(目录)/文件名 ——
 *      不是的话说明目标并非该目录下的普通文件，拒绝替换。
 *
 * 平台路径比较由 node:path.relative 按 Windows/POSIX 规则处理。
 * @returns {{ok: boolean, reason?: string}}
 */
function isFilesystemPathWithin(root, candidate) {
  const relativePath = relative(resolve(root), resolve(candidate));
  return relativePath === "" || (!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`));
}

function sameFilesystemPath(left, right) {
  return relative(resolve(left), resolve(right)) === "";
}

/** 写入前确认目录与已有目标文件均未通过符号链接离开 workspace。 */
function verifyRealScope(root, targetPath) {
  try {
    const realRoot = realpathSync(root);
    const realDir = realpathSync(dirname(targetPath));
    if (!isFilesystemPathWithin(realRoot, realDir)) {
      return { ok: false, reason: "target directory resolves outside the workspace via symlinks" };
    }
    if (existsSync(targetPath)) {
      const realFile = realpathSync(targetPath);
      const expected = join(realDir, basename(targetPath));
      if (!sameFilesystemPath(realFile, expected)) {
        return { ok: false, reason: "instruction file resolves to another path; refusing to replace it" };
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `cannot resolve real path: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 逐层创建目录；每一步 realpath 校验后才继续，避免在外部链接目标下建子目录。 */
function ensureDirectoryWithin(root, targetDirectory) {
  try {
    const rootPath = resolve(root);
    const targetPath = resolve(targetDirectory);
    if (!isFilesystemPathWithin(rootPath, targetPath)) {
      return { ok: false, reason: "target directory is outside the workspace" };
    }
    const realRoot = realpathSync(rootPath);
    let current = rootPath;
    const rest = relative(rootPath, targetPath);
    for (const segment of rest.split(sep).filter(Boolean)) {
      current = join(current, segment);
      try {
        mkdirSync(current);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      if (!statSync(current).isDirectory()) {
        return { ok: false, reason: "target path contains a non-directory component" };
      }
      const realCurrent = realpathSync(current);
      if (!isFilesystemPathWithin(realRoot, realCurrent)) {
        return { ok: false, reason: "target directory resolves outside the workspace via symlinks" };
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `cannot create target directory: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 找到宿主在该目录实际会加载的非空指令文件；无文件时返回默认写入路径。 */
function resolveInstructionFile(directory, root) {
  let firstEmpty;
  let firstReadError;
  for (const name of INSTRUCTION_NAMES) {
    const candidate = join(directory, name);
    try {
      if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
      if (root && !verifyRealScope(root, candidate).ok) continue;
      const content = readFileSync(candidate, "utf8");
      const entry = { path: candidate, name, content };
      if (content.trim()) return entry;
      firstEmpty ??= entry;
    } catch (error) {
      if (!firstReadError && existsSync(candidate)) firstReadError = { path: candidate, name, content: "", readError: error };
    }
  }
  return firstEmpty ?? firstReadError ?? { path: join(directory, "AGENTS.md"), name: "AGENTS.md", content: "" };
}

function instructionDirectories(root, targetDirectory) {
  const rootPath = resolve(root);
  let current = resolve(targetDirectory);
  if (!isFilesystemPathWithin(rootPath, current)) return null;
  const directories = [];
  while (true) {
    directories.unshift(current);
    if (sameFilesystemPath(current, rootPath)) return directories;
    const parent = dirname(current);
    if (sameFilesystemPath(parent, current)) return null;
    current = parent;
  }
}

/** 按宿主的全局指令 + workspace 根到目标目录顺序计算剩余预算。 */
function instructionChainBudget(root, targetDirectory, targetEntry) {
  const directories = instructionDirectories(root, targetDirectory);
  if (!directories) return { ok: false, reason: "target directory is outside the workspace" };

  let remaining = MAX_FILE_BYTES;
  let globalBytes = 0;
  try {
    const globalContent = readFileSync(GLOBAL_INSTRUCTION_PATH, "utf8").trim();
    globalBytes = Buffer.byteLength(globalContent, "utf8");
    remaining = Math.max(0, remaining - globalBytes);
  } catch {
    // 全局文件不存在或不可读时与宿主一致：按空文件继续。
  }

  let bytesBeforeTarget = null;
  let inheritedProjectBytes = 0;
  let targetLoadedBytes = 0;
  const targetFileBytes = Buffer.byteLength(String(targetEntry?.content ?? "").trim(), "utf8");
  for (const directory of directories) {
    const isTarget = sameFilesystemPath(directory, targetDirectory);
    if (isTarget) bytesBeforeTarget = MAX_FILE_BYTES - remaining;
    const entry = isTarget ? targetEntry : resolveInstructionFile(directory, root);
    const content = typeof entry?.content === "string" ? entry.content.trim() : "";
    if (!content) continue;
    const loadedBytes = Math.min(remaining, Buffer.byteLength(content, "utf8"));
    remaining -= loadedBytes;
    if (isTarget) targetLoadedBytes = loadedBytes;
    else inheritedProjectBytes += loadedBytes;
  }

  if (bytesBeforeTarget === null) return { ok: false, reason: "target directory is outside the workspace" };
  const targetAvailableBytes = Math.max(0, MAX_FILE_BYTES - bytesBeforeTarget);
  return {
    ok: true,
    limitBytes: MAX_FILE_BYTES,
    globalBytes,
    inheritedProjectBytes,
    bytesBeforeTarget,
    targetAvailableBytes,
    targetFileBytes,
    targetLoadedBytes,
    availableBytes: Math.max(0, targetAvailableBytes - targetFileBytes),
    truncatedBytes: Math.max(0, targetFileBytes - targetAvailableBytes),
  };
}

function writeLockPathFor(directory) {
  const canonicalDirectory = realpathSync(directory);
  const key = process.platform === "win32" ? canonicalDirectory.toLowerCase() : canonicalDirectory;
  const digest = createHash("sha256").update(key).digest("hex");
  return join(pluginDataDir(), "locks", `${digest}.lock`);
}

function staleLock(lockPath) {
  try {
    const firstStat = statSync(lockPath);
    if (Date.now() - firstStat.mtimeMs < LOCK_STALE_MS) return false;
    const first = JSON.parse(readFileSync(lockPath, "utf8"));
    if (!Number.isSafeInteger(first.pid) || first.pid <= 0 || typeof first.token !== "string") return false;
    try {
      process.kill(first.pid, 0);
      return false;
    } catch (error) {
      if (error?.code !== "ESRCH") return false;
    }
    const second = JSON.parse(readFileSync(lockPath, "utf8"));
    const secondStat = statSync(lockPath);
    if (first.token !== second.token || firstStat.mtimeMs !== secondStat.mtimeMs) return false;
    rmSync(lockPath);
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

/** 用排他创建实现跨 sidecar 目录锁；锁冲突时快速返回，避免静默覆盖。 */
function acquireWriteLock(directory) {
  let lockPath;
  try {
    lockPath = writeLockPathFor(directory);
    mkdirSync(dirname(lockPath), { recursive: true });
  } catch (error) {
    return { ok: false, reason: `cannot prepare write lock: ${error instanceof Error ? error.message : String(error)}` };
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let descriptor;
    let created = false;
    const token = randomUUID();
    try {
      descriptor = openSync(lockPath, "wx", 0o600);
      created = true;
      writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), "utf8");
      closeSync(descriptor);
      return { ok: true, path: lockPath, token };
    } catch (error) {
      if (descriptor !== undefined) {
        try { closeSync(descriptor); } catch {}
      }
      if (created) {
        try { rmSync(lockPath, { force: true }); } catch {}
      }
      if (error?.code === "EEXIST") {
        if (staleLock(lockPath)) continue;
        return { ok: false, busy: true };
      }
      return { ok: false, reason: `cannot acquire write lock: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return { ok: false, busy: true };
}

function releaseWriteLock(lock) {
  if (!lock?.path || !lock?.token) return;
  try {
    const current = JSON.parse(readFileSync(lock.path, "utf8"));
    if (current.token === lock.token) rmSync(lock.path);
  } catch {
    // 锁已被清理时无需额外处理。
  }
}

/** 同目录临时文件 + rename，避免进程中断时把原指令文件截成半份。 */
function writeFileAtomically(targetPath, content) {
  const directory = realpathSync(dirname(targetPath));
  const canonicalTarget = join(directory, basename(targetPath));
  const temporaryPath = join(directory, `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  const mode = existsSync(canonicalTarget) ? statSync(canonicalTarget).mode & 0o777 : 0o666;
  let descriptor;
  try {
    descriptor = openSync(temporaryPath, "wx", mode);
    writeFileSync(descriptor, content, "utf8");
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, canonicalTarget);
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch {}
    }
    rmSync(temporaryPath, { force: true });
  }
}

/** 相对 workspace 的展示路径。 */
function displayPath(absolutePath, root) {
  let normalizedRoot = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedPath = String(absolutePath).replace(/\\/g, "/");
  if (/^[A-Za-z]:$/.test(normalizedRoot)) normalizedRoot += "/";
  const windowsPath = /^[A-Za-z]:\//.test(normalizedRoot) && /^[A-Za-z]:\//.test(normalizedPath);
  const comparedRoot = windowsPath ? normalizedRoot.toLowerCase() : normalizedRoot;
  const comparedPath = windowsPath ? normalizedPath.toLowerCase() : normalizedPath;
  if (comparedPath === comparedRoot) return ".";
  const prefix = comparedRoot.endsWith("/") ? comparedRoot : `${comparedRoot}/`;
  return comparedPath.startsWith(prefix)
    ? normalizedPath.slice(prefix.length)
    : normalizedPath;
}

function appendInsight(root, scope, insight, log) {
  const reject = (reason) => {
    log.rejected += 1;
    log.last = { reason };
    return failure(reason, log);
  };
  const duplicate = (target, existing, chainBudget) => {
    log.duplicates += 1;
    log.last = { file: displayPath(target.path, root), reason: "duplicate" };
    const summary = summarizeFile(existing);
    return {
      content: [{ type: "text", text: `Already present in ${displayPath(target.path, root)}; nothing written. That file is ${summary.bytes} bytes (${summary.budgetPercent}% of the per-file cap); ${chainBudget.availableBytes} bytes remain in the instruction chain.` }],
      details: { ok: true, duplicate: true, target: displayPath(target.path, root), summary, chainBudget, log: { ...log } },
    };
  };

  let target = resolveInstructionFile(scope.directory, root);
  if (target.readError) {
    return reject(`cannot read ${displayPath(target.path, root)}: ${target.readError instanceof Error ? target.readError.message : String(target.readError)}`);
  }
  let existing = target.content ?? "";
  let chainBudget = instructionChainBudget(root, scope.directory, target);
  if (!chainBudget.ok) return reject(chainBudget.reason);
  let merged = mergeInsight(existing, insight, chainBudget.targetAvailableBytes);
  if (!merged.ok) return reject(merged.reason);
  if (merged.duplicate) return duplicate(target, existing, chainBudget);

  const directoryCheck = ensureDirectoryWithin(root, scope.directory);
  if (!directoryCheck.ok) return reject(directoryCheck.reason);
  const lock = acquireWriteLock(realpathSync(scope.directory));
  if (!lock.ok) {
    return reject(lock.busy
      ? "another learn_append is writing this instruction directory; retry the request"
      : lock.reason);
  }

  try {
    target = resolveInstructionFile(scope.directory, root);
    if (target.readError) {
      return reject(`cannot read ${displayPath(target.path, root)}: ${target.readError instanceof Error ? target.readError.message : String(target.readError)}`);
    }
    existing = target.content ?? "";
    chainBudget = instructionChainBudget(root, scope.directory, target);
    if (!chainBudget.ok) return reject(chainBudget.reason);
    merged = mergeInsight(existing, insight, chainBudget.targetAvailableBytes);
    if (!merged.ok) return reject(merged.reason);
    if (merged.duplicate) return duplicate(target, existing, chainBudget);

    const targetDirectoryCheck = ensureDirectoryWithin(root, dirname(target.path));
    if (!targetDirectoryCheck.ok) return reject(targetDirectoryCheck.reason);
    const realCheck = verifyRealScope(root, target.path);
    if (!realCheck.ok) return reject(realCheck.reason);
    const realDirectory = realpathSync(dirname(target.path));
    const canonicalTarget = join(realDirectory, basename(target.path));
    const canonicalCheck = verifyRealScope(root, canonicalTarget);
    if (!canonicalCheck.ok) return reject(canonicalCheck.reason);
    writeFileAtomically(canonicalTarget, merged.content);

    log.appended += 1;
    log.last = { file: displayPath(target.path, root), reason: "appended" };
    const summary = summarizeFile(merged.content);
    const shown = displayPath(target.path, root);
    const afterBudget = instructionChainBudget(root, scope.directory, { ...target, content: merged.content });
    const reportedBudget = afterBudget.ok ? afterBudget : chainBudget;
    return {
      content: [{ type: "text", text: [
        `Appended to ${shown}.`,
        `That file is now ${summary.bytes} bytes (${summary.budgetPercent}% of the per-file cap), ${summary.learnedItems} learned item(s).`,
        `${reportedBudget.availableBytes} bytes remain for this file in the host instruction chain.`,
        "The change takes effect on the next tool call that touches this directory — the host rebuilds the instruction chain per path.",
      ].join("\n") }],
      details: { ok: true, added: true, target: shown, summary, chainBudget: reportedBudget, log: { ...log } },
    };
  } catch (error) {
    return reject(`cannot write ${displayPath(target.path, root)}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    releaseWriteLock(lock);
  }
}

export default function learn(pi) {
  /**
   * 只读：这条洞见该写进哪一层，以及那一层现在的预算占用。
   * 让模型先看清落点再决定要不要写，也便于用户审阅。
   */
  pi.registerTool({
    name: "learn_scope",
    label: "Learn: where does this belong",
    description:
      "Recommend which AGENTS.md a durable project insight belongs in, given the file or directory it relates to, " +
      "and report that file's current size and budget. Read-only. Rules are scoped per directory: place an insight " +
      "as close to the relevant code as possible. Use this before learn_append so the insight lands in the right layer " +
      "rather than the workspace root.",
    parameters: {
      type: "object",
      properties: {
        file: { type: "string", description: "A file the insight relates to (absolute or workspace-relative)." },
        directory: { type: "string", description: "Or a directory, when the insight is not about one file." },
      },
      required: [],
    },
    execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const root = workspaceRootOf(ctx);
      if (!root) return failure("no workspace root available in this session");

      const scope = recommendScope({
        workspaceRoot: root,
        file: typeof params?.file === "string" ? params.file : undefined,
        directory: typeof params?.directory === "string" ? params.directory : undefined,
      });
      if (!scope.ok) return failure(scope.reason);

      const target = resolveInstructionFile(scope.directory, root);
      if (target.readError) {
        return failure(`cannot read ${displayPath(target.path, root)}: ${target.readError instanceof Error ? target.readError.message : String(target.readError)}`);
      }
      const content = target.content ?? "";
      const summary = summarizeFile(content);
      const chainBudget = instructionChainBudget(root, scope.directory, target);
      if (!chainBudget.ok) return failure(chainBudget.reason);
      const lines = [
        `Write this insight into: ${displayPath(target.path, root)}`,
        `That file currently: ${summary.bytes} bytes, ${summary.lines} lines, ${summary.learnedItems} learned item(s), ${summary.budgetPercent}% of the 32 KiB per-file cap.`,
        `Instruction-chain budget before this file: ${chainBudget.targetAvailableBytes} bytes; current content uses ${chainBudget.targetFileBytes} bytes; ${chainBudget.availableBytes} bytes remain.`,
        chainBudget.truncatedBytes > 0
          ? `The host currently truncates this file by ${chainBudget.truncatedBytes} bytes because earlier instructions use the remaining budget.`
          : summary.learnedItems >= 15
            ? "It already carries many learned items; consider whether the insight belongs in a deeper directory instead."
            : "Nested files take the last word for the files beneath them, so the deepest relevant directory is usually right.",
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { ok: true, target: displayPath(target.path, root), relative: scope.relative, summary, chainBudget },
      };
    },
  });

  /**
   * 写入。默认关闭。
   */
  pi.registerTool({
    name: "learn_append",
    label: "Learn: append to AGENTS.md",
    description:
      "Append one durable project insight to the AGENTS.md closest to the given file or directory. " +
      "The insight must be durable project knowledge: hidden relationships, non-obvious configuration, debugging " +
      "breakthroughs, constraints, commands missing from the README. It must NOT be session-specific (ids, timestamps, " +
      "who asked what), obvious framework facts, or longer than a few lines. Exact duplicates are skipped. " +
      "Disabled unless explicitly enabled.",
    parameters: {
      type: "object",
      properties: {
        insight: { type: "string", description: "The durable insight, 1-3 lines, imperative." },
        file: { type: "string", description: "A file it relates to; decides the directory." },
        directory: { type: "string", description: "Or a directory." },
      },
      required: ["insight"],
    },
    execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const key = sessionKeyOf(undefined, ctx);
      const log = writeLog(key);

      if (!isWriteEnabled()) {
        return failure(
          "learn_append is disabled. Writing to AGENTS.md changes every future session's system prompt, so it must be enabled explicitly (plugin setting learnAppend). learn_scope still works and shows where the insight would go.",
          log,
        );
      }

      const root = workspaceRootOf(ctx);
      if (!root) return failure("no workspace root available in this session", log);

      const verdict = validateInsight(params?.insight);
      if (!verdict.ok) {
        log.rejected += 1;
        log.last = { reason: verdict.reason };
        return failure(verdict.reason, log);
      }

      const scope = recommendScope({
        workspaceRoot: root,
        file: typeof params?.file === "string" ? params.file : undefined,
        directory: typeof params?.directory === "string" ? params.directory : undefined,
      });
      if (!scope.ok) {
        log.rejected += 1;
        log.last = { reason: scope.reason };
        return failure(scope.reason, log);
      }

      return appendInsight(root, scope, verdict.insight, log);
    },
  });

  /** 会话结束清理计数。 */
  pi.on("session_shutdown", (event, ctx) => {
    writes.delete(sessionKeyOf(event, ctx));
    return undefined;
  });
}

/** 统一的失败返回：既给模型看，也给 details 结构化数据。 */
function failure(reason, log) {
  return {
    content: [{ type: "text", text: `learn: ${reason}` }],
    details: { ok: false, reason, log: log ? { ...log } : null },
  };
}

/* 便于测试直接引用。 */
export { displayPath, isWriteEnabled, resolveInstructionFile, sessionKeyOf, workspaceRootOf, writeLockPathFor, writeLog };
