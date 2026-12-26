"use strict";

const os = require("node:os");
const path = require("node:path");
const { isInside, normalizePath } = require("./scope-paths.js");

const PATH_FIELDS = ["path", "file_path", "filePath", "destination", "dest", "target", "new_path", "newPath"];
const VALUE_OPTIONS = new Set([
  "-value", "-inputobject", "-encoding", "-itemtype", "-type", "-filter", "-include", "-exclude",
  "-erroraction", "-ea", "-warningaction", "-informationaction", "-name", "-path", "-literalpath",
  "-filepath", "-destination", "--target-directory", "-t",
]);
const WRITE_COMMANDS = new Map([
  ["set-content", "first"], ["sc", "first"], ["add-content", "first"], ["ac", "first"],
  ["out-file", "first"], ["tee-object", "first"], ["new-item", "first"], ["ni", "first"],
  ["mkdir", "all"], ["md", "all"], ["touch", "all"], ["tee", "all"],
  ["remove-item", "all"], ["rm", "all"], ["rmdir", "all"], ["del", "all"],
  ["copy-item", "last"], ["copy", "last"], ["cp", "last"],
  ["move-item", "move"], ["move", "move"], ["mv", "move"], ["rename-item", "move"], ["ren", "move"],
]);
const LOCATION_COMMANDS = new Set(["cd", "chdir", "set-location", "sl", "pushd", "push-location"]);
const SKILL_PATH_SHAPE = /(?:^|\/)\.agents\/skills(?:\/|$)/i;

function resolveTarget(value, state) {
  let target = String(value || "").replace(/^([\"'])(.*)\1$/, "$2");
  target = target.replace(/\$(?:\{env:([^}]+)\}|env:([\w]+))/gi, (all, a, b) => process.env[a || b] || all);
  target = target.replace(/\$(?:\{([\w]+)\}|([\w]+))/g, (all, a, b) => state.variables.get((a || b).toLowerCase()) ?? process.env[a || b] ?? all);
  target = target.replace(/\\/g, "/");
  if (target.startsWith("~/")) target = `${os.homedir().replace(/\\/g, "/")}/${target.slice(2)}`;
  if (state.cwd && !/^(?:\/|[a-z]:\/)/i.test(target)) target = `${state.cwd}/${target}`;
  return path.posix.normalize(target);
}

/**
 * 目标是否落在受保护的技能根内。
 * 传了 roots 就只认这些根（全局 root + 当前项目 root）；没传时退回旧的路径形状判定。
 * 返回命中的 { path, root }，未命中返回 null。
 */
function targetMatch(value, state) {
  if (typeof value !== "string" || !value.trim()) return null;
  const resolved = resolveTarget(value, state);
  if (!resolved) return null;
  const roots = state.roots || [];
  if (!roots.length) {
    return SKILL_PATH_SHAPE.test(resolved) ? { path: resolved, root: "" } : null;
  }
  for (const root of roots) {
    if (root && isInside(root, resolved)) return { path: resolved, root };
  }
  return null;
}

function firstTargetMatch(values, state) {
  for (const value of values) {
    const match = targetMatch(value, state);
    if (match) return match;
  }
  return null;
}

// 只拆分引号外的命令边界和重定向，正文中的 > 和路径不作为操作符。
// 这是常见 Shell 写操作的静态检查，不执行命令，也不解释任意脚本语言。
function shellTokens(command) {
  const tokens = [];
  let word = "";
  let started = false;
  let quote = "";
  const flush = () => {
    if (started) tokens.push({ kind: "word", value: word });
    word = "";
    started = false;
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        if (command[i + 1] === quote) word += command[++i];
        else quote = "";
      } else if (ch === "`" && quote === '"' && i + 1 < command.length) {
        word += command[++i];
      } else {
        word += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === "`" && i + 1 < command.length) {
      const next = command[++i];
      if (next !== "\n" && next !== "\r") {
        word += next;
        started = true;
      }
    } else if (ch === "$" && command[i + 1] === "{") {
      const end = command.indexOf("}", i + 2);
      if (end < 0) word += ch;
      else {
        word += command.slice(i, end + 1);
        i = end;
      }
      started = true;
    } else if (ch === "#" && !started) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i += 1;
    } else {
      const redirect = /[>*&\d]/.test(ch)
        ? command.slice(i).match(/^(?:(?:\d+|\*)?>{1,2}|&>{1,2})(?:&(?:\d+|-))?/)
        : null;
      if (redirect) {
        flush();
        tokens.push({ kind: "redirect", value: redirect[0] });
        i += redirect[0].length - 1;
      } else if (/[;|&\n(){}]/.test(ch)) {
        flush();
        tokens.push({ kind: "boundary" });
      } else if (/\s/.test(ch)) {
        flush();
      } else {
        word += ch;
        started = true;
      }
    }
  }
  flush();
  return tokens;
}

