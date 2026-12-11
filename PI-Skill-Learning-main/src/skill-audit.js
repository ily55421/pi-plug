"use strict";

/**
 * 技能的确定性检查。只读：不写文件、不执行技能里的脚本。
 *
 * 设计约束：
 * - 这里只产出“候选问题”。路径不存在可能是权限问题、尚未生成，
 *   或只是当前项目不对，所以 stale-path 一律标记 candidate，必须再验证。
 * - 不自动改正文。只有 frontmatter 的 name 与目录名不一致属于可安全自动修复。
 * - 不判断“模型没照做”，那不属于技能内容的问题。
 */

const fs = require("node:fs");
const path = require("node:path");

const CATEGORY = {
  STALE: "stale-content",
  TRIGGER: "trigger-misplacement",
  SCOPE: "scope-misplacement",
  STRUCTURE: "structure",
  DUPLICATE: "duplicate-trigger",
  ARCHIVE: "archive-candidate",
};

// 触发条件里应出现“何时使用”的语义，而不是实现简介。
const TRIGGER_CUE_RE = /when to use|use this|when the user|asks|需要|用于|何时|当.*时|触发/i;
const IMPLEMENTATION_RE = /^(?:implements|provides|wraps|a wrapper|tool for|cli for|helper for)\b/i;
const VERIFICATION_RE = /(^|\n)##\s*(Verification|验证|验收)/i;

