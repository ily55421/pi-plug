"use strict";

/**
 * Sidecar agent extension (spec 16). CJS so jiti does not need import.meta.
 * Tools: execute(toolCallId, params, signal, onUpdate)
 * before_agent_start may return { systemPrompt } (replaces the whole prompt).
 */

const path = require("node:path");
const fs = require("node:fs");

try {
  delete require.cache[require.resolve("./skill-store.js")];
} catch {
  /* not cached yet */
}
try {
  delete require.cache[require.resolve("./review-prompt.js")];
} catch {
  /* not cached yet */
}
try {
  delete require.cache[require.resolve("./prompt-compose.js")];
} catch {
  /* not cached yet */
}
try {
  delete require.cache[require.resolve("./skill-audit.js")];
} catch {
  /* not cached yet */
}
const store = require("./skill-store.js");
const prompts = require("./review-prompt.js");
const compose = require("./prompt-compose.js");
const scopePaths = require("./scope-paths.js");
const { findBlockedSkillsWrite } = require("./write-guard.js");
const PLUGIN_VERSION = "0.3.8";
const PLUGIN_ID = "cn.star.skill-learning";

let Type;
try {
  ({ Type } = require("typebox"));
} catch {
  Type = null;
}

function stringParam(description, optional) {
  if (Type) {
    const t = Type.String({ description });
    return optional ? Type.Optional(t) : t;
  }
  return { type: "string", description };
}

function boolParam(description, optional) {
  if (Type) {
    const t = Type.Boolean({ description });
    return optional ? Type.Optional(t) : t;
  }
  return { type: "boolean", description };
}

const ACTIONS = "create | patch | write_file | delete | audit | adopt";
/** 真正改写了技能内容的动作；只有这些才算“本轮已处理”，能免掉后台修复。 */
const CONTENT_WRITE_ACTIONS = new Set(["create", "patch", "write_file", "delete"]);
const SCOPE_DESC =
  "auto | global | project (default auto: pick the root where the skill actually lives: loaded file, project root, config root, global root)";
const ADOPT_DESC = "true = register an existing unmanaged skill before patching it (records the adoption in the repair log)";

function buildParameters() {
  if (Type) {
    return Type.Object({
      action: stringParam(ACTIONS),
      name: stringParam("lowercase-hyphenated skill name (omit for a full-library audit)", true),
      content: stringParam("Full SKILL.md for create, or support-file body", true),
      old_string: stringParam("Exact unique substring to replace (patch)", true),
      new_string: stringParam("Replacement (patch)", true),
      file_path: stringParam("references|templates|scripts/<file> for write_file", true),
      expected_hash: stringParam("digest returned by audit/read; blocks a concurrent overwrite", true),
      reason: stringParam("why this change is needed (repair record)", true),
      evidence: stringParam("observed failure or user correction that justifies the change", true),
      scope: stringParam(SCOPE_DESC, true),
      adopt: boolParam(ADOPT_DESC, true),
    });
  }
  return {
    type: "object",
    properties: {
      action: { type: "string", description: ACTIONS },
      name: { type: "string", description: "lowercase-hyphenated skill name (omit for a full-library audit)" },
      content: { type: "string", description: "Full SKILL.md for create, or support-file body" },
      old_string: { type: "string", description: "Exact unique substring to replace (patch)" },
      new_string: { type: "string", description: "Replacement (patch)" },
      file_path: { type: "string", description: "references|templates|scripts/<file>" },
      expected_hash: { type: "string", description: "digest returned by audit/read; blocks a concurrent overwrite" },
      reason: { type: "string", description: "why this change is needed (repair record)" },
      evidence: { type: "string", description: "observed failure or user correction that justifies the change" },
      scope: { type: "string", description: SCOPE_DESC },
      adopt: { type: "boolean", description: ADOPT_DESC },
    },
    required: ["action"],
  };
}

const MAX_TRACE = 40;
const MAX_EVIDENCE = 24;
const MAX_TOOL_INPUTS = 120;
const DRIFT_RE =
  /(?:ENOENT|no such file|not found|not recognized|command not found|cannot find|找不到|不存在|未找到|已迁移|已移动)/i;

const turn = {
  toolCalls: 0,
  usedSkillManage: false,
  managedNames: new Set(),
  auditNames: new Set(),
  adoptedNames: new Set(),
  loadedSkills: new Map(),
  supportDigests: new Map(),
  seenToolIds: new Set(),
  toolInputs: new Map(),
  trace: [],
  evidence: [],
  driftHints: [],
  cwd: undefined,
};

let lastReviewAt = 0;

