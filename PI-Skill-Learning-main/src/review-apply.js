"use strict";

const path = require("node:path");

function completionText(completion) {
  if (completion == null) return "";
  if (typeof completion === "string") return completion;
  if (typeof completion.text === "string") return completion.text;
  if (typeof completion.content === "string") return completion.content;
  if (Array.isArray(completion.content)) {
    return completion.content.map((p) => (p && (p.text || p.content)) || "").join("");
  }
  if (completion.message) return completionText(completion.message);
  if (typeof completion.output === "string") return completion.output;
  try {
    return JSON.stringify(completion);
  } catch {
    return String(completion);
  }
}

function extractJson(text) {
  const raw = String(text || "").trim();
  if (!raw) throw new Error("review output was empty");
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : raw).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("review output had no JSON object");
  return JSON.parse(body.slice(start, end + 1));
}

function shrinkReviewUser(user, maxChars) {
  const text = String(user || "");
  const cap = Number(maxChars) || 40000;
  if (text.length <= cap) return text;
  const head = text.slice(0, Math.floor(cap * 0.35));
  const tail = text.slice(-Math.floor(cap * 0.6));
  return `${head}\n\n[...truncated for retry...]\n\n${tail}`;
}

/** 服务端操作数上限：提示词要求 repair 最多 6 条、普通 review 最多 8 条，这里强制执行。 */
function normalizeOpsLimit(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.floor(n));
}

function normalizeReview(parsed, maxOps) {
  const decision = parsed && parsed.decision === "update" ? "update" : "skip";
  const limit = normalizeOpsLimit(maxOps, 8);
  const allOps = decision === "update" && Array.isArray(parsed.ops) ? parsed.ops : [];
  const ops = allOps.slice(0, limit);
  const droppedOps = allOps.length - ops.length;
  if (decision === "update" && ops.length === 0) {
    return { decision: "skip", reason: parsed.reason || "update with empty ops", ops: [], droppedOps };
  }
  return { decision, reason: parsed && parsed.reason, ops, droppedOps };
}

function normalizeSupportRel(filePath) {
  return String(filePath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^\.\//, "");
}

/**
 * 路径相等比较：Windows 下忽略大小写，其余平台按 resolve 结果精确比较。
 */
function samePath(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(String(a));
  const rb = path.resolve(String(b));
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * 构建允许写入的目标表。目标必须完整记录 root、path 与 digest，
 * 且 path 必须与 `<root>/<name>/SKILL.md` 一致；提供了期望 root 或
 * skillPathFor 时还必须与之相符。缺任何一项都丢弃，绝不回退到按名字匹配。
 */
function buildAllowedTargets(targets, options) {
  const opts = options && typeof options === "object" ? options : {};
  const root = opts.root ? path.resolve(String(opts.root)) : "";
  const pathFor = typeof opts.skillPathFor === "function" ? opts.skillPathFor : null;
  const allowed = new Map();
  for (const t of Array.isArray(targets) ? targets : []) {
    if (!t || !t.name) continue;
    const name = String(t.name);
    if (!String(t.digest || "")) continue;
    if (!t.root || !t.path) continue;
    const tRoot = path.resolve(String(t.root));
    const tPath = path.resolve(String(t.path));
    if (!samePath(path.join(tRoot, name, "SKILL.md"), tPath)) continue;
    if (root && !samePath(tRoot, root)) continue;
    if (pathFor) {
      let expected = "";
      try {
        expected = String(pathFor(name) || "");
      } catch {
        continue;
      }
      if (!expected || !samePath(tPath, expected)) continue;
    }
    allowed.set(name, t);
  }
  return allowed;
}

function attenuateOps(ops, allowed, allowCreate, maxOps) {
  const limit = normalizeOpsLimit(maxOps, allowCreate ? 8 : 6);
  const kept = [];
  const dropped = [];
  for (const op of Array.isArray(ops) ? ops : []) {
    if (kept.length >= limit) {
      dropped.push(op);
      continue;
    }
    const name = String((op && op.name) || "");
    const action = String((op && op.action) || "");
    if (allowCreate && action === "create") {
      kept.push(op);
      continue;
    }
    const target = allowed.get(name);
    if (!target || (action !== "patch" && action !== "write_file")) {
      dropped.push(op);
      continue;
    }
    if (action === "patch") {
      // 服务端以队列记录的 digest 为准，模型回传的 expected_hash 一律覆盖，
      // 避免模型用“当前文件摘要”绕过入队时的基线。
      kept.push({ ...op, expected_hash: String(target.digest) });
      continue;
    }
    const rel = normalizeSupportRel(op.file_path);
    const files = target.supportFiles && typeof target.supportFiles === "object" ? target.supportFiles : {};
    const known = Object.prototype.hasOwnProperty.call(files, rel) ? String(files[rel] || "") : "";
    if (known) {
      // 已知支持文件：忽略模型回传的其它摘要（可能是 SKILL.md 的），只认文件自身版本。
      kept.push({ ...op, expected_hash: known, expect_missing: false });
      continue;
    }
    // 快照里没有这个路径。只有快照完整时才能断言“那时不存在”，
    // 此时必须按“新建”处理，落盘前若文件已出现就拒绝覆盖。
    if (target.supportFilesComplete === true) {
      kept.push({ ...op, expected_hash: "", expect_missing: true });
      continue;
    }
    // 快照不完整，无法判断这是新建还是覆盖已有文件 —— 宁可丢弃，也不做不受保护的写入。
    dropped.push(op);
  }
  return { ops: kept, dropped };
}

/**
 * 修复模式的服务端约束。
 * 只接受队列里指定技能的 patch/write_file，且目标必须是任务创建时记录的那个文件
 * （同名但在另一个 scope 不算）。
 */
function constrainRepairOps(ops, targets, options) {
  const opts = options && typeof options === "object" ? options : {};
  return attenuateOps(ops, buildAllowedTargets(targets, options), false, opts.maxOps);
}

/**
 * 普通复盘的服务端约束。
 * create 原样放行（落盘时仍拒绝同名已存在）；patch/write_file 只允许作用于
 * 入队快照里的技能，并强制使用快照摘要，绝不做无摘要覆盖已有文件。
 */
function constrainReviewOps(ops, targets, options) {
  const opts = options && typeof options === "object" ? options : {};
  return attenuateOps(ops, buildAllowedTargets(targets, options), true, opts.maxOps);
}

module.exports = {
  completionText,
  extractJson,
  normalizeOpsLimit,
  shrinkReviewUser,
  normalizeReview,
  constrainRepairOps,
  constrainReviewOps,
  samePath,
};