function commandArguments(words, targetOptions) {
  const named = [];
  const positional = [];
  let name;
  let hasSource = false;
  let options = true;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (word === "--") {
      options = false;
      continue;
    }
    const option = options && word.match(/^(--?[a-z][\w-]*)(?:[:=](.*))?$/i);
    if (!option) {
      positional.push(word);
      continue;
    }
    const key = option[1].toLowerCase();
    if (targetOptions.has(key) || VALUE_OPTIONS.has(key)) {
      const value = option[2] === undefined ? words[++i] : option[2];
      if (targetOptions.has(key) && value !== undefined) named.push(value);
      if (key === "-name") name = value;
      if (key === "-path" || key === "-literalpath") hasSource = true;
    }
  }
  return { named, positional, name, hasSource };
}

function statementWriteMatch(tokens, state) {
  const words = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind !== "redirect") {
      words.push(token.value);
    } else if (!/&(?:\d+|-)$/.test(token.value) && tokens[i + 1]?.kind === "word") {
      const match = targetMatch(tokens[++i].value, state);
      if (match) return match;
    }
  }
  if (!words.length) return null;
  const assignment = words.join(" ").match(/^\$?([a-z_]\w*)\s*=\s*(.+)$/i);
  if (assignment) {
    state.variables.set(assignment[1].toLowerCase(), resolveTarget(assignment[2], { ...state, cwd: "" }));
    return null;
  }
  const command = words[0].replace(/\\/g, "/").split("/").pop().toLowerCase();
  const location = LOCATION_COMMANDS.has(command);
  const mode = WRITE_COMMANDS.get(command);
  if (!location && !mode) return null;
  if (mode === "move") {
    // 源路径与目标路径都可能落在技能根内（移动走/移入都要拦）
    const moved = firstTargetMatch(words.slice(1), state);
    return moved || null;
  }
  const targetOptions = new Set(mode === "last"
    ? ["-destination", "--target-directory", "-t"]
    : ["-path", "-literalpath", "-filepath"]);
  if (mode === "first" || location) targetOptions.add("-p");
  const args = commandArguments(words, targetOptions);
  let targets = args.named;
  if (!targets.length) {
    if (mode === "last") targets = args.hasSource || args.positional.length >= 2 ? args.positional.slice(-1) : [];
    else targets = mode === "all" ? args.positional : args.positional.slice(0, 1);
  }
  if (location) {
    if (targets.length) state.cwd = resolveTarget(targets[0], state);
    return null;
  }
  if ((command === "new-item" || command === "ni") && args.name) {
    targets = targets.map((target) => `${target}/${args.name}`);
  }
  return firstTargetMatch(targets, state);
}

function shellWriteMatch(command, state) {
  let statement = [];
  for (const token of shellTokens(command)) {
    if (token.kind === "boundary") {
      const match = statementWriteMatch(statement, state);
      if (match) return match;
      statement = [];
    } else {
      statement.push(token);
    }
  }
  return statementWriteMatch(statement, state);
}

function normalizeRoots(roots) {
  if (!Array.isArray(roots)) return [];
  const list = [];
  const seen = new Set();
  for (const root of roots) {
    const normalized = normalizePath(root);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    list.push(normalized);
  }
  return list;
}

/**
 * 找出被守卫拦下的技能写入。
 * options.roots 是当前会话受保护的技能根；不传时退回旧的“任意 .agents/skills”判定。
 * 返回 { tool, path, root }，未命中返回 null。
 */
function findBlockedSkillsWrite(toolName, input, cwd, options) {
  const name = String(toolName || "").toLowerCase();
  if (["skill_manage", "read", "grep", "glob"].includes(name)) return null;
  const state = {
    cwd: String(cwd || "").replace(/\\/g, "/"),
    variables: new Map(),
    roots: normalizeRoots(options && options.roots),
  };
  const tool = String(toolName || "");
  if (name === "bash" || name === "shell") {
    const command = typeof input === "string" ? input : input?.command ?? input?.cmd ?? input?.script;
    if (typeof command !== "string") return null;
    const match = shellWriteMatch(command, state);
    return match ? { tool, path: match.path, root: match.root } : null;
  }
  if (!input || typeof input !== "object") return null;
  for (const key of PATH_FIELDS) {
    const match = targetMatch(input[key], state);
    if (match) return { tool, path: match.path, root: match.root };
  }
  if (name === "edit" && typeof input.ops === "string") {
    for (const hit of input.ops.matchAll(/^MV[ \t]+([^\r\n]+)/gm)) {
      const match = targetMatch(hit[1].trim(), state);
      if (match) return { tool, path: match.path, root: match.root };
    }
  }
  return null;
}

function isBlockedSkillsWrite(toolName, input, cwd, options) {
  return Boolean(findBlockedSkillsWrite(toolName, input, cwd, options));
}

module.exports = { isBlockedSkillsWrite, findBlockedSkillsWrite };