function resetTurn(ctx) {
  turn.toolCalls = 0;
  turn.usedSkillManage = false;
  turn.managedNames = new Set();
  turn.auditNames = new Set();
  turn.adoptedNames = new Set();
  turn.loadedSkills = new Map();
  turn.supportDigests = new Map();
  turn.seenToolIds = new Set();
  turn.toolInputs = new Map();
  turn.trace = [];
  turn.evidence = [];
  turn.driftHints = [];
  if (ctx && ctx.cwd) turn.cwd = ctx.cwd;
}

function eventInput(event) {
  if (!event) return undefined;
  if (event.input !== undefined) return event.input;
  if (event.args !== undefined) return event.args;
  return event.arguments;
}

/** 把工具结果压成纯文本；不同宿主的 result 形状不一致。 */
function resultText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value.text === "string") return value.text;
  if (Array.isArray(value)) return value.map(resultText).filter(Boolean).join("\n");
  if (Array.isArray(value.content)) return value.content.map(resultText).filter(Boolean).join("\n");
  if (value.result !== undefined) return resultText(value.result);
  if (value.error !== undefined && typeof value.error === "string") return value.error;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function skillNameFromInput(input) {
  if (!input || typeof input !== "object") return "";
  const raw = input.id || input.name || input.skill || input.skill_id || input.skillId;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * 从路径里取出技能名。
 * 兼容 `<root>/skills/<name>/SKILL.md` 与 `.../<name>/SKILL.md`，大小写和
 * 分隔符不一致也认，但要求末段确实是 SKILL.md，且不把隐藏目录当技能。
 */
function skillNameFromPath(raw) {
  const parts = String(raw || "")
    .split("\\")
    .join("/")
    .split("/")
    .filter(Boolean);
  if (!parts.length || !/^SKILL\.md$/i.test(parts[parts.length - 1])) return "";
  const idx = parts.lastIndexOf("skills");
  if (idx >= 0 && parts[idx + 1] && parts[idx + 2] && /^SKILL\.md$/i.test(parts[idx + 2]) && !parts[idx + 1].startsWith(".")) {
    return parts[idx + 1];
  }
  const parent = parts[parts.length - 2] || "";
  return parent && !parent.startsWith(".") ? parent : "";
}

/** 把读到的路径还原成绝对路径：~ 展开到 home，其余相对 cwd 解析。 */
function resolveReadPath(cwd, raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) {
    let home = "";
    try {
      home = store.homedir();
    } catch {
      home = "";
    }
    return home ? path.join(home, value.slice(1).replace(/^[\\/]+/, "")) : value;
  }
  if (path.isAbsolute(value)) return value;
  return cwd ? path.join(cwd, value) : value;
}

/** 从支持文件路径解析出技能名与相对路径，用于登记本轮读到该文件的摘要。 */
function supportInfoFromPath(resolved) {
  const parts = String(resolved || "")
    .split("\\")
    .join("/")
    .split("/")
    .filter(Boolean);
  for (let i = parts.length - 2; i >= 1; i -= 1) {
    if (!["references", "templates", "scripts"].includes(parts[i])) continue;
    const name = parts[i - 1];
    if (!name || name.startsWith(".")) return null;
    return { name, rel: parts.slice(i).join("/") };
  }
  return null;
}

/** 解析 SKILL.md 的实际路径，用于把一次加载绑定到具体文件而不是同名技能。 */
function resolveSkillPath(cwd, name) {
  if (!name) return "";
  const roots = [];
  const projectSkillsRoot = projectSkillsRootFor(cwd);
  if (projectSkillsRoot) roots.push(projectSkillsRoot);
  try {
    roots.push(currentRoot(cwd));
  } catch {
    /* ignore */
  }
  try {
    roots.push(store.learnedRoot({ scope: "global" }));
  } catch {
    /* ignore */
  }
  const seen = new Set();
  for (const root of roots) {
    const file = path.join(root, name, "SKILL.md");
    const key = scopePaths.canonical(file);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* ignore */
    }
  }
  return "";
}

/** 文件属于项目技能根就是 project，否则按 global。 */
function scopeOfSkillFile(cwd, file) {
  const root = projectSkillsRootFor(cwd);
  return root && file && scopePaths.isInside(root, file) ? "project" : "global";
}

function noteLoad(name, filePath, source, scope) {
  const key = String(name || "").trim();
  if (!key) return;
  const prev = turn.loadedSkills.get(key) || {};
  const resolved = filePath || prev.path || resolveSkillPath(turn.cwd, key);
  turn.loadedSkills.set(key, {
    name: key,
    path: resolved || "",
    // 只对绝对路径取摘要；相对路径依赖进程 cwd，算出的版本不可信。
    digest: resolved && path.isAbsolute(resolved) ? store.fileDigest(resolved) : "",
    source,
    scope: scope || prev.scope || "global",
  });
}

