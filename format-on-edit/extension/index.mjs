/**
 * Format on Edit —— agent extension 入口。
 *
 * 接线：`tool_result` 钩子（宿主在 `afterToolCall` 触发，可替换 content）。
 * 在 `Edit` / `Write` 成功之后，按扩展名跑 formatter，然后**必须**把新的
 * 4-hex tag 回传给模型 —— 否则文件内容变了、tag 没变，模型下一次 Edit
 * 会直接 EDIT_PARSE_FAILED。
 *
 * 权限：只需要 `agent.extension`。因为 `exec` 跑在 sidecar 且带会话 cwd，
 * 不需要 `fs.*` 或进程权限。
 *
 * 已核实的宿主契约：
 *   - runtime.ts:2049 `tool_result` 事件含 { toolName, toolCallId, input, content, details, isError }
 *   - runner.ts `exec` 在 sidecar 里、以会话 cwd 运行（spec 16 §7.5）
 *   - tag 算法见 crates/host-core/src/tools/hashline/tag.rs:93-123
 *
 * 三个刻意的保守选择：
 *   1. 默认**关闭**：需要显式 `pluginSettings.formatOnEdit === true`。
 *   2. 任何一步失败都退回**原结果**，绝不因为格式化把一次成功的编辑变成失败。
 *   3. 自带 8 秒超时（宿主的结果型事件 30 秒就放弃），超时即放弃并说明。
 */

import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, dirname as pathDirname } from "node:path";
import { executableFor, findProjectFile, projectDeclares } from "./project.mjs";

import {
  FORMAT_TIMEOUT_MS,
  MAX_FORMAT_BYTES,
  VERIFY_TIMEOUT_MS,
  formatNotice,
  planFormat,
  planVerify,
  tagOf,
  verifyNotice,
} from "./core.mjs";
import { readPluginSettings } from "./settings.mjs";

/** 兜底键。 */
const FALLBACK = "__fallback__";

/** 每个会话的统计，供状态工具使用。 */
const stats = new Map();

function statsFor(key) {
  let entry = stats.get(key);
  if (!entry) {
    entry = { considered: 0, formatted: 0, skipped: 0, failed: 0, verifySkipped: 0, verifyPassed: 0, verifyFailed: 0, last: null, lastVerify: null };
    stats.set(key, entry);
  }
  return entry;
}

/** 会话键：ctx 上没有 sessionId，只能经 sessionManager 拿。 */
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
 * 是否启用。默认关闭 —— 自动改写用户文件这件事，没有明确许可就不做。
 * 设置来自 settings.mjs（读宿主的 plugins/data/<id>/settings.json）。
 */
function isEnabled() {
  return readPluginSettings().formatOnEdit === true;
}

/** 是否启用验证。同样默认关闭：项目级 checker 可能很慢。 */
function isVerifyEnabled() {
  return readPluginSettings().verifyOnEdit === true;
}

/** 相对路径以会话 cwd 为基准。 */
function resolvePath(filePath, ctx) {
  const raw = String(filePath ?? "");
  if (isAbsolute(raw)) return resolve(raw);
  const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
  return resolve(cwd, raw);
}

/**
 * 跑 formatter。
 *
 * `exec` 是工厂入参 `pi` 上的成员（runner.ts:923），**不在事件 ctx 上** ——
 * tool_result 事件的 ctx 来自 createContext（runner.ts:713-739），没有 exec。
 * 宿主实现（runner.ts:635-671）以会话 cwd 无 shell spawn，结果形状是
 * `{ stdout, stderr, code, killed }`；options.timeout 到点会 SIGTERM 子进程，
 * 因此不会在 formatter 还在写盘时就去重读文件。
 *
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function runFormatter(pi, formatter, absolutePath, ctx, cache) {
  try {
    const executable = executableFor(formatter.command, absolutePath, ctx, cache);
    const argv = [...executable.args, ...formatter.args, absolutePath];
    const result = await pi.exec(executable.command, argv, { timeout: FORMAT_TIMEOUT_MS, cwd: pathDirname(absolutePath), maxBuffer: 4096 });
    const code = typeof result?.code === "number" ? result.code : undefined;
    if (code !== 0 || result?.killed === true) {
      const stderr = typeof result?.stderr === "string" ? result.stderr.trim().slice(0, 300) : "";
      const why = result?.killed === true ? "timed out (SIGTERM)" : code === undefined ? "returned no exit code" : `exited ${code}`;
      return { ok: false, reason: `${formatter.id} ${why}${stderr ? `: ${stderr}` : ""}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `${formatter.id} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 把工具结果文本里残留的旧 tag 换成新 tag。
 *
 * 宿主 Edit/Write 的结果里带 `[path#TAG]` 头，那个 tag 是「格式化前」算的。
 * 只追加说明的话，模型会同时看到结构化头里的旧 tag 和说明里的新 tag，而
 * 模型大多直接信头里的值 —— 旧 tag 残留是每次格式化都会发生的高概率失效。
 * 只替换行首的目标文件头，不改正文或其他同 tag 文件的头。
 */
