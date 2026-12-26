"use strict";

/**
 * 技能作用域路径解析。
 *
 * 只做“路径归一化 / 项目根查找 / 目标根选择”，不读写技能内容，也不改任何配置。
 * 全部按 POSIX 风格的正斜杠字符串归一化，避免 Windows 盘符大小写与
 * `/repo` 这类 POSIX 风格测试路径之间互相不匹配。
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const MAX_UP = 12;

function normalizePath(input) {
  let s = String(input || "").trim();
  if (!s) return "";
  if (!s.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(s)) {
    // 相对路径按进程 cwd 解析
    s = path.resolve(s);
  }
  s = s.replace(/\\/g, "/");
  s = path.posix.normalize(s);
  if (s.length > 1) s = s.replace(/\/+$/, "");
  return s || "/";
}

function canonical(input) {
  const normalized = normalizePath(input);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(a, b) {
  const ca = canonical(a);
  const cb = canonical(b);
  return Boolean(ca) && ca === cb;
}

/** child 等于 parent 或位于 parent 之下。 */
function isInside(parent, child) {
  const cp = canonical(parent);
  const cc = canonical(child);
  if (!cp || !cc) return false;
  if (cp === "/") return cc.startsWith("/");
  return cc === cp || cc.startsWith(`${cp}/`);
}

function joinPosix(base, ...parts) {
  return normalizePath([String(base || "").replace(/\/+$/, ""), ...parts].join("/"));
}

function isDir(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function defaultHome() {
  try {
    return normalizePath(os.homedir());
  } catch {
    return "";
  }
}

function skillsRootOf(dir) {
  const base = normalizePath(dir);
  return base ? joinPosix(base, ".agents", "skills") : "";
}

/**
 * 从 cwd 向上找最近的项目根：含 `.agents/skills` 目录或 `.git` 的目录。
 * 不越过 home（home 下的 `.agents/skills` 是全局技能根，不是项目根），
 * 也不越过盘符/文件系统根；找不到就退回 cwd 本身，保持旧行为。
 */
function findProjectRoot(cwd, options) {
  const opts = options || {};
  const start = normalizePath(cwd);
  if (!start) return "";
  const home = canonical(opts.home || defaultHome());
  const maxUp = Number.isFinite(opts.maxUp) ? Number(opts.maxUp) : MAX_UP;
  let dir = start;
  for (let i = 0; i <= maxUp; i += 1) {
    const key = canonical(dir);
    // 到 home 就停：再往上会撞到全局 ~/.agents/skills
    if (home && key === home) break;
    // dir 是 home 的祖先（已经越过 home）也停
    if (home && isInside(dir, home)) break;
    if (isDir(joinPosix(dir, ".agents", "skills")) || fs.existsSync(joinPosix(dir, ".git"))) return dir;
    const parent = path.posix.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return start;
}

/** 从 `<root>/<name>/SKILL.md` 反推技能根；根目录末段必须是 `skills`。 */
function rootFromSkillFile(file, name) {
  const normalized = normalizePath(file);
  if (!normalized) return "";
  if (!/^skill\.md$/i.test(path.posix.basename(normalized))) return "";
  const skillDir = path.posix.dirname(normalized);
  if (name) {
    const actual = path.posix.basename(skillDir);
    const wanted = String(name);
    if (process.platform === "win32" ? actual.toLowerCase() !== wanted.toLowerCase() : actual !== wanted) return "";
  }
  const root = path.posix.dirname(skillDir);
  if (path.posix.basename(root).toLowerCase() !== "skills") return "";
  return root;
}

function scopeOfRoot(root, globalRoot) {
  if (globalRoot && samePath(root, globalRoot)) return "global";
  return "project";
}

/**
 * 选择本次 skill_manage 的目标根。顺序：
 *   scope 显式指定 → 本轮加载过的文件所在根 → `<projectRoot>/.agents/skills`
 *   → 配置生效 root → 全局 root（存在该技能才采用），最后退回配置 root（用于 create）。
 * 只认这三个已知根，技能目录外的加载路径不会被当成写入目标。
 */
function resolveSkillRoot(options) {
  const opts = options || {};
  const name = String(opts.name || "");
  const scope = String(opts.scope || "auto").toLowerCase();
  const projectRoot = opts.projectSkillsRoot ? normalizePath(opts.projectSkillsRoot) : "";
  const configRoot = opts.configRoot ? normalizePath(opts.configRoot) : "";
  const globalRoot = opts.globalRoot ? normalizePath(opts.globalRoot) : "";
  const known = [projectRoot, configRoot, globalRoot].filter(Boolean);
  const isKnown = (root) => known.some((k) => samePath(k, root));

  if (scope === "global" && globalRoot) {
    return { root: globalRoot, scope: "global", source: "scope:global" };
  }
  if (scope === "project") {
    if (projectRoot) return { root: projectRoot, scope: "project", source: "scope:project" };
    if (configRoot) return { root: configRoot, scope: scopeOfRoot(configRoot, globalRoot), source: "scope:project" };
  }

  const candidates = [];
  const loadedRoot = rootFromSkillFile(opts.loadedPath, name);
  if (loadedRoot && isKnown(loadedRoot)) candidates.push({ root: loadedRoot, source: "loaded" });
  if (projectRoot) candidates.push({ root: projectRoot, source: "project-root" });
  if (configRoot) candidates.push({ root: configRoot, source: "config" });
  if (globalRoot) candidates.push({ root: globalRoot, source: "global" });

  const seen = new Set();
  for (const candidate of candidates) {
    const key = canonical(candidate.root);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (isFile(joinPosix(candidate.root, name, "SKILL.md"))) {
      return {
        root: candidate.root,
        scope: scopeOfRoot(candidate.root, globalRoot),
        source: candidate.source,
      };
    }
  }

  const fallback = configRoot || globalRoot || projectRoot;
  if (!fallback) return null;
  return { root: fallback, scope: scopeOfRoot(fallback, globalRoot), source: "config-fallback" };
}

/** 当前会话受保护的技能根：全局根 + 项目根（按 cwd 向上解析）。 */
function protectedRoots(options) {
  const opts = options || {};
  const list = [];
  if (opts.globalRoot) list.push(normalizePath(opts.globalRoot));
  const projectDir = opts.projectDir || findProjectRoot(opts.cwd || "", { home: opts.home });
  if (projectDir) list.push(skillsRootOf(projectDir));
  const seen = new Set();
  const roots = [];
  for (const root of list) {
    const key = canonical(root);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  return roots;
}

module.exports = {
  normalizePath,
  canonical,
  samePath,
  isInside,
  joinPosix,
  skillsRootOf,
  findProjectRoot,
  rootFromSkillFile,
  scopeOfRoot,
  resolveSkillRoot,
  protectedRoots,
};