function noteTool(event) {
  const id = String((event && (event.toolCallId || event.id)) || "");
  const name = String((event && (event.toolName || event.name)) || "");
  const key = id || `${name}:${turn.toolCalls}`;
  const input = eventInput(event);
  // 真实宿主的 tool_execution_end 只带 result/isError，不带工具参数（ADR 0279 §3），
  // 所以在这里（tool_call 事件带 input）按 toolCallId 先记下参数，结果阶段再取回。
  if (id && input !== undefined && input !== null) {
    turn.toolInputs.set(id, input);
    if (turn.toolInputs.size > MAX_TOOL_INPUTS) {
      const oldest = turn.toolInputs.keys().next().value;
      if (oldest !== undefined) turn.toolInputs.delete(oldest);
    }
  }
  if (turn.seenToolIds.has(key)) return;
  turn.seenToolIds.add(key);
  turn.toolCalls += 1;
  if (turn.trace.length < MAX_TRACE) {
    turn.trace.push({
      role: "tool",
      toolName: name || undefined,
      content: `${name} ${JSON.stringify(input || {}).slice(0, 800)}`.slice(0, 1500),
    });
  }
}

/**
 * 工具执行结束后记录：真实加载过的技能 + 失败/成功结果。
 * 只认执行成功，调用过不等于加载成功。
 */
function noteToolResult(event, ctx) {
  const name = String((event && (event.toolName || event.name)) || "");
  const lower = name.toLowerCase();
  const toolCallId = String((event && (event.toolCallId || event.id)) || "");
  const cachedInput = toolCallId ? turn.toolInputs.get(toolCallId) : undefined;
  // tool_execution_end 只有结果；参数回退到同 toolCallId 的 tool_call 事件。
  const input = eventInput(event) ?? cachedInput;
  if (toolCallId) turn.toolInputs.delete(toolCallId);
  const isError = Boolean(event && (event.isError || event.error));
  const text = resultText(
    event && (event.result !== undefined ? event.result : event.error !== undefined ? event.error : event.output),
  );
  const excerpt = String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-600);

  if (isError) {
    if (turn.evidence.length < MAX_EVIDENCE) turn.evidence.push({ tool: name, ok: false, excerpt });
    if (DRIFT_RE.test(excerpt)) turn.driftHints.push(`${name}: ${excerpt.slice(0, 240)}`);
    return;
  }

  if (lower === "skill") {
    const loaded = skillNameFromInput(input);
    if (loaded) {
      const cwd = (ctx && ctx.cwd) || turn.cwd;
      const file = resolveSkillPath(cwd, loaded);
      const scope = scopeOfSkillFile(cwd, file);
      noteLoad(loaded, file, "skill", scope);
    }
  } else if (lower === "read" || lower === "view") {
    const raw = String((input && (input.path || input.file_path || input.filePath)) || "");
    const loaded = skillNameFromPath(raw);
    const cwd = (ctx && ctx.cwd) || turn.cwd;
    const resolved = resolveReadPath(cwd, raw);
    if (loaded) {
      const scope = scopeOfSkillFile(cwd, resolved);
      noteLoad(loaded, resolved, "read", scope);
    }
    // 支持文件也登记摘要：之后 write_file 覆盖它时可以用本轮读到的版本兜底校验。
    const sup = supportInfoFromPath(resolved);
    if (sup && resolved && path.isAbsolute(resolved)) {
      turn.supportDigests.set(`${sup.name}:${sup.rel}`, store.fileDigest(resolved));
    }
  }

  if (excerpt && turn.evidence.length < MAX_EVIDENCE) turn.evidence.push({ tool: name, ok: true, excerpt });
}

function logEnqueue(root, message) {
  try {
    store.ensureDir(store.metaDir(root));
    fs.appendFileSync(path.join(store.metaDir(root), "enqueue.log"), `${new Date().toISOString()} ${message}
`, "utf8");
  } catch {
    /* ignore */
  }
}

/** 当前会话的项目根：向上找 .agents/skills 或 .git，不越过 home；找不到退回 cwd。 */
function projectRootFor(cwd) {
  const workspace = cwd || turn.cwd || "";
  if (!workspace) return "";
  try {
    return scopePaths.findProjectRoot(workspace, { home: store.homedir() });
  } catch {
    return scopePaths.normalizePath(workspace);
  }
}

function projectSkillsRootFor(cwd) {
  const dir = projectRootFor(cwd);
  return dir ? scopePaths.skillsRootOf(dir) : "";
}