function replaceStaleTag(content, oldTag, newTag, filePath, ctx) {
  if (!Array.isArray(content) || !oldTag || !newTag || oldTag === newTag) return content;
  const pattern = /^\[([^\r\n]+)#([0-9a-f]{4})\]/gim;
  return content.map((part) => {
    if (!part || part.type !== "text" || typeof part.text !== "string") return part;
    const next = part.text.replace(pattern, (header, path, tag) => {
      if (tag.toUpperCase() !== oldTag.toUpperCase()) return header;
      if (filePath && relative(resolvePath(path, ctx), resolvePath(filePath, ctx)) !== "") return header;
      return `[${path}#${newTag}]`;
    });
    return next === part.text ? part : { ...part, text: next };
  });
}

/** 把说明追加到工具结果的文本内容上。 */
function appendNotice(content, notice) {
  if (!Array.isArray(content)) return content;
  const index = content.findIndex((part) => part && part.type === "text" && typeof part.text === "string");
  if (index === -1) {
    return [...content, { type: "text", text: notice }];
  }
  const next = content.slice();
  next[index] = { ...next[index], text: `${next[index].text}${notice}` };
  return next;
}

/* ------------------------------------------------------- 格式化：单独一步 */

/**
 * 跑格式化并按需回传新 tag。
 *
 * 返回**新的 content**，或 `undefined` 表示「这次不改结果」。
 * 抽成独立函数是为了让验证与格式化互不牵连：一个没开、一个没匹配上，
 * 都不该让另一个失效（v0.3.0 的核心重构）。
 */
async function applyFormat(pi, event, ctx, entry, cache = new Map()) {
  const toolName = event?.toolName;
  const input = event?.input;
  const filePath = typeof input?.path === "string" && input.path ? input.path : input?.file_path;
  const args = { ...input, path: typeof filePath === "string" && filePath ? resolvePath(filePath, ctx) : "" };
  const isError = event?.isError === true;

  // 先用闸门判一次（不含 exists）：判断「是不是写文件 + 有没有 formatter」。
  const preliminary = planFormat({ toolName, args, isError, exists: () => true });

  if (!preliminary.format) {
    if (toolName === "Edit" || toolName === "Write") entry.skipped += 1;
    entry.last = { tool: toolName, file: preliminary.filePath, reason: preliminary.reason };
    return undefined;
  }

  const absolutePath = resolvePath(preliminary.filePath, ctx);
  const plan = planFormat({
    toolName,
    args: { ...args, path: absolutePath },
    isError,
    exists: (name) => projectDeclares(name, absolutePath, ctx, cache),
  });
  if (!plan.format) {
    entry.skipped += 1;
    entry.last = { tool: toolName, file: preliminary.filePath, reason: plan.reason };
    return undefined;
  }

  // 先 stat 限制体积，避免为不应处理的大文件分配完整 Buffer。
  let before;
  try {
    if (statSync(absolutePath).size > MAX_FORMAT_BYTES) {
      entry.skipped += 1;
      entry.last = { tool: toolName, file: preliminary.filePath, reason: "file too large" };
      return undefined;
    }
    before = await readFile(absolutePath);
    if (before.byteLength > MAX_FORMAT_BYTES) {
      entry.skipped += 1;
      entry.last = { tool: toolName, file: preliminary.filePath, reason: "file too large" };
      return undefined;
    }
  } catch (error) {
    entry.skipped += 1;
    entry.last = {
      tool: toolName,
      file: preliminary.filePath,
      reason: `cannot read: ${error instanceof Error ? error.message : String(error)}`,
    };
    return undefined;
  }

  const oldTag = tagOf(before);
  const outcome = await runFormatter(pi, plan.formatter, absolutePath, ctx, cache);
  if (!outcome.ok) entry.failed += 1;
  else entry.formatted += 1;
  entry.last = { tool: toolName, file: filePath, reason: outcome.ok ? "formatted" : outcome.reason };

  // 失败也可能已经写盘；必须重读，不能继续把旧 tag 当作当前 tag。
  let after;
  try {
    after = await readFile(absolutePath);
  } catch {
    return appendNotice(event.content, `\n\n[format-on-edit] ${outcome.ok ? "formatted" : "skipped formatting"} ${filePath}${outcome.reason ? `: ${outcome.reason}` : ""}. Cannot read the final file; re-read it before the next Edit.`);
  }
  const unchanged = before.equals(after);
  const newTag = unchanged ? oldTag : tagOf(after);
  entry.last = { ...entry.last, oldTag, newTag };
  const updatedContent = replaceStaleTag(event.content, oldTag, newTag, absolutePath, ctx);
  if (!outcome.ok) {
    return appendNotice(updatedContent, `\n\n[format-on-edit] skipped formatting ${filePath}: ${outcome.reason}. Current file tag: ${newTag}.${unchanged ? "" : " File changed before failure; re-read it for exact line numbers."}`);
  }
  const changedLines = unchanged ? 0 : countLines(after.toString("utf8")) - countLines(before.toString("utf8"));
  return appendNotice(
    updatedContent,
    formatNotice({
      filePath: preliminary.filePath,
      oldTag,
      newTag,
      changedLines,
      formatterId: plan.formatter.id,
    }),
  );
}

/* --------------------------------------------------------- 验证：单独一步 */

/**
 * 跑验证并把结果并入 content。
 *
 * 返回新的 content 或 `undefined`（表示这次不改结果）。
 *
 * **失败必须可见**（fork L26）：验证失败的输出直接写进工具结果，
 * 模型因此知道「改动还没完成」，而不是以为一切正常。
 */
async function applyVerify(pi, event, ctx, entry, content, settings = readPluginSettings(), cache = new Map()) {
  const toolName = event?.toolName;
  const args = event?.input;
  const isError = event?.isError === true;
  const filePath = typeof args?.path === "string" && args.path ? args.path : args?.file_path;
  const absolutePath = typeof filePath === "string" && filePath ? resolvePath(filePath, ctx) : "";
  const plan = planVerify({
    toolName,
    args: { ...args, path: absolutePath },
    isError,
    exists: (name) => projectDeclares(name, absolutePath, ctx, cache),
    command: typeof settings.verifyCommand === "string" ? settings.verifyCommand : "",
  });

  if (!plan.verify) {
    if (toolName === "Edit" || toolName === "Write") entry.verifySkipped += 1;
    entry.lastVerify = { tool: toolName, file: filePath, reason: plan.reason, skipped: true };
    return undefined;
  }

  const checkerArgs = plan.checker.args.map((arg) => arg.replaceAll("{file}", absolutePath));
  const argv = [plan.checker.command, ...checkerArgs];

  let ok = false;
  let exitCode;
  let output = "";
  let timedOut = false;

  try {
    if (plan.checker.error) throw new Error(plan.checker.error);
    let cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
    const config = plan.checker.id === "tsc" ? findProjectFile("tsconfig.json", absolutePath, ctx) : null;
    if (plan.checker.id === "tsc" && !config) {
      entry.verifySkipped += 1;
      entry.lastVerify = { tool: toolName, file: filePath, reason: "no tsconfig.json in project", skipped: true };
      return appendNotice(content, verifyNotice({ filePath, skippedReason: entry.lastVerify.reason }));
    }
    const executable = plan.checker.id === "custom"
      ? { command: argv[0], args: argv.slice(1) }
      : executableFor(plan.checker.command, absolutePath, ctx, cache);
    const execArgs = plan.checker.id === "custom" ? executable.args : [...executable.args, ...argv.slice(1)];
    if (config) {
      cwd = pathDirname(config);
      execArgs.push("--project", config);
    }
    const result = await pi.exec(executable.command, execArgs, { timeout: VERIFY_TIMEOUT_MS, cwd, maxBuffer: 4096 });
    exitCode = typeof result?.code === "number" ? result.code : undefined;
    timedOut = result?.killed === true;
    const stdout = typeof result?.stdout === "string" ? result.stdout : "";
    const stderr = typeof result?.stderr === "string" ? result.stderr : "";
    // checker 通常把诊断写 stdout（tsc）或 stderr（多数 linter），两处都收。
    output = [stdout, stderr].filter((text) => text.trim()).join("\n").trim();
    if (exitCode === undefined && !output) output = "Checker returned no exit code.";
    ok = exitCode === 0 && !timedOut;
  } catch (error) {
    exitCode = undefined;
    output = error instanceof Error ? error.message : String(error);
    ok = false;
  }

  if (ok) entry.verifyPassed += 1;
  else entry.verifyFailed += 1;
  entry.lastVerify = { tool: toolName, file: plan.filePath, checker: plan.checker.id, ok, exitCode };

  return appendNotice(
    content,
    verifyNotice({
      filePath: plan.filePath,
      checkerId: plan.checker.id,
      ok,
      exitCode,
      output,
      timedOut,
    }),
  );
}

export default function formatOnEdit(pi) {
  pi.on("tool_result", async (event, ctx) => {
    try {
      // 非写文件事件直接返回，避免每次 Read/Grep/Bash 都同步读设置。
      if (event?.toolName !== "Edit" && event?.toolName !== "Write") return undefined;
      const settings = readPluginSettings();
      const formatEnabled = settings.formatOnEdit === true;
      const verifyEnabled = settings.verifyOnEdit === true;
      if (!formatEnabled && !verifyEnabled) return undefined;

      const key = sessionKeyOf(event, ctx);
      const entry = statsFor(key);
      entry.considered += 1;

      const cache = new Map();
      let content = event.content;
      let changed = false;

      // 顺序是刻意的：先格式化再验证。验证必须跑在「最终内容」上，
      // 否则格式化改动的类型错误会被漏掉。
      if (formatEnabled) {
        const formatted = await applyFormat(pi, event, ctx, entry, cache);
        if (formatted !== undefined) {
          content = formatted;
          changed = true;
        }
      }

      if (verifyEnabled) {
        const verified = await applyVerify(pi, event, ctx, entry, content, settings, cache);
        if (verified !== undefined) {
          content = verified;
          changed = true;
        }
      }

      if (!changed) return undefined;
      return { content };
    } catch (error) {
      // 任何内部异常都不该影响这次编辑的结果。
      try {
        pi.log?.("warn", "format-on-edit tool_result failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      } catch {
        // 日志失败也不再抛。
      }
      return undefined;
    }
  });

  pi.on("session_shutdown", (event, ctx) => {
    stats.delete(sessionKeyOf(event, ctx));
    return undefined;
  });

  /**
   * 只读状态工具：让用户与模型确认「到底格式化过没有、为什么没做」。
   * 失败原因尤其重要 —— 静默不格式化比报错更难排查。
   */
  pi.registerTool({
    name: "format_on_edit_status",
    label: "Format on Edit status",
    description:
      "Report whether format-on-edit is enabled in this session and what it has done: how many edits it considered, " +
      "formatted, skipped and failed, plus the last decision and its reason. Read-only. Use it when a file was edited " +
      "but not reformatted and you want to know why.",
    parameters: { type: "object", properties: {}, required: [] },
    execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const key = sessionKeyOf(undefined, ctx);
      const entry = statsFor(key);
      const settings = readPluginSettings();
      const enabled = settings.formatOnEdit === true;
      const verifyEnabled = settings.verifyOnEdit === true;
      const lines = [
        `formatting: ${enabled}`,
        enabled
          ? "  mode: reformat after Edit and Write, then report the new file tag"
          : "  mode: reporting only (formatting is off)",
        `verification: ${verifyEnabled}`,
        verifyEnabled
          ? "  mode: run the project checker after Edit and Write and put failures into the tool result"
          : "  mode: off (verification failures would be invisible)",
        `considered: ${entry.considered}, formatted: ${entry.formatted}, skipped: ${entry.skipped}, failed: ${entry.failed}`,
        `verify: passed ${entry.verifyPassed}, failed ${entry.verifyFailed}, skipped ${entry.verifySkipped}`,
      ];
      if (entry.last) {
        lines.push(
          `last format: ${entry.last.tool} ${entry.last.file} → ${entry.last.reason}` +
            (entry.last.oldTag && entry.last.newTag ? ` (tag ${entry.last.oldTag} → ${entry.last.newTag})` : ""),
        );
      } else {
        lines.push("last format: (nothing yet)");
      }
      if (entry.lastVerify) {
        lines.push(
          `last verify: ${entry.lastVerify.tool} ${entry.lastVerify.file} → ${entry.lastVerify.skipped
            ? `skipped: ${entry.lastVerify.reason}`
            : `${entry.lastVerify.checker} ${entry.lastVerify.ok ? "passed" : `failed${typeof entry.lastVerify.exitCode === "number" ? ` (exit ${entry.lastVerify.exitCode})` : ""}`}`}`,
        );
      } else {
        lines.push("last verify: (nothing yet)");
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { enabled, verifyEnabled, stats: { ...entry } },
      };
    },
  });
}

/** 数行数（与 hashline 的 split_lines 语义一致：以 \n 计，末尾换行不算多一行）。 */
function countLines(text) {
  const source = typeof text === "string" ? text : "";
  if (source === "") return 0;
  const lf = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let count = lf.split("\n").length;
  if (lf.endsWith("\n")) count -= 1;
  return count;
}

/* 便于测试直接引用；不影响运行期行为。 */
export {
  applyFormat,
  applyVerify,
  countLines,
  isEnabled,
  isVerifyEnabled,
  projectDeclares,
  replaceStaleTag,
  resolvePath,
  sessionKeyOf,
  statsFor,
};