function normalizeTrigger(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[`*_#>\[\]()]/g, " ")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .trim();
}

function parseFrontmatterLoose(content) {
  const text = String(content || "");
  if (!text.startsWith("---")) return null;
  const close = text.indexOf("\n---", 3);
  if (close < 0) return null;
  const body = text.slice(close + 4).replace(/^\s*\n/, "");
  const fm = {};
  for (const line of text.slice(4, close).split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    fm[m[1]] = v;
  }
  return { fm, body };
}

function codeSpans(content) {
  const out = [];
  const re = /`([^`\n]{1,300})`/g;
  let m;
  while ((m = re.exec(String(content || "")))) out.push(m[1].trim());
  return out;
}

function looksLikeSupportRef(token) {
  return /^(?:\.{0,2}\/)?(?:references|templates|scripts)\//.test(token);
}

function classifyPathToken(raw) {
  const token = String(raw || "")
    .replace(/^["'(<]+/, "")
    .replace(/[>"'),.;:]+$/, "");
  if (!token || token.length > 300) return null;
  if (/[\s<>*?|$%{}]/.test(token)) return null;
  if (/^[A-Za-z]:[\\/]/.test(token)) return { kind: "windows-absolute", value: token };
  if (token.startsWith("~/")) return { kind: "home-relative", value: token };
  if (looksLikeSupportRef(token)) return { kind: "support", value: token };
  // POSIX 绝对路径只在明显是真实文件或标准根目录时才检查，避免把模板占位符误报。
  if (token.startsWith("/") && token.length > 1) {
    if (/\.[A-Za-z0-9]{1,8}$/.test(token) || /^\/(?:Users|home|opt|usr)\//.test(token)) {
      return { kind: "posix-absolute", value: token };
    }
  }
  return null;
}

function expandHome(token) {
  if (!token.startsWith("~/")) return token;
  let home = "";
  try {
    home = require("node:os").homedir();
  } catch {
    return token;
  }
  return path.join(home, token.slice(2));
}

function existsOnDisk(value) {
  try {
    return fs.existsSync(value);
  } catch {
    return true; // 无法判断时不要报问题
  }
}

function finding(code, category, severity, message, extra) {
  return {
    code,
    category,
    severity,
    message,
    evidence: "",
    candidate: false,
    autoFixable: false,
    ...(extra || {}),
  };
}

/**
 * 检查单个技能内容。
 * @param {{name:string, content:string, frontmatter?:object, skillDir:string, scope?:string, verifyPaths?:boolean}} input
 */
function detectDrift(input) {
  const name = String(input && input.name ? input.name : "");
  const content = String(input && input.content ? input.content : "");
  const skillDir = input && input.skillDir ? input.skillDir : "";
  const scope = input && input.scope === "project" ? "project" : "global";
  const verifyPaths = Boolean(input && input.verifyPaths);
  const parsed = input && input.frontmatter ? { fm: input.frontmatter, body: "" } : parseFrontmatterLoose(content);
  const fm = (parsed && parsed.fm) || {};
  const out = [];

  if (fm.name && name && fm.name !== name) {
    const quoted = /^\s*name:\s*(.+)$/m.exec(content);
    out.push(
      finding(
        "frontmatter-name",
        CATEGORY.STRUCTURE,
        "warn",
        `frontmatter name "${fm.name}" differs from directory "${name}"`,
        {
          evidence: quoted ? quoted[0].trim() : `name: ${fm.name}`,
          autoFixable: Boolean(quoted),
          patch: quoted ? { old_string: quoted[0].trim(), new_string: `name: ${name}` } : undefined,
        },
      ),
    );
  }

  const description = String(fm.description || "");
  if (!description) {
    out.push(finding("description-missing", CATEGORY.TRIGGER, "warn", "missing description; the catalog cannot route this skill"));
  } else {
    if (description.length > 240) {
      out.push(finding("description-long", CATEGORY.TRIGGER, "info", `description is ${description.length} chars (cap 240)`));
    }
    if (IMPLEMENTATION_RE.test(description.trim()) || !TRIGGER_CUE_RE.test(description)) {
      out.push(
        finding(
          "description-not-trigger",
          CATEGORY.TRIGGER,
          "info",
          "description does not state when to use it; it may fire for the wrong task",
          { evidence: description.slice(0, 200) },
        ),
      );
    }
  }

  const seen = new Set();
  for (const raw of codeSpans(content)) {
    const token = classifyPathToken(raw);
    if (!token || seen.has(token.value)) continue;
    seen.add(token.value);

    if (token.kind === "support") {
      if (!skillDir) continue;
      const target = path.join(skillDir, token.value.replace(/^\.\//, ""));
      if (!existsOnDisk(target)) {
        out.push(
          finding("missing-support-file", CATEGORY.STRUCTURE, "warn", `referenced support file is missing: ${token.value}`, {
            evidence: token.value,
          }),
        );
      }
      continue;
    }

    if (!verifyPaths) continue;
    const target = token.kind === "home-relative" ? expandHome(token.value) : token.value;
    if (existsOnDisk(target)) continue;
    out.push(
      finding("stale-path", CATEGORY.STALE, "warn", `referenced path does not exist on this machine: ${token.value}`, {
        evidence: token.value,
        candidate: true,
      }),
    );
    if (scope === "global") {
      out.push(
        finding(
          "machine-path-in-global",
          CATEGORY.SCOPE,
          "info",
          `global skill hardcodes a machine-specific path: ${token.value}`,
          { evidence: token.value, candidate: true },
        ),
      );
    }
  }

  if (!VERIFICATION_RE.test(content)) {
    const hasStale = out.some((f) => f.code === "stale-path");
    if (hasStale) {
      out.push(
        finding(
          "archive-candidate",
          CATEGORY.ARCHIVE,
          "info",
          "stale references and no Verification section; confirm the skill is unusable before archiving",
          { candidate: true },
        ),
      );
    }
  }

  return out;
}

/** 把审计结果压成一句可执行建议，供工具返回给模型。 */
function summarize(findings) {
  const list = Array.isArray(findings) ? findings : [];
  const byCategory = {};
  for (const f of list) byCategory[f.category] = (byCategory[f.category] || 0) + 1;
  const autoFixable = list.filter((f) => f.autoFixable);
  return { total: list.length, byCategory, autoFixable: autoFixable.length };
}

module.exports = {
  CATEGORY,
  detectDrift,
  normalizeTrigger,
  summarize,
  classifyPathToken,
};