function currentRoot(cwd) {
  const workspace = cwd || turn.cwd;
  const globalRoot = store.learnedRoot({ scope: "global" });
  const cfg = store.loadConfig(globalRoot);
  // scope=project 时 root 钉在项目根：子目录会话不再解析到 <子目录>/.agents/skills。
  if (cfg && cfg.scope === "project") {
    const dir = projectRootFor(workspace);
    if (dir) return store.learnedRoot(cfg, dir);
  }
  return store.learnedRoot(cfg, workspace);
}

/** 当前会话受保护的技能根：全局根 + 项目根（按 cwd 向上解析）。 */
function guardedRoots(cwd) {
  let globalRoot = "";
  try {
    globalRoot = store.learnedRoot({ scope: "global" });
  } catch {
    globalRoot = "";
  }
  return scopePaths.protectedRoots({
    cwd: cwd || turn.cwd || "",
    globalRoot,
    home: store.homedir(),
    projectDir: projectRootFor(cwd),
  });
}

function textResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify({ pluginVersion: PLUGIN_VERSION, ...payload }, null, 2) }],
    details: {},
  };
}

function errorResult(message) {
  return textResult({ ok: false, error: message });
}

/** 结构化失败：agent 拿到 code 与 next 就能自己恢复，不用猜下一步。 */
function structuredError(code, message, extra) {
  return textResult({ ok: false, code, error: message, ...(extra || {}) });
}

function isManagedIn(root, name) {
  try {
    return store.listManaged(root).includes(name);
  } catch {
    return false;
  }
}

function skillDigestAt(file) {
  try {
    return store.skillDigest(fs.readFileSync(file, "utf8"));
  } catch {
    return "";
  }
}


function skillLearningExtension(pi) {
  try {
    store.migrateNestedLearned(store.learnedRoot({ scope: "global" }));
  } catch {
    /* ignore */
  }
  try {
    const cfg = store.loadConfig(store.learnedRoot({ scope: "global" }));
    compose.writeFragment(PLUGIN_ID, cfg.enabled ? prompts.NUDGE : "");
  } catch (err) {
    compose.log(`init-fail ${err && err.message ? err.message : err}`);
  }

  pi.registerTool({
    name: "skill_manage",
    label: "Skill manage",
    description:
      "Create, repair, audit, or archive a SKILL.md under the active skill root (~/.agents/skills/<name>/ for global scope, <project>/.agents/skills/<name>/ for project scope; Settings → Skills lists both). scope=auto resolves the root where the skill actually lives: this turn's loaded file, project root found by walking up to .agents/skills or .git, config root, global root. create MUST include When to Use, Procedure with verbatim commands, Pitfalls, and Verification. Prefer patch after loading or reading the existing file. patch/write_file failures carry code=READ_BEFORE_WRITE|NOT_MANAGED|SKILL_NOT_FOUND with a next step; adopt:true registers an unmanaged skill and patches it in one call. action=audit reports stale paths and trigger/scope misplacement without writing. action=adopt registers an existing skill as maintained by this plugin before repairing it.",
    parameters: buildParameters(),
    async execute(_id, params) {
      try {
        const cwd = turn.cwd;
        const baseRoot = currentRoot(cwd);
        const globalRoot = store.learnedRoot({ scope: "global" });
        const projectSkillsRoot = projectSkillsRootFor(cwd);
        const baseCfg = store.loadEffectiveConfig(baseRoot);
        if (!baseCfg.enabled) return errorResult("learning loop is disabled in plugin settings");
        const action = String(params?.action || "");
        const name = String(params?.name || "");
        const reason = String(params?.reason || "");
        const evidence = String(params?.evidence || "");
        const expectedHash = String(params?.expected_hash || "");
        const scopeParam = String(params?.scope || "auto").toLowerCase();
        const autoAdopt = params?.adopt === true;

        const resolveTarget = (skillName) => {
          const loaded = turn.loadedSkills.get(skillName) || {};
          return scopePaths.resolveSkillRoot({
            name: skillName,
            loadedPath: loaded.path || "",
            projectSkillsRoot,
            configRoot: baseRoot,
            globalRoot,
            scope: scopeParam,
          });
        };

        if (action === "audit") {
          const audited = name ? resolveTarget(name) : null;
          const auditRoot = audited ? audited.root : scopeParam === "global" ? globalRoot : baseRoot;
          store.ensureDir(auditRoot);
          // 作用域决定 machine-path-in-global 这类判断，必须按实际审计的根传下去。
          const auditScope = scopePaths.samePath(auditRoot, globalRoot) ? "global" : "project";
          turn.auditNames.add(name || "*");
          const report = store.auditSkills(auditRoot, {
            name: name || undefined,
            verifyPaths: true,
            scope: auditScope,
          });
          return textResult({ ...report, scope: auditScope, root: scopePaths.normalizePath(auditRoot) });
        }
        if (action !== "create" && !name) {
          return errorResult(`name is required for action "${action}"`);
        }
        const target = resolveTarget(name);
        if (!target) {
          return errorResult("cannot resolve a skill root (no workspace, config root, or global root is available)");
        }
        const root = target.root;
        store.ensureDir(root);
        const cfg = store.loadEffectiveConfig(root);
        const resolvedFile = store.skillFile(root, name);
        const targetInfo = {
          name,
          root: scopePaths.normalizePath(root),
          scope: target.scope,
          resolvedBy: target.source,
        };

        if ((action === "patch" || action === "write_file") && !fs.existsSync(resolvedFile)) {
          return structuredError("SKILL_NOT_FOUND", `skill "${name}" not found at ${resolvedFile}`, {
            ...targetInfo,
            targetFile: scopePaths.normalizePath(resolvedFile),
            next: {
              action: "create",
              name,
              hint: `create the skill under ${targetInfo.root}, or pass scope=global|project to pick the other root`,
            },
          });
        }
        // 读前写必须绑定到“实际加载的那个文件”：同名但在另一个 scope 的副本不算数，
        // 读了全局技能也不能借此 patch 项目技能（反之亦然）。比对的是上面按实际位置
        // 解析出的目标文件，错误里同时给出两个路径和下一步动作。
        if (action === "patch" || action === "write_file") {
          const entry = turn.loadedSkills.get(name);
          const expectedFile = path.resolve(resolvedFile);
          if (!entry || !entry.path) {
            return structuredError(
              "READ_BEFORE_WRITE",
              `read-before-write: load "${name}" with the Skill tool or read ${expectedFile} in this turn, then retry ${action}`,
              {
                ...targetInfo,
                targetFile: scopePaths.normalizePath(expectedFile),
                next: {
                  action,
                  name,
                  hint: `read ${expectedFile} in this turn, then retry skill_manage action=${action}`,
                },
              },
            );
          }
          if (!store.samePath(entry.path, expectedFile)) {
            return structuredError(
              "READ_BEFORE_WRITE",
              `read-before-write: "${name}" was loaded from ${entry.path}, but the resolved target file is ${expectedFile} (root ${targetInfo.root}, resolved by ${target.source}); load that file in this turn, then retry ${action}`,
              {
                ...targetInfo,
                loadedPath: entry.path,
                targetFile: scopePaths.normalizePath(expectedFile),
                next: {
                  action,
                  name,
                  hint: `read ${expectedFile} in this turn, then retry skill_manage action=${action}`,
                },
              },
            );
          }
        }
        // 未托管不再直接失败：返回 NOT_MANAGED + next=adopt；adopt:true 时先登记再改。
        if ((action === "patch" || action === "write_file") && !isManagedIn(root, name)) {
          if (!autoAdopt) {
            const digest = skillDigestAt(resolvedFile);
            return structuredError(
              "NOT_MANAGED",
              `skill "${name}" is not managed by skill-learning; will not modify a Skills-UI skill we did not create`,
              {
                ...targetInfo,
                path: scopePaths.normalizePath(resolvedFile),
                digest,
                next: {
                  action: "adopt",
                  name,
                  expected_hash: digest,
                  hint: `run skill_manage action=adopt name=${name}, or repeat ${action} with adopt: true`,
                },
              },
            );
          }
          // adopt 本身不改正文，只把归属与基准摘要写进 usage/repairs 日志。
          store.adoptSkill(root, {
            name,
            expectedHash: "",
            reason: `auto-adopt before ${action}${reason ? `: ${reason}` : ""}`,
          });
          turn.adoptedNames.add(name);
        }

        const createdBy = "agent";
        let result;
        if (action === "create") {
          result = store.createSkill(root, {
            name,
            content: String(params.content || ""),
            createdBy,
            maxSkills: cfg.maxSkills,
          });
        } else if (action === "patch") {
          // 没带摘要时用本轮加载时登记的摘要：patch 始终按读到的版本校验。
          const loadedEntry = turn.loadedSkills.get(name) || {};
          result = store.patchSkill(root, {
            name,
            oldString: String(params.old_string || ""),
            newString: String(params.new_string || ""),
            expectedHash: expectedHash || String(loadedEntry.digest || ""),
            reason,
            evidence,
          });
        } else if (action === "write_file") {
          // 已有支持文件必须带摘要：参数没带时用本轮 Read 登记的该文件摘要；
          // 两者都没有则由 store 按“已有文件无摘要拒绝、新建放行”处理。
          const relNorm = String(params.file_path || "")
            .trim()
            .replace(/\\/g, "/")
            .replace(/^\//, "")
            .replace(/^\.\//, "");
          const seenHash = turn.supportDigests.get(`${name}:${relNorm}`) || "";
          result = store.writeSupportFile(root, {
            name,
            filePath: String(params.file_path || ""),
            content: String(params.content || ""),
            expectedHash: expectedHash || seenHash,
            reason,
            evidence,
          });
        } else if (action === "delete") {
          result = store.archiveSkill(root, name);
        } else if (action === "adopt") {
          result = store.adoptSkill(root, { name, expectedHash, reason });
          turn.adoptedNames.add(name);
        } else {
          return errorResult(`unknown action "${action}"`);
        }

        // 只有真的改了内容才算“本轮已处理”。
        // audit 只是读；adopt 只登记归属、不改正文；失败的调用抛异常走不到这里。
        turn.usedSkillManage = true;
        if (name && CONTENT_WRITE_ACTIONS.has(action)) {
          turn.managedNames.add(name);
          if (action === "create" || action === "patch") {
            const prev = turn.loadedSkills.get(name) || {};
            turn.loadedSkills.set(name, {
              name,
              path: (result && result.path) || prev.path || "",
              digest: String((result && result.digest) || ""),
              source: prev.source || "skill_manage",
              scope: target.scope,
            });
          }
        }
        if (name && action === "delete") turn.loadedSkills.delete(name);
        // write_file 只动支持文件，SKILL.md 的摘要已经不准了，清掉以免下一轮沿用旧值。
        if (name && action === "write_file") {
          const prev = turn.loadedSkills.get(name);
          if (prev) turn.loadedSkills.set(name, { ...prev, digest: "" });
          if (result && result.digest && result.path) {
            const sup = supportInfoFromPath(result.path);
            if (sup) turn.supportDigests.set(`${name}:${sup.rel}`, String(result.digest));
          }
        }
        return textResult(result);
      } catch (err) {
        return errorResult(String(err && err.message ? err.message : err));
      }
    },
  });

  pi.on("tool_call", (event, ctx) => {
    const input = event && (event.input !== undefined ? event.input : event.args ?? event.arguments);
    const cwd = (ctx && ctx.cwd) || turn.cwd;
    const toolName = event && event.toolName;
    const roots = guardedRoots(cwd);
    const hit = findBlockedSkillsWrite(toolName, input, cwd, { roots });
    if (!hit) return undefined;
    const rootLabel = hit.root || roots[0] || "";
    try {
      // 复盘时能直接看到“哪个工具想写哪条受保护路径”，不用回翻会话。
      if (hit.root) logEnqueue(hit.root, `blocked-write tool=${toolName || "unknown"} path=${hit.path}`);
    } catch {
      /* ignore */
    }
    const skillName = skillNameFromPath(hit.path);
    const next = skillName
      ? `use skill_manage action=patch name=${skillName} with old_string/new_string (unmanaged: action=adopt name=${skillName} first, or patch with adopt: true)`
      : `use skill_manage action=create|patch|write_file under ${rootLabel}`;
    return {
      block: true,
      reason: `skills-write blocked: ${toolName || "tool"} cannot write ${hit.path} (protected skill root: ${rootLabel}). Instead ${next}. Read the target SKILL.md in this turn before patching.`,
    };
  });

  pi.registerCommand("learn", {
    description: "Distill a reusable learned skill from a path, URL, or this conversation",
    async handler(args, ctx) {
      const prompt = prompts.buildLearnPrompt(args);
      try {
        if (typeof pi.sendUserMessage === "function") {
          await pi.sendUserMessage(prompt);
        }
        if (ctx && ctx.ui && typeof ctx.ui.notify === "function") {
          ctx.ui.notify("Queued /learn — gather sources, then call skill_manage.");
        }
      } catch (err) {
        if (ctx && ctx.ui && typeof ctx.ui.notify === "function") {
          ctx.ui.notify(`/learn failed: ${String(err && err.message ? err.message : err)}`);
        }
      }
    },
  });

  // Combine this plugin's nudge with the base prompt and peer plugin fragments.
  pi.on("before_agent_start", async (event, ctx) => {
    resetTurn(ctx);
    try {
      const root = currentRoot(ctx && ctx.cwd);
      const cfg = store.loadEffectiveConfig(root);
      const basePrompt = event && typeof event.systemPrompt === "string" ? event.systemPrompt : "";
      const systemPrompt = await compose.applyFragmentAsync(
        basePrompt,
        PLUGIN_ID,
        cfg.enabled ? prompts.buildNudge(root) : "",
      );
      return { systemPrompt };
    } catch (err) {
      compose.log(`prompt-compose-fail ${err && err.message ? err.message : err}`);
      return undefined;
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    if (turn.toolCalls === 0) resetTurn(ctx);
    else if (ctx && ctx.cwd) turn.cwd = ctx.cwd;
  });

  pi.on("tool_call", (event, ctx) => {
    noteTool(event);
    if (ctx && ctx.cwd) turn.cwd = ctx.cwd;
    return undefined;
  });

  pi.on("tool_execution_end", (event, ctx) => {
    noteTool(event);
    noteToolResult(event, ctx);
  });

  const USER_CORRECTION_RE =
    /(?:不是这样|不对|应该(?:是|用)|已(?:经)?(?:改|迁移|移动|换|解决)|旧(?:的)?(?:路径|命令|写法)|过时|现在(?:是|用|改)|纠正|别再|不要再|not\s+(?:right|correct)|should\s+(?:be|use)|moved\s+to|no\s+longer)/i;

  /** 从最近的用户消息里识别“这次纠正了旧做法”的信号。 */
  function userCorrected(messages) {
    let recent = [];
    try {
      recent = (Array.isArray(messages) ? messages : [])
        .filter((m) => m && m.role === "user")
        .slice(-4)
        .map((m) => (store.flattenMessage(m) || {}).content || "");
    } catch {
      return false;
    }
    return recent.some((text) => text && USER_CORRECTION_RE.test(text));
  }

  /**
   * 本轮真实加载过、且属于可维护范围的技能。
   * 修复只作用于这些目标，避免模型顺手改写没碰过的技能。
   */
  function repairTargets(root) {
    let managed;
    try {
      managed = new Set(store.listManaged(root));
    } catch {
      return [];
    }
    const targets = [];
    for (const info of turn.loadedSkills.values()) {
      if (!managed.has(info.name)) continue;
      // 只修本轮真实加载的那个文件：同名但位于另一个 scope 的技能不能借用这份证据。
      let expectedPath = "";
      let content;
      try {
        expectedPath = path.resolve(store.skillFile(root, info.name));
        if (!info.path || !store.samePath(info.path, expectedPath)) continue;
        content = store.readSkill(root, info.name);
      } catch {
        continue;
      }
      let description = "";
      try {
        description = String(store.parseFrontmatter(content).fm.description || "");
      } catch {
        description = "";
      }
      let support = { files: {}, complete: false };
      try {
        support = store.listSupportFiles(root, info.name);
      } catch {
        support = { files: {}, complete: false };
      }
      targets.push({
        name: info.name,
        root: path.resolve(root),
        path: expectedPath,
        digest: store.skillDigest(content),
        description,
        scope: info.scope,
        content: content.slice(0, 12000),
        supportFiles: support.files,
        supportFilesComplete: Boolean(support.complete),
      });
    }
    return targets;
  }

  pi.on("agent_end", (event, ctx) => {
    try {
      if (ctx && ctx.cwd) turn.cwd = ctx.cwd;
      const root = currentRoot(turn.cwd);
      const cfg = store.loadEffectiveConfig(root);
      if (!cfg.enabled || !cfg.reviewEnabled) {
        logEnqueue(root, `skip disabled tools=${turn.toolCalls}`);
        return;
      }

      // 审计与接管登记单独记账，不能算“已经改过这个技能”。
      const turnNotes = () =>
        `handled=${[...turn.managedNames].join(",") || "(none)"} audited=${[...turn.auditNames].join(",") || "(none)"} adopted=${[...turn.adoptedNames].join(",") || "(none)"}`;
      const targets = repairTargets(root);
      const corrected = turn.driftHints.length > 0 || userCorrected(event && event.messages);
      const repairMode = corrected && targets.length > 0;
      if (corrected && targets.length === 0) {
        const loaded = [...turn.loadedSkills.keys()].join(",") || "(none)";
        logEnqueue(root, `skip repair-no-managed-target loaded=${loaded} ${turnNotes()}`);
      }
      const pendingTargets = targets.filter((t) => !turn.managedNames.has(t.name));

      if (!repairMode && turn.usedSkillManage) {
        logEnqueue(root, `skip skill_manage-already tools=${turn.toolCalls} ${turnNotes()}`);
        return;
      }
      if (repairMode && pendingTargets.length === 0) {
        logEnqueue(root, `skip repair-already-handled skills=${targets.map((t) => t.name).join(",")} ${turnNotes()}`);
        return;
      }

      const minCalls = Number(cfg.reviewAfterToolCalls || 10);
      // 环境纠错不等长回合，但至少要有一次真实工具执行作为证据。
      const needed = repairMode ? 1 : minCalls;
      if (turn.toolCalls < needed) {
        logEnqueue(root, `skip too-few tools=${turn.toolCalls} min=${needed}`);
        return;
      }
      const now = Date.now();
      if (now - lastReviewAt < Number(cfg.minReviewIntervalSec || 120) * 1000) {
        logEnqueue(root, `skip cooldown tools=${turn.toolCalls}`);
        return;
      }

      const qdir = store.queueDir(root);
      store.ensureDir(qdir);
      const existing = fs
        .readdirSync(qdir)
        .filter((f) => f.endsWith(".json") && !f.includes(".done") && !f.includes(".err") && !f.includes(".lock") && !f.includes(".skip") && !f.includes(".claimed"));
      const maxQueue = Number(cfg.maxQueue || 2);
      if (existing.length >= maxQueue) {
        existing.sort();
        for (const extra of existing.slice(0, existing.length - maxQueue + 1)) {
          try {
            fs.unlinkSync(path.join(qdir, extra));
          } catch {
            /* ignore */
          }
        }
      }

      const sourceMessages =
        event && Array.isArray(event.messages) && event.messages.length ? event.messages : turn.trace;
      const packed = store.packMessages(sourceMessages);
      if ((!packed.messages || packed.messages.length < 2) && turn.trace.length) {
        const traced = store.packMessages(turn.trace);
        if (traced.messages.length > packed.messages.length) {
          packed.messages = traced.messages;
          packed.chars = traced.chars;
          packed.truncated = traced.truncated;
        }
      }

      const activeTargets = repairMode ? pendingTargets : [];
      const picked = repairMode
        ? {
            catalog: store.listSkills(root),
            skillBodies: activeTargets.map((t) => ({
              name: t.name,
              content: t.content,
              digest: t.digest,
              path: t.path,
              root: t.root,
              supportFiles: t.supportFiles,
              supportFilesComplete: t.supportFilesComplete,
            })),
          }
        : store.selectReviewBodies(root, JSON.stringify(packed.messages));
      // 作用域决定 machine-path-in-global 这类判断，必须按当前生效配置传下去。
      const auditScope = cfg.scope === "project" ? "project" : "global";
      const auditReport = repairMode
        ? store.auditSkills(root, { names: activeTargets.map((t) => t.name), verifyPaths: true, scope: auditScope })
        : null;

      const id = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      // 任务在创建时就钉死 root/scope：之后用户改配置，待处理任务也不能被搬到另一个作用域。
      const jobRoot = path.resolve(root);
      const jobScope = store.samePath(jobRoot, store.learnedRoot({ scope: "global" })) ? "global" : "project";
      const job = {
        v: 2,
        id,
        pluginVersion: PLUGIN_VERSION,
        reviewMode: repairMode ? "repair" : "review",
        root: jobRoot,
        scope: jobScope,
        workspace: turn.cwd || null,
        toolCallCount: turn.toolCalls,
        createdAt: new Date().toISOString(),
        maxSkills: cfg.maxSkills,
        learnedCatalog: picked.catalog.map((s) => ({ name: s.name, description: s.description })),
        skillBodies: picked.skillBodies,
        repairTargets: activeTargets,
        auditFindings: auditReport ? auditReport.entries : [],
        driftHints: turn.driftHints.slice(0, 8),
        evidence: turn.evidence.slice(-12),
        ...packed,
      };
      store.atomicWrite(path.join(qdir, `${id}.json`), `${JSON.stringify(job)}\n`);
      store.atomicWrite(
        path.join(store.metaDir(root), "last-enqueue.json"),
        `${JSON.stringify(
          {
            id,
            pluginVersion: PLUGIN_VERSION,
            reviewMode: job.reviewMode,
            toolCallCount: turn.toolCalls,
            at: job.createdAt,
            bodies: picked.skillBodies.map((s) => s.name),
            targets: activeTargets.map((t) => t.name),
          },
          null,
          2,
        )}\n`,
      );
      lastReviewAt = now;
      logEnqueue(
        root,
        `enqueued ${id} mode=${job.reviewMode} tools=${turn.toolCalls} msgs=${packed.messages.length} bodies=${picked.skillBodies.length} targets=${activeTargets.length} ${turnNotes()}`,
      );
    } catch (err) {
      try {
        const root = currentRoot(turn.cwd);
        logEnqueue(root, `enqueue-fail ${err && err.message ? err.message : err}`);
      } catch {
        /* ignore */
      }
    }
  });
}

module.exports = skillLearningExtension;
module.exports.default = skillLearningExtension;
