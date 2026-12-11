"use strict";

/**
 * Learned-skill store. Used by both the sidecar extension and the plugin
 * process. Writes SKILL.md as a direct child of ~/.agents/skills/<name>/ so
 * PI-Desktop's Skills UI can see it. Bookkeeping lives in .skill-learning/.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const skillAudit = require("./skill-audit.js");

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME = 64;
const MAX_DESC = 240;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_ACTIVE = 80;
const MAX_HISTORY = 20;
const MAX_REPAIR_RECORDS = 200;
const SUPPORT_DIRS = new Set(["references", "templates", "scripts"]);
const INCIDENT_NAME_RE = /^(fix|debug|audit|hotfix)-|-\d{3,}$|pr-\d+/i;

const DEFAULT_CONFIG = {
  enabled: true,
  reviewEnabled: true,
  reviewAfterToolCalls: 10,
  minReviewIntervalSec: 120,
  scope: "global",
  writeApproval: "notify",
  modelKey: "",
  maxQueue: 2,
  maxSkills: MAX_ACTIVE,
};

function homedir() {
  return os.homedir();
}

function learnedRoot(config, workspace) {
  const scope = config?.scope === "project" ? "project" : "global";
  let root;
  if (scope === "project" && workspace) {
    root = path.join(workspace, ".agents", "skills");
  } else {
    root = path.join(homedir(), ".agents", "skills");
  }
  if (path.basename(root) === "learned") root = path.dirname(root);
  return root;
}

function metaDir(root) {
  return path.join(root, ".skill-learning");
}

function queueDir(root) {
  return path.join(metaDir(root), "queue");
}

function archiveDir(root) {
  return path.join(metaDir(root), "archive");
}

function usagePath(root) {
  return path.join(metaDir(root), "usage.json");
}

function configPath(root) {
  return path.join(metaDir(root), "config.json");
}

function isManagedName(root, name) {
  const entry = loadUsage(root)[name];
  return Boolean(entry && (entry.created_by === "agent" || entry.created_by === "user") && !entry.archived_at);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * 原子替换写：临时文件写完并 fsync 后，用 rename 直接覆盖目标文件。
 * rename 要么整体成功、要么原文件原封不动；绝不先 unlink 再换、也不走 copy 回退
 * （那会在失败时丢原文件或让别人读到半截内容）。
 * 若目标位于 .skill-learning/ 下，先校验逐级路径不含符号链接且未逃逸根目录。
 */
function atomicWrite(file, data, options) {
  const fence = options && typeof options.fence === "function" ? options.fence : null;
  let cur = path.resolve(file);
  while (cur && path.dirname(cur) !== cur) {
    if (path.basename(cur) === ".skill-learning") {
      assertSafeMetaPath(path.dirname(cur), file);
      break;
    }
    cur = path.dirname(cur);
  }
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, data, "utf8");
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
  fs.closeSync(fd);
  try {
    if (fence) fence();
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * 跨进程写锁（Owner 目录 + 租约协议）。
 * sidecar extension 与插件进程共享同一份技能目录，进程内的同步调用不足以让
 * “读取 → 校验摘要 → 备份 → 写入”串行。
 * 互斥门闩采用 .skill-learning/locks/<key>.lock.d 目录（mkdir 原子抢锁）+ 目录内
 * 绑定 token 的 owner-<hash>.json 租约文件，同时维护 <key>.lock 兼容文件：
 * 释放与陈旧锁回收只操作与目标 token 绑定的 owner 文件，绝不把当前新 owner 的锁
 * 从规范路径移走，从而彻底消除三进程交错下的误删竞态。
 */
function locksDir(root) {
  return path.join(metaDir(root), "locks");
}

const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;
/** 持锁期间按这个间隔刷新 mtime，长操作不会因为“看起来没动”被判成崩溃残留。 */
const LOCK_HEARTBEAT_MS = 3000;
/** 同一进程内的重入计数：嵌套调用不会自己把自己锁死。 */
const heldLocks = new Map();
/** 清理 .release-* / .stale-* 失败时暂存待清理路径，供后续安全回收。 */
const pendingLockCleanups = new Set();

function safeUnlinkLockTemp(file) {
  const resolved = path.resolve(String(file || ""));
  try {
    fs.unlinkSync(file);
    pendingLockCleanups.delete(resolved);
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      pendingLockCleanups.delete(resolved);
      return true;
    }
    pendingLockCleanups.add(resolved);
    return false;
  }
}

function getPendingLockCleanups() {
  return Array.from(pendingLockCleanups);
}

/** 清理上次删除失败或超过 staleMs 遗留的 .release-* / .stale-* 孤儿临时文件。 */
function cleanupOrphanLockFiles(dir, staleMs = LOCK_STALE_MS) {
  const resolvedDir = path.resolve(dir);
  const now = Date.now();
  for (const pending of Array.from(pendingLockCleanups)) {
    if (path.dirname(pending) === resolvedDir) safeUnlinkLockTemp(pending);
  }
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!/\.lock\.(?:release|stale)-/.test(name)) continue;
    const full = path.join(dir, name);
    const resolved = path.resolve(full);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      pendingLockCleanups.delete(resolved);
      continue;
    }
    if (!st.isFile()) continue;
    if (pendingLockCleanups.has(resolved) || now - st.mtimeMs >= staleMs) {
      safeUnlinkLockTemp(full);
    }
  }
}

/** 同步等待，避免抢锁循环空转占满 CPU。 */
function sleepSync(ms) {
  const span = Math.max(1, Math.floor(Number(ms) || 1));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, span);
  } catch {
    const end = Date.now() + span;
    while (Date.now() < end) {
      /* spin fallback */
    }
  }
}

/** 刷新某个锁的 mtime；锁已易主则记录丢失并什么都不做。 */
function touchLock(file, token, state) {
  try {
    if (state && state.ownerFile && readLockToken(state.ownerFile) !== token) {
      state.lost = true;
      return;
    }
    if (readLockToken(file) !== token) {
      if (state) state.lost = true;
      return;
    }
    const now = new Date();
    if (state && state.ownerFile) fs.utimesSync(state.ownerFile, now, now);
    fs.utimesSync(file, now, now);
  } catch {
    if (state) state.lost = true;
    /* 锁已不在自己手里 */
  }
}

/** 同步刷新本进程持有的所有锁，供阻塞等待期间调用。 */
function touchHeldLocks() {
  for (const state of heldLocks.values()) {
    const release = state && state.release;
    if (release && release.file) touchLock(release.file, release.token, release.state);
  }
}

function lockFilePath(root, key) {
  // 锁名只允许安全字符，避免把技能名直接拼进路径。
  const safeKey = String(key).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  return path.join(locksDir(root), `${safeKey}.lock`);
}

function lockDirPath(file) {
  return `${file}.d`;
}

function ownerFileName(token) {
  const hash = crypto.createHash("sha256").update(String(token), "utf8").digest("hex").slice(0, 16);
  return `owner-${hash}.json`;
}

function ownerFilePath(file, token) {
  return path.join(lockDirPath(file), ownerFileName(token));
}

function findFirstOwnerFile(dir) {
  try {
    const names = fs.readdirSync(dir).filter((n) => n.startsWith("owner-") && n.endsWith(".json")).sort();
    return names.length ? path.join(dir, names[0]) : "";
  } catch {
    return "";
  }
}

/** 读取锁文件里的持有者 token；读不到或格式不对返回空字符串。 */
function readLockToken(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return raw && typeof raw.token === "string" ? raw.token : "";
  } catch {
    const dir = lockDirPath(file);
    const first = findFirstOwnerFile(dir);
    if (!first) return "";
    try {
      const raw = JSON.parse(fs.readFileSync(first, "utf8"));
      return raw && typeof raw.token === "string" ? raw.token : "";
    } catch {
      return "";
    }
  }
}

/**
 * 只释放仍属于自己的锁：
 * - Owner 目录协议：只检查/移走当前 token 专属的 owner-<hash>.json；若已被他人接管，
 *   该文件不存在，立即返回 false，绝不把当前 owner 的锁从规范路径移走。
 * - 兼容无目录的旧单文件测试：先快速验证 token 不匹配则直接返回 false，再原子 rename 复核删除。
 */
function releaseLockFile(file, token) {
  const dir = lockDirPath(file);
  let dirExists = false;
  try {
    dirExists = fs.lstatSync(dir).isDirectory();
  } catch {
    dirExists = false;
  }
  if (dirExists) {
    const ownerFile = ownerFilePath(file, token);
    if (!fs.existsSync(ownerFile)) return false;
    const aside = `${file}.release-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.renameSync(ownerFile, aside);
    } catch {
      return false;
    }
    if (readLockToken(aside) !== token) {
      try {
        fs.linkSync(aside, ownerFile);
      } catch {
        /* ignore */
      }
      safeUnlinkLockTemp(aside);
      return false;
    }
    const cleaned = safeUnlinkLockTemp(aside);
    // 此时 lockDir 仍在规范路径占位，其他正常 worker 无法进入；仅当兼容文件仍属于自己时才清理。
    try {
      if (fs.existsSync(file) && readLockToken(file) === token) {
        fs.unlinkSync(file);
      }
    } catch {
      /* ignore */
    }
    try {
      fs.rmdirSync(dir);
    } catch {
      /* 非空说明仍有并发残留，不强删 */
    }
    return cleaned;
  }

  if (readLockToken(file) !== token) return false;
  const aside = `${file}.release-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(file, aside);
  } catch {
    return false;
  }
  if (readLockToken(aside) !== token) {
    try {
      fs.linkSync(aside, file);
    } catch {
      /* 原路径已被新锁占用：恢复失败，不覆盖新锁 */
    }
    safeUnlinkLockTemp(aside);
    return false;
  }
  return safeUnlinkLockTemp(aside);
}

function lockFileSnapshot(file, ownerFile) {
  try {
    const st = fs.statSync(file);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const token = raw && typeof raw.token === "string" ? raw.token : "";
    return { token, mtimeMs: st.mtimeMs, size: st.size, ownerFile: ownerFile || "", emptyDir: false };
  } catch {
    try {
      const st = fs.statSync(file);
      return { token: "", mtimeMs: st.mtimeMs, size: st.size, ownerFile: ownerFile || "", emptyDir: false };
    } catch {
      return null;
    }
  }
}

/** 锁文件的快照：优先读 owner 目录内具名租约文件；兼容旧单文件。 */
function lockSnapshot(file) {
  const dir = lockDirPath(file);
  try {
    const dst = fs.lstatSync(dir);
    if (dst.isDirectory()) {
      const ownerFile = findFirstOwnerFile(dir);
      if (ownerFile) return lockFileSnapshot(ownerFile, ownerFile);
      return { token: "", mtimeMs: dst.mtimeMs, size: 0, ownerFile: "", emptyDir: true };
    }
  } catch {
    /* 无目录，回退单文件 */
  }
  return lockFileSnapshot(file, "");
}

function sameLockSnapshot(a, b) {
  return Boolean(
    a &&
      b &&
      a.token === b.token &&
      a.mtimeMs === b.mtimeMs &&
      a.size === b.size &&
      Boolean(a.emptyDir) === Boolean(b.emptyDir) &&
      (a.ownerFile || "") === (b.ownerFile || ""),
  );
}

/**
 * 回收陈旧锁：
 * - Owner 目录协议：只移动 expected 指向的那一个 owner-<hash>.json 到隔离名复核；
 *   若已被其他 owner 替换（ownerFile 已不存在），立即返回 false，绝不把当前 owner 的锁
 *   从规范路径移走；若心跳刚落盘（活锁），因 lockDir 始终留在原位，恢复 ownerFile 时
 *   第三个进程绝对无法插入。
 * - 删除临时文件失败时保留待清理状态并标记 reclaimStaleLock.lastCleanupIncomplete。
 */
function reclaimStaleLock(file, expected) {
  reclaimStaleLock.lastCleanupIncomplete = false;
  const dir = lockDirPath(file);
  if (expected && expected.emptyDir) {
    try {
      const dst = fs.lstatSync(dir);
      if (!dst.isDirectory() || dst.mtimeMs !== expected.mtimeMs) return false;
      if (fs.readdirSync(dir).length > 0) return false;
      fs.rmdirSync(dir);
      return true;
    } catch {
      return false;
    }
  }

  let dirExists = false;
  try {
    dirExists = fs.lstatSync(dir).isDirectory();
  } catch {
    dirExists = false;
  }
  if (dirExists) {
    const targetOwner =
      (expected && expected.ownerFile) ||
      (expected && expected.token ? ownerFilePath(file, expected.token) : findFirstOwnerFile(dir));
    if (!targetOwner || !fs.existsSync(targetOwner)) return false;
    const aside = `${file}.stale-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.renameSync(targetOwner, aside);
    } catch {
      return false;
    }
    if (expected && !sameLockSnapshot(lockFileSnapshot(aside, targetOwner), expected)) {
      try {
        fs.linkSync(aside, targetOwner);
      } catch {
        /* ignore */
      }
      if (!safeUnlinkLockTemp(aside)) reclaimStaleLock.lastCleanupIncomplete = true;
      return false;
    }
    if (!safeUnlinkLockTemp(aside)) reclaimStaleLock.lastCleanupIncomplete = true;
    try {
      if (fs.existsSync(file) && (!expected || !expected.token || readLockToken(file) === expected.token)) {
        fs.unlinkSync(file);
      }
    } catch {
      /* ignore */
    }
    try {
      fs.rmdirSync(dir);
    } catch {
      /* ignore */
    }
    return true;
  }

  if (expected && expected.token && readLockToken(file) !== expected.token) return false;
  const aside = `${file}.stale-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(file, aside);
  } catch {
    return false;
  }
  if (expected && !sameLockSnapshot(lockFileSnapshot(aside, ""), expected)) {
    try {
      fs.linkSync(aside, file);
    } catch {
      /* 原路径已被新锁占用：恢复失败，不覆盖新锁 */
    }
    if (!safeUnlinkLockTemp(aside)) reclaimStaleLock.lastCleanupIncomplete = true;
    return false;
  }
  if (!safeUnlinkLockTemp(aside)) reclaimStaleLock.lastCleanupIncomplete = true;
  return true;
}
reclaimStaleLock.lastCleanupIncomplete = false;

function acquireLockFile(root, key, options) {
  const opts = options && typeof options === "object" ? options : {};
  const waitMs = Number.isFinite(Number(opts.waitMs)) ? Math.max(0, Number(opts.waitMs)) : LOCK_TIMEOUT_MS;
  const staleMs = Number.isFinite(Number(opts.staleMs)) ? Math.max(1, Number(opts.staleMs)) : LOCK_STALE_MS;
  const ldir = locksDir(root);
  assertSafeMetaPath(root, ldir);
  ensureDir(ldir);
  cleanupOrphanLockFiles(ldir, staleMs);
  const file = lockFilePath(root, key);
  const dir = lockDirPath(file);
  // token 让“释放”能验证持有者，PID 只用于排查。
  const token = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const ownerFile = ownerFilePath(file, token);
  const beatMs = Math.min(LOCK_HEARTBEAT_MS, Math.max(200, Math.floor(staleMs / 3)));
  const deadline = Date.now() + waitMs;
  // 陈旧判定要求连续两次观察到同一份锁快照（token/mtime 不变）才回收。
  let staleSnap = null;
  let staleStreak = 0;
  for (;;) {
    let acquired = false;
    const externalLegacyPresent = fs.existsSync(file) && !fs.existsSync(dir);
    if (!externalLegacyPresent) {
      try {
        fs.mkdirSync(dir);
        if (fs.existsSync(file)) {
          // 刚建门闩时发现外部测试写入的裸 .lock 文件：退回等待/陈旧回收流程。
          try {
            fs.rmdirSync(dir);
          } catch {
            /* ignore */
          }
        } else {
          try {
            const fd = fs.openSync(ownerFile, "wx");
            try {
              fs.writeSync(fd, JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() }));
            } finally {
              fs.closeSync(fd);
            }
            const cfd = fs.openSync(file, "w");
            try {
              fs.writeSync(cfd, JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() }));
            } finally {
              fs.closeSync(cfd);
            }
            acquired = true;
          } catch (innerErr) {
            try {
              if (fs.existsSync(ownerFile)) fs.unlinkSync(ownerFile);
            } catch {
              /* ignore */
            }
            try {
              fs.rmdirSync(dir);
            } catch {
              /* ignore */
            }
            if (!innerErr || (innerErr.code !== "ENOENT" && innerErr.code !== "EEXIST")) throw innerErr;
          }
        }
      } catch (err) {
        if (!err || err.code !== "EEXIST") throw err;
      }
    }

    if (acquired) {
      const lockState = { file, lockDir: dir, ownerFile, token, lost: false };
      const heartbeat = setInterval(() => touchLock(file, token, lockState), beatMs);
      // 不能让心跳把宿主进程钉住。
      if (typeof heartbeat.unref === "function") heartbeat.unref();
      const release = () => {
        clearInterval(heartbeat);
        releaseLockFile(file, token);
      };
      // 供 touchHeldLocks 同步刷新 mtime（等待别的锁时事件循环会被挡住）。
      release.file = file;
      release.token = token;
      release.state = lockState;
      return release;
    }

    const snap = lockSnapshot(file);
    let stale = false;
    if (snap && Date.now() - snap.mtimeMs > staleMs) {
      stale = true;
      if (sameLockSnapshot(staleSnap, snap)) staleStreak += 1;
      else {
        staleSnap = snap;
        staleStreak = 1;
      }
    } else {
      staleSnap = null;
      staleStreak = 0;
    }
    if (stale && staleStreak >= 2) {
      if (reclaimStaleLock(file, snap)) continue;
      // 回收被拒绝（心跳刚落盘或已易主）或恢复失败：重新观察，不沿用旧快照。
      staleSnap = null;
      staleStreak = 0;
    }
    if (Date.now() >= deadline) {
      throw new Error(`write lock timeout: "${key}" is held by another process; retry shortly`);
    }
    // sleepSync 会挡住事件循环，跟在后面的 await 心跳不会触发；
    // 这里同步刷新本进程已持有的锁，避免“持 A 等 B”时 A 被判成陈旧锁。
    if (!opts.skipHeldCheck) {
      touchHeldLocks();
      if (heldLockLost()) {
        throw new Error(
          `write lock lost while waiting for "${key}": a previously held lock was reclaimed by another process; aborting`,
        );
      }
    }
    sleepSync(25);
  }
}

function assertReleaseStateIntact(release) {
  const state = release && release.state;
  if (!state) throw new Error("write lock lost: missing lock state");
  const ownerLost = state.ownerFile && readLockToken(state.ownerFile) !== state.token;
  const fileLost = readLockToken(state.file) !== state.token;
  if (state.lost || ownerLost || fileLost) {
    state.lost = true;
    throw new Error(
      `write lock lost: lock file ${state.file} was reclaimed or replaced by another process; aborting write`,
    );
  }
}

function assertLockIntact(root, key) {
  const mapKey = `${path.resolve(root)}|${key}`;
  const held = heldLocks.get(mapKey);
  if (!held || !held.release) {
    throw new Error(`write lock lost: lock "${key}" is not held by this process; aborting write`);
  }
  assertReleaseStateIntact(held.release);
}

function isLockHeldIntact(root, key) {
  try {
    assertLockIntact(root, key);
    return true;
  } catch {
    return false;
  }
}

/**
 * 在有效技能锁保护下执行回滚：
 * - 若原持有的技能锁仍完好，直接在原锁保护下执行（并透传 lockFence）；
 * - 若原锁已丢失，尝试短超时重新获取一把独立的新技能锁；若能拿到则在新锁保护下安全比较并回滚，
 *   若拿不到（说明正被后继进程占用或存在冲突锁）则抛出失败，由调用方跳过正文回滚，绝不无锁写回。
 */
function runWithSkillRollbackLock(root, name, fn, options) {
  const opts = options && typeof options === "object" ? options : {};
  const key = `skill-${name}`;
  const mapKey = `${path.resolve(root)}|${key}`;
  const existing = heldLocks.get(mapKey);
  if (existing && existing.release) {
    let intact = false;
    try {
      assertReleaseStateIntact(existing.release);
      intact = true;
    } catch {
      intact = false;
    }
    if (intact) {
      return fn(() => assertReleaseStateIntact(existing.release));
    }
  }
  const reacquired = acquireLockFile(root, key, {
    waitMs: Number.isFinite(Number(opts.waitMs)) ? Number(opts.waitMs) : 50,
    staleMs: LOCK_STALE_MS,
    skipHeldCheck: true,
  });
  try {
    const lockFence = () => assertReleaseStateIntact(reacquired);
    lockFence();
    return fn(lockFence);
  } finally {
    reacquired();
  }
}

/**
 * 校验本进程持有的所有锁仍属于自己（token 在磁盘上与心跳状态一致）。
 * 锁若已被别的进程回收易主（心跳置 lost，或磁盘 token 已不是自己的），立即抛错，
 * 调用方据此中止尚未落盘的写入或在其事务补偿范围内回滚，避免两个写者同时进入临界区。
 */
function assertHeldLocksIntact() {
  for (const held of heldLocks.values()) {
    if (!held || !held.release || !held.release.state) continue;
    assertReleaseStateIntact(held.release);
  }
}

function heldLockLost() {
  try {
    assertHeldLocksIntact();
    return false;
  } catch {
    return true;
  }
}

function enterLock(root, key, options) {
  const mapKey = `${path.resolve(root)}|${key}`;
  const held = heldLocks.get(mapKey);
  if (held) {
    held.depth += 1;
    return () => {
      held.depth -= 1;
      if (held.depth === 0 && heldLocks.get(mapKey) === held) {
        heldLocks.delete(mapKey);
        held.release();
      }
    };
  }
  const state = { depth: 1, release: acquireLockFile(root, key, options) };
  heldLocks.set(mapKey, state);
  return () => {
    state.depth -= 1;
    if (state.depth === 0 && heldLocks.get(mapKey) === state) {
      heldLocks.delete(mapKey);
      state.release();
    }
  };
}

const activeCommitFences = [];

function assertCommitFence() {
  for (const fence of activeCommitFences) {
    if (typeof fence === "function") fence();
  }
}

function withLock(root, key, fn, options) {
  const opts = options && typeof options === "object" ? options : {};
  const release = enterLock(root, key, opts);
  try {
    // 进入临界区前先确认此前持有的锁（尤其是外层锁）没有被易主；
    // 补偿回滚路径显式传入 skipHeldCheck 时，允许持内层元数据锁完成回滚。
    if (!opts.skipHeldCheck) {
      assertHeldLocksIntact();
      assertCommitFence();
    }
  } catch (err) {
    release();
    throw err;
  }
  try {
    // 不在 fn() 返回后由 withLock 抛锁丢失异常，避免绕过调用方内部的 try/catch 补偿逻辑；
    // 各写操作均在自己的事务范围最后校验 assertHeldLocksIntact() 与 assertCommitFence()。
    return fn();
  } finally {
    release();
  }
}

function withSkillLock(root, name, fn, options) {
  return withLock(root, `skill-${name}`, fn, options);
}
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** 技能内容的短摘要，用于发现“读到的版本”和“要写的版本”不一致。 */
function skillDigest(content) {
  return crypto.createHash("sha256").update(String(content), "utf8").digest("hex").slice(0, 16);
}

/** 读取文件摘要；文件不存在或不可读时返回空字符串。 */
function fileDigest(file) {
  try {
    return skillDigest(fs.readFileSync(file, "utf8"));
  } catch {
    return "";
  }
}

function historyDir(root, name) {
  return path.join(metaDir(root), "history", name);
}

function repairsPath(root) {
  return path.join(metaDir(root), "repairs.json");
}

/** 路径相等比较：Windows 下忽略大小写，其余平台按 resolve 结果精确比较。 */
function samePath(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(String(a));
  const rb = path.resolve(String(b));
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/** usage.json 中单个技能条目的快照，供元数据写入失败时恢复。 */
function snapshotUsageEntry(root, name) {
  const entry = loadUsage(root)[name];
  return entry && typeof entry === "object" ? JSON.parse(JSON.stringify(entry)) : null;
}

function restoreUsageEntry(root, name, snap, options) {
  const opts = options && typeof options === "object" ? options : { skipHeldCheck: true };
  const lockOpts = { ...opts, skipHeldCheck: opts.skipHeldCheck !== false };
  withLock(
    root,
    "usage",
    () => {
      const usage = loadUsage(root);
      const cur = usage[name];
      if (opts.expectedWritten !== undefined && !deepEqual(cur || null, opts.expectedWritten)) {
        throw new Error(`skip usage rollback for "${name}": entry was modified by a newer owner`);
      }
      if (snap === null) delete usage[name];
      else usage[name] = snap;
      saveUsage(root, usage, { fence: () => assertLockIntact(root, "usage") });
    },
    lockOpts,
  );
}

/**
 * 把已写文件回滚到基准版本：原本存在则写回原文，不存在则删掉新文件。
 * 若提供 expectedWritten，则仅当磁盘当前内容仍等于本事务刚写入的内容时才允许回滚，
 * 绝不在失租或后继 owner 已提交新内容后把文件倒退回旧基线；
 * 同时支持在 atomicWrite 最终 rename 前校验 lockFence，避免无锁比较-写回窗口。
 */
function rollbackFile(dest, existed, base, expectedWritten, fence) {
  if (fence) fence();
  if (expectedWritten !== undefined) {
    const disk = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : null;
    if (disk !== expectedWritten) {
      throw new Error(`skip rollback of ${path.basename(dest)}: target was modified by a newer owner`);
    }
  }
  if (existed) {
    atomicWrite(dest, base, fence ? { fence } : undefined);
  } else if (fs.existsSync(dest)) {
    if (fence) fence();
    fs.unlinkSync(dest);
  }
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
  }
  return true;
}

/**
 * 递归采集技能目录结构与文件内容摘要快照（fail-closed）：
 * 任意读取失败、超过深度/条目上限或根目录异常时 complete=false，
 * 失锁后的目录回滚只能在新锁内确认完整快照完全一致时才允许搬回。
 */
function snapshotSkillDir(dir, options) {
  const maxEntries = Number.isFinite(Number(options?.maxEntries)) ? Number(options.maxEntries) : 2000;
  const maxDepth = Number.isFinite(Number(options?.maxDepth)) ? Number(options.maxDepth) : 16;
  const entries = [];
  let complete = true;
  let rootType = null;
  try {
    const rootSt = fs.lstatSync(dir);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      return { complete: false, rootType: rootSt.isSymbolicLink() ? "symlink" : "other", entries: [] };
    }
    rootType = "dir";
  } catch {
    return { complete: false, rootType: "missing", entries: [] };
  }
  const walk = (curDir, relDir, depth) => {
    if (!complete) return;
    if (depth > maxDepth) {
      complete = false;
      return;
    }
    let items;
    try {
      items = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      if (!complete) return;
      if (entries.length >= maxEntries) {
        complete = false;
        return;
      }
      const rel = relDir ? `${relDir}/${item.name}` : item.name;
      const full = path.join(curDir, item.name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        complete = false;
        return;
      }
      if (st.isSymbolicLink()) {
        let target = "";
        try {
          target = fs.readlinkSync(full);
        } catch {
          complete = false;
          return;
        }
        entries.push({ rel, type: "symlink", target });
      } else if (st.isDirectory()) {
        entries.push({ rel, type: "dir" });
        walk(full, rel, depth + 1);
      } else if (st.isFile()) {
        let sha256 = "";
        try {
          sha256 = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        } catch {
          complete = false;
          return;
        }
        entries.push({ rel, type: "file", size: st.size, sha256 });
      } else {
        entries.push({ rel, type: "other" });
      }
    }
  };
  walk(dir, "", 0);
  return { complete, rootType, entries };
}

function snapshotSkillRepairs(root, name) {
  const list = readJson(repairsPath(root), []);
  if (!Array.isArray(list)) return [];
  return list.filter((entry) => entry && typeof entry === "object" && entry.name === name);
}

function hasNewerSkillRepair(beforeList, afterList) {
  const remaining = Array.isArray(beforeList) ? beforeList.slice() : [];
  const current = Array.isArray(afterList) ? afterList : [];
  for (const entry of current) {
    const idx = remaining.findIndex((item) => deepEqual(item, entry));
    if (idx < 0) return true;
    remaining.splice(idx, 1);
  }
  return false;
}

/**
 * 追加一批修复记录并保留可回滚事务句柄：
 * - 写入前先校验持锁完整与元数据路径安全；
 * - 记录追加前文件是否存在及因截断淘汰的旧记录（evicted），供写入后锁丢失或后续步骤失败精确回滚。
 */
function appendRepairTx(root, entries) {
  const list0 = Array.isArray(entries) ? entries : [];
  if (!list0.length) return { appended: [], existed: true, evicted: [] };
  return withLock(root, "repairs-log", () => {
    const file = repairsPath(root);
    assertSafeMetaPath(root, file);
    assertHeldLocksIntact();
    const existed = fs.existsSync(file);
    const prev = existed ? readJson(file, []) : [];
    const list = Array.isArray(prev) ? prev : [];
    const appended = [];
    for (const fields of list0) {
      const record = JSON.parse(JSON.stringify({ at: new Date().toISOString(), ...fields }));
      list.push(record);
      appended.push(record);
    }
    const trimCount = Math.max(0, list.length - MAX_REPAIR_RECORDS);
    const evicted = list.slice(0, trimCount);
    const kept = list.slice(-MAX_REPAIR_RECORDS);
    atomicWrite(file, `${JSON.stringify(kept, null, 2)}\n`);
    return { appended, existed, evicted };
  });
}

function rollbackRepairTx(root, tx) {
  if (!tx || !Array.isArray(tx.appended) || !tx.appended.length) return;
  withLock(
    root,
    "repairs-log",
    () => {
      const file = repairsPath(root);
      assertSafeMetaPath(root, file);
      if (!fs.existsSync(file)) return;
      const cur = readJson(file, []);
      const list = Array.isArray(cur) ? cur.slice() : [];
      for (let i = tx.appended.length - 1; i >= 0; i -= 1) {
        const target = tx.appended[i];
        for (let j = list.length - 1; j >= 0; j -= 1) {
          if (deepEqual(list[j], target)) {
            list.splice(j, 1);
            break;
          }
        }
      }
      const restored = Array.isArray(tx.evicted) && tx.evicted.length
        ? tx.evicted.concat(list).slice(-MAX_REPAIR_RECORDS)
        : list.slice(-MAX_REPAIR_RECORDS);
      if (!tx.existed && restored.length === 0) {
        assertLockIntact(root, "repairs-log");
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } else {
        atomicWrite(file, `${JSON.stringify(restored, null, 2)}\n`, {
          fence: () => assertLockIntact(root, "repairs-log"),
        });
      }
    },
    { skipHeldCheck: true },
  );
}

/**
 * 一次追加本批次全部修复记录：持 repairs-log 锁读当前日志、内存追加、截断、一次原子替换。
 * 写失败时原日志文件原封不动（包括即将被截断淘汰的旧记录），不会出现写了一半的日志。
 */
function appendRepairRecords(root, entries) {
  return appendRepairTx(root, entries).appended;
}

/**
 * 写前备份：修复是覆盖写，必须留下可回滚的上一版。
 * 只保留最近 MAX_HISTORY 份，避免无限增长。
 * 备份本身写失败时直接抛错（fail closed）：没有备份就不允许覆盖正文。
 * 旧备份清理失败不影响本次写入，只忽略清理错误。
 */
function backupBeforeWrite(root, name, content) {
  const dir = historyDir(root, name);
  assertSafeMetaPath(root, dir);
  ensureDir(dir);
  const file = path.join(dir, `${Date.now()}-${skillDigest(content)}.md`);
  assertSafeMetaPath(root, file);
  fs.writeFileSync(file, content, "utf8");
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    for (const old of files.slice(0, Math.max(0, files.length - MAX_HISTORY))) {
      try {
        fs.unlinkSync(path.join(dir, old));
      } catch {
        /* 清理失败不影响本次写入 */
      }
    }
  } catch {
    /* 备份已落盘，清理失败不影响结果 */
  }
  return file;
}

/** 记录“为什么改、改前改后是什么版本”，供面板与回滚查证。 */
function recordRepairTx(root, entry) {
  return appendRepairTx(root, [entry]);
}

function recordRepair(root, entry) {
  // 修复记录的读改写同样要串行，否则两个写者会丢掉对方的记录。
  // 返回实际追加的记录对象（含时间戳）。
  return recordRepairTx(root, entry).appended[0];
}

function repairLog(root, limit = 50) {
  const list = readJson(repairsPath(root), []);
  if (!Array.isArray(list)) return [];
  return list.slice(-Math.max(1, limit)).reverse();
}

/**
 * 规范化已学技能数量上限：默认 80，0 表示无上限，正数向下取整（最小为 1），空值/负数/非法值回退默认值。
 */
function normalizeMaxSkills(value, fallback = MAX_ACTIVE) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0) return 0;
  return Math.max(1, Math.floor(n));
}

function loadConfig(root) {
  const raw = readJson(configPath(root), {});
  const merged = { ...DEFAULT_CONFIG, ...(raw && typeof raw === "object" ? raw : {}) };
  merged.maxSkills = normalizeMaxSkills(merged.maxSkills);
  return merged;
}

function saveConfig(root, config) {
  const next = { ...DEFAULT_CONFIG, ...config };
  next.maxSkills = normalizeMaxSkills(next.maxSkills);
  atomicWrite(configPath(root), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/**
 * 读取生效配置：先读取全局插件设置，若当前作用域目录存在独立 config.json 则覆盖合并。
 */
function loadEffectiveConfig(root, globalRootPath) {
  const gRoot = globalRootPath || learnedRoot({ scope: "global" });
  const base = loadConfig(gRoot);
  if (!root || path.resolve(root) === path.resolve(gRoot)) return base;
  const localRaw = readJson(configPath(root), null);
  if (!localRaw || typeof localRaw !== "object") return base;
  const merged = { ...base, ...localRaw };
  merged.maxSkills = normalizeMaxSkills(merged.maxSkills, base.maxSkills);
  return merged;
}

function loadUsage(root) {
  const raw = readJson(usagePath(root), {});
  return raw && typeof raw === "object" ? raw : {};
}

function saveUsage(root, usage, options) {
  atomicWrite(usagePath(root), `${JSON.stringify(usage, null, 2)}\n`, options);
}

function stampUsage(root, name, extra) {
  // usage.json 是整份读改写，并发 patch 不同技能也会互相覆盖。
  return withLock(root, "usage", () => {
    assertSafeMetaPath(root, usagePath(root));
    assertHeldLocksIntact();
    const usage = loadUsage(root);
    const prev = usage[name] && typeof usage[name] === "object" ? usage[name] : {};
    usage[name] = {
      created_by: prev.created_by || extra.created_by || "agent",
      created_at: prev.created_at || new Date().toISOString(),
      last_activity_at: new Date().toISOString(),
      use_count: Number(prev.use_count || 0),
      patch_count: Number(prev.patch_count || 0) + (extra.patch ? 1 : 0),
      pinned: Boolean(prev.pinned),
      ...("created_by" in extra ? { created_by: extra.created_by } : {}),
    };
    saveUsage(root, usage);
    return usage[name];
  });
}
function parseFrontmatter(content) {
  if (typeof content !== "string" || !content.startsWith("---")) {
    throw new Error("SKILL.md must start with YAML frontmatter");
  }
  const close = content.indexOf("\n---", 3);
  if (close < 0) throw new Error("frontmatter is not closed");
  const fmText = content.slice(4, close).trim();
  const body = content.slice(close + 4).replace(/^\s*\n/, "");
  const fm = {};
  for (const line of fmText.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const m = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    fm[m[1]] = v;
  }
  return { fm, body, rawFm: fmText };
}

function validateName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name) || name.length > MAX_NAME) {
    throw new Error(`invalid skill name "${name}" (lowercase hyphenated, <=${MAX_NAME})`);
  }
}

function lintsFor(name, content) {
  const lints = [];
  try {
    const { fm, body } = parseFrontmatter(content);
    const desc = String(fm.description || "");
    if (desc.length > MAX_DESC) lints.push(`description is ${desc.length} chars (cap ${MAX_DESC})`);
    if (desc.length > 120) lints.push("description is long; keep it under 120 chars so the catalog stays small");
    if (!fm.description) lints.push("missing description");
    if (fm.name && fm.name !== name) lints.push(`frontmatter name "${fm.name}" differs from directory name "${name}"`);
    if (!/(^|\n)##\s*(Pitfalls|陷阱|禁止|注意)/i.test(body)) lints.push("missing Pitfalls / 陷阱 section");
    if (!/(^|\n)##\s*(Verification|验证|验收)/i.test(body)) lints.push("missing Verification / 验证 section");
  } catch (err) {
    lints.push(String(err.message || err));
  }
  if (INCIDENT_NAME_RE.test(name)) lints.push("name looks like a one-off incident; prefer a class-level name");
  if (Buffer.byteLength(content, "utf8") > 80 * 1024) lints.push("SKILL.md is large; move depth into references/");
  return lints;
}

function structureErrors(content) {
  const errors = [];
  let body = "";
  try {
    ({ body } = parseFrontmatter(content));
  } catch (err) {
    return [String(err.message || err)];
  }
  if (body.trim().length < 800) {
    errors.push(
      "body too thin (<800 chars). Write When to Use, numbered Procedure with verbatim commands, Pitfalls, and Verification — not a session recap.",
    );
  }
  if (!/(^|\n)##\s*(When to Use|何时)/i.test(body)) {
    errors.push('missing "## When to Use" or "## 何时…"');
  }
  if (!/(^|\n)##\s*(Procedure|How to Run|工作流程|步骤)/i.test(body)) {
    errors.push('missing "## Procedure" or "## 工作流程"');
  }
  return errors;
}

function skillDir(root, name) {
  validateName(name);
  return path.join(root, name);
}

function skillFile(root, name) {
  return path.join(skillDir(root, name), "SKILL.md");
}

function assertInsideLearned(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(target);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("path escapes the skills directory");
  }
  const parts = rel ? rel.split(path.sep) : [];
  if (parts.includes(".skill-learning")) {
    throw new Error("refuse to write into .skill-learning/");
  }

  let physicalRoot;
  try {
    physicalRoot = fs.realpathSync(resolvedRoot);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  let current = physicalRoot;
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("symbolic links are not allowed in learned skill paths");
    }
    const physical = fs.realpathSync(current);
    const physicalRel = path.relative(physicalRoot, physical);
    if (physicalRel.startsWith("..") || path.isAbsolute(physicalRel)) {
      throw new Error("path escapes the skills directory");
    }
    current = physical;
  }
}

/**
 * 校验 .skill-learning 下的元数据路径（archive / history / locks / usage / repairs 等）：
 * 从 .skill-learning 起逐级检查都不是符号链接或 junction，且真实物理路径严格位于根目录下。
 */
function assertSafeMetaPath(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedMeta = path.resolve(metaDir(root));
  const resolved = path.resolve(target);
  const relMeta = path.relative(resolvedMeta, resolved);
  if (relMeta.startsWith("..") || path.isAbsolute(relMeta)) {
    throw new Error("path escapes .skill-learning metadata directory");
  }

  let physicalRoot;
  try {
    physicalRoot = fs.realpathSync(resolvedRoot);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  const relFromRoot = path.relative(resolvedRoot, resolved);
  const parts = relFromRoot ? relFromRoot.split(path.sep) : [];
  let current = physicalRoot;
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("symbolic links are not allowed in .skill-learning metadata paths");
    }
    const physical = fs.realpathSync(current);
    const physicalRel = path.relative(physicalRoot, physical);
    if (!physicalRel || physicalRel.startsWith("..") || path.isAbsolute(physicalRel)) {
      throw new Error("path escapes the skills directory");
    }
    current = physical;
  }
}
function listActive(root) {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith(".") && NAME_RE.test(d.name))
    .map((d) => d.name)
    .filter((name) => fs.existsSync(skillFile(root, name)));
}

function readSkill(root, name) {
  const file = skillFile(root, name);
  assertInsideLearned(root, file);
  if (!fs.existsSync(file)) throw new Error(`skill "${name}" not found`);
  return fs.readFileSync(file, "utf8");
}

function listManaged(root) {
  return listActive(root).filter((name) => isManagedName(root, name));
}

function assertManaged(root, name) {
  if (!isManagedName(root, name)) {
    throw new Error(
      `skill "${name}" is not managed by skill-learning; will not modify a Skills-UI skill we did not create`,
    );
  }
}

function ensureZixiTag(content) {
  const close = content.indexOf("\n---", 3);
  if (close < 0) return content;
  const head = content.slice(0, close);
  const tail = content.slice(close);
  if (/自习/.test(head) && /^tags:/m.test(head)) return content;
  if (/^tags:/m.test(head)) {
    return (
      head.replace(/^tags:\s*\[([^\]]*)\]/m, (full, inner) => {
        const items = inner
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.some((x) => x.includes("自习"))) return full;
        items.push('"自习"');
        return `tags: [${items.join(", ")}]`;
      }) + tail
    );
  }
  return `${head}\ntags: ["自习"]${tail}`;
}

function createSkill(root, { name, content, createdBy, maxSkills }, options) {
  validateName(name);
  if (path.basename(root) === "learned") root = path.dirname(root);
  if (typeof content !== "string" || !content.trim()) throw new Error("content is required");
  if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) throw new Error("SKILL.md exceeds 128 KiB");
  parseFrontmatter(content);
  const thin = structureErrors(content);
  if (thin.length) {
    throw new Error(`skill too thin (create rejected):\n- ${thin.join("\n- ")}\nRewrite with full sections and retry.`);
  }
  // 与 patch/write_file 共用同一把技能锁：否则 create 可能在 archive 之后
  // 原地重建目录，把一次删除变成“归档 + 新副本”两个版本。
  return withSkillLock(
    root,
    name,
    () => {
      if (fs.existsSync(skillFile(root, name))) {
        if (isManagedName(root, name)) throw new Error(`skill "${name}" already exists; patch it`);
        throw new Error(`name "${name}" is taken by an existing skill in the Skills UI`);
      }
      const limit = maxSkills !== undefined ? normalizeMaxSkills(maxSkills) : loadConfig(root).maxSkills;
      if (limit > 0 && listManaged(root).length >= limit) {
        throw new Error(`already have ${limit} learned skills; patch one instead`);
      }
      const dirExistedBefore = fs.existsSync(skillDir(root, name));
      assertInsideLearned(root, skillDir(root, name));
      ensureDir(skillDir(root, name));
      assertInsideLearned(root, skillFile(root, name));
      const body = ensureZixiTag(content);
      // 摘要按真正落盘的内容算，调用方可以直接拿它当 expected_hash。
      const written = body.endsWith("\n") ? body : `${body}\n`;
      const usageSnap = snapshotUsageEntry(root, name);
      const repairSnap = snapshotSkillRepairs(root, name);
      let bodyWritten = false;
      let usageWritten = false;
      let writtenUsageSnap = undefined;
      try {
        assertHeldLocksIntact();
        assertCommitFence();
        atomicWrite(skillFile(root, name), written);
        bodyWritten = true;
        writtenUsageSnap = JSON.parse(JSON.stringify(stampUsage(root, name, { created_by: createdBy || "agent" })));
        usageWritten = true;
        assertHeldLocksIntact();
        assertCommitFence();
      } catch (err) {
        // 元数据登记或锁校验失败时：先在有效技能锁保护下回滚新建正文；
        // 只有正文未写入或成功回滚删除，且 usage/repairs 未被后继提交修改时，才恢复 usage，
        // 避免“正文已删却保留指向不存在技能的托管记录”，也不误删后继 owner 的新创建记录。
        const notes = [];
        const stillOwnsLock = isLockHeldIntact(root, `skill-${name}`);
        let bodyRolledBack = false;
        if (bodyWritten) {
          try {
            runWithSkillRollbackLock(root, name, (lockFence) => {
              if (!stillOwnsLock) {
                const expectedUsage = usageWritten ? writtenUsageSnap : usageSnap;
                const curUsage = snapshotUsageEntry(root, name);
                if (!deepEqual(curUsage, expectedUsage)) {
                  throw new Error(`skip rollback of SKILL.md: usage entry was modified by a newer owner`);
                }
                if (hasNewerSkillRepair(repairSnap, snapshotSkillRepairs(root, name))) {
                  throw new Error(`skip rollback of SKILL.md: repair log was updated by a newer owner`);
                }
              }
              rollbackFile(skillFile(root, name), false, "", written, lockFence);
              bodyRolledBack = true;
              if (!dirExistedBefore) {
                try {
                  fs.rmdirSync(skillDir(root, name));
                } catch {
                  /* ignore */
                }
              }
            });
          } catch (rbErr) {
            notes.push(`rollback of SKILL.md skipped/failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        if (usageWritten) {
          if (bodyWritten && !bodyRolledBack) {
            notes.push("skipped usage rollback because SKILL.md was not rolled back");
          } else {
            try {
              restoreUsageEntry(root, name, usageSnap, {
                skipHeldCheck: true,
                expectedWritten: stillOwnsLock ? undefined : writtenUsageSnap,
              });
            } catch (rbErr) {
              notes.push(`rollback of usage failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
            }
          }
        }
        const suffix = notes.length ? `; ${notes.join("; ")}` : "";
        throw new Error(`${String(err && err.message ? err.message : err)}${suffix}`);
      }
      return { ok: true, name, path: skillFile(root, name), digest: skillDigest(written), lints: lintsFor(name, body) };
    },
    options,
  );
}

/** 把一条 patch 应用到内存内容；不读盘、不写盘。 */
function applyPatchToContent(current, { oldString, newString }) {
  if (typeof oldString !== "string" || !oldString) throw new Error("old_string is required");
  if (typeof newString !== "string") throw new Error("new_string is required");
  if (oldString === newString) throw new Error("old_string and new_string are identical");
  const count = current.split(oldString).length - 1;
  if (count === 0) throw new Error("old_string not found in SKILL.md");
  if (count > 1) throw new Error(`old_string matches ${count} times; make it unique`);
  const next = current.replace(oldString, newString);
  if (Buffer.byteLength(next, "utf8") > MAX_FILE_BYTES) throw new Error("patched SKILL.md exceeds 128 KiB");
  parseFrontmatter(next);
  return next;
}

/** 支持文件相对路径：统一分隔符并去掉开头的 ./ 与 /。 */
function normalizeSupportRel(filePath) {
  return String(filePath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^\.\//, "");
}

function supportFileParts(rel) {
  const parts = rel.split("/");
  if (!SUPPORT_DIRS.has(parts[0]) || parts.length < 2 || parts.some((p) => p === ".." || p === "" || p === ".")) {
    throw new Error("file_path must be references|templates|scripts/<file>");
  }
  return parts;
}

/**
 * 版本校验：expected_hash 必须等于被改写文件自己的当前摘要。
 * 目标是 SKILL.md 还是 references/ 下的文件由调用方决定，两者摘要不可互换。
 */
function assertExpectedHash(label, expectedHash, currentHash, exists) {
  if (!expectedHash) return;
  const wanted = String(expectedHash);
  if (!exists) {
    throw new Error(`concurrent modification: ${label} does not exist (expected ${wanted}); read it again and retry`);
  }
  if (wanted !== currentHash) {
    throw new Error(
      `concurrent modification: ${label} changed since it was read (expected ${wanted}, found ${currentHash}); read it again and retry`,
    );
  }
}

function patchSkill(root, { name, oldString, newString, expectedHash, reason, evidence, source }, options) {
  validateName(name);
  assertManaged(root, name);
  // 锁内重读 → 校验摘要 → 备份 → 写入，读完到落盘之间不让出执行权。
  return withSkillLock(
    root,
    name,
    () => {
      const current = readSkill(root, name);
      const before = skillDigest(current);
      assertExpectedHash(`skill "${name}"`, expectedHash, before, true);
      const next = applyPatchToContent(current, { oldString, newString });
      assertInsideLearned(root, skillFile(root, name));
      const backup = backupBeforeWrite(root, name, current);
      const usageSnap = snapshotUsageEntry(root, name);
      const after = skillDigest(next);
      let bodyWritten = false;
      let usageWritten = false;
      let writtenUsageSnap = undefined;
      let repairTx = null;
      try {
        assertHeldLocksIntact();
        assertCommitFence();
        atomicWrite(skillFile(root, name), next);
        bodyWritten = true;
        writtenUsageSnap = JSON.parse(JSON.stringify(stampUsage(root, name, { patch: true })));
        usageWritten = true;
        repairTx = recordRepairTx(root, {
          name,
          action: "patch",
          before,
          after,
          backup,
          reason: String(reason || "").slice(0, 500),
          evidence: String(evidence || "").slice(0, 1000),
          source: source || "agent",
          old_string: oldString.slice(0, 300),
          new_string: newString.slice(0, 300),
        });
        assertHeldLocksIntact();
        assertCommitFence();
      } catch (err) {
        // 正文或元数据失败/锁丢失：仅在有效技能锁保护下（持原锁或成功夺回新锁）校验磁盘内容仍等于本次写入后再回滚；
        // 若新锁正被其他进程占用拿不到，则跳过正文回滚，绝不做无锁“比较-写回”。
        const notes = [];
        const stillOwnsLock = isLockHeldIntact(root, `skill-${name}`);
        if (bodyWritten) {
          try {
            runWithSkillRollbackLock(root, name, (lockFence) => {
              rollbackFile(skillFile(root, name), true, current, stillOwnsLock ? undefined : next, lockFence);
            });
          } catch (rbErr) {
            notes.push(`rollback of SKILL.md skipped/failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        if (usageWritten) {
          try {
            restoreUsageEntry(root, name, usageSnap, {
              skipHeldCheck: true,
              expectedWritten: stillOwnsLock ? undefined : writtenUsageSnap,
            });
          } catch (rbErr) {
            notes.push(`rollback of usage failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        if (repairTx) {
          try {
            rollbackRepairTx(root, repairTx);
          } catch (rbErr) {
            notes.push(`rollback of repairs failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        const suffix = notes.length ? `; ${notes.join("; ")}` : "";
        throw new Error(`${String(err && err.message ? err.message : err)}${suffix}`);
      }
      return { ok: true, name, path: skillFile(root, name), digest: after, lints: lintsFor(name, next) };
    },
    options,
  );
}

/**
 * 写支持文件。expected_hash 属于该支持文件自身的内容摘要，与 SKILL.md 无关；
 * 文件当前不存在却带着摘要，同样按并发改动处理，避免保护语义前后不一致。
 * expect_missing 表示快照时这个文件不存在：此时若它已经出现，说明期间被别人创建，
 * 不能再当成“新建”直接覆盖。
 */
function writeSupportFile(root, { name, filePath, content, expectedHash, expectMissing, reason, evidence, source }, options) {
  validateName(name);
  assertManaged(root, name);
  const rel = normalizeSupportRel(filePath);
  const parts = supportFileParts(rel);
  if (typeof content !== "string") throw new Error("content is required");
  if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) throw new Error("support file exceeds 128 KiB");
  return withSkillLock(
    root,
    name,
    () => {
      if (!fs.existsSync(skillFile(root, name))) throw new Error(`skill "${name}" not found`);
      const dest = path.join(skillDir(root, name), ...parts);
      assertInsideLearned(root, dest);
      ensureDir(path.dirname(dest));
      assertInsideLearned(root, dest);
      const exists = fs.existsSync(dest);
      const previous = exists ? fs.readFileSync(dest, "utf8") : "";
      const before = exists ? skillDigest(previous) : "";
      if (expectMissing && exists) {
        throw new Error(
          `concurrent creation: ${rel} did not exist in the task snapshot but now exists (found ${before}); re-read the skill and retry`,
        );
      }
      if (exists && !expectedHash) {
        throw new Error(
          `expected_hash is required to overwrite existing support file "${rel}"; read or audit it first and pass its digest`,
        );
      }
      assertExpectedHash(rel, expectedHash, before, exists);
      const backup = exists ? backupBeforeWrite(root, name, previous) : "";
      const body = content.endsWith("\n") ? content : `${content}\n`;
      // 摘要必须对应真正落盘的内容，否则下一次带 expected_hash 的写入一定误判。
      const after = skillDigest(body);
      const usageSnap = snapshotUsageEntry(root, name);
      let bodyWritten = false;
      let usageWritten = false;
      let writtenUsageSnap = undefined;
      let repairTx = null;
      try {
        assertHeldLocksIntact();
        assertCommitFence();
        atomicWrite(dest, body);
        bodyWritten = true;
        writtenUsageSnap = JSON.parse(JSON.stringify(stampUsage(root, name, { patch: true })));
        usageWritten = true;
        repairTx = recordRepairTx(root, {
          name,
          action: "write_file",
          file: rel,
          before,
          after,
          backup,
          reason: String(reason || "").slice(0, 500),
          evidence: String(evidence || "").slice(0, 1000),
          source: source || "agent",
        });
        assertHeldLocksIntact();
        assertCommitFence();
      } catch (err) {
        const notes = [];
        const stillOwnsLock = isLockHeldIntact(root, `skill-${name}`);
        if (bodyWritten) {
          try {
            runWithSkillRollbackLock(root, name, (lockFence) => {
              rollbackFile(dest, exists, previous, stillOwnsLock ? undefined : body, lockFence);
            });
          } catch (rbErr) {
            notes.push(`rollback of ${rel} skipped/failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        if (usageWritten) {
          try {
            restoreUsageEntry(root, name, usageSnap, {
              skipHeldCheck: true,
              expectedWritten: stillOwnsLock ? undefined : writtenUsageSnap,
            });
          } catch (rbErr) {
            notes.push(`rollback of usage failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        if (repairTx) {
          try {
            rollbackRepairTx(root, repairTx);
          } catch (rbErr) {
            notes.push(`rollback of repairs failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        const suffix = notes.length ? `; ${notes.join("; ")}` : "";
        throw new Error(`${String(err && err.message ? err.message : err)}${suffix}`);
      }
      return { ok: true, name, path: dest, digest: after, lints: [] };
    },
    options,
  );
}

function archiveSkill(root, name, options) {
  validateName(name);
  assertManaged(root, name);
  // 归档与 patch/write_file 抢同一把技能锁：否则 rename 与“按原路径重建目录”
  // 会同时成功，留下归档旧版 + 根目录新副本两个版本。
  return withSkillLock(
    root,
    name,
    () => {
      const src = skillDir(root, name);
      assertInsideLearned(root, src);
      if (!fs.existsSync(src)) throw new Error(`skill "${name}" not found`);
      const archRoot = archiveDir(root);
      assertSafeMetaPath(root, archRoot);
      ensureDir(archRoot);
      const dest = path.join(archRoot, `${name}-${Date.now()}`);
      assertSafeMetaPath(root, dest);
      const usageSnap = snapshotUsageEntry(root, name);
      const repairSnap = snapshotSkillRepairs(root, name);
      let dirSnap = null;
      let moved = false;
      let usageWritten = false;
      let writtenUsageSnap = undefined;
      try {
        assertHeldLocksIntact();
        assertCommitFence();
        dirSnap = snapshotSkillDir(src);
        assertHeldLocksIntact();
        assertCommitFence();
        fs.renameSync(src, dest);
        moved = true;
        withLock(root, "usage", () => {
          assertSafeMetaPath(root, usagePath(root));
          assertHeldLocksIntact();
          assertCommitFence();
          const usage = loadUsage(root);
          if (!usage[name]) return;
          usage[name].archived_at = new Date().toISOString();
          usage[name].archive_path = dest;
          saveUsage(root, usage);
          writtenUsageSnap = JSON.parse(JSON.stringify(usage[name]));
        });
        usageWritten = true;
        assertHeldLocksIntact();
        assertCommitFence();
      } catch (err) {
        // 元数据更新失败或锁丢失时：仅在有效技能锁保护下，且失锁后确认归档目录/usage/repairs 未被后继修改才安全搬回。
        const notes = [];
        const stillOwnsLock = isLockHeldIntact(root, `skill-${name}`);
        let dirRolledBack = false;
        if (moved) {
          try {
            runWithSkillRollbackLock(root, name, (lockFence) => {
              lockFence();
              if (!fs.existsSync(dest)) {
                throw new Error(`skip archive dir rollback for "${name}": archive target no longer exists`);
              }
              if (fs.existsSync(src)) {
                throw new Error(`skip archive dir rollback for "${name}": active directory already exists`);
              }
              if (!stillOwnsLock) {
                const curDirSnap = snapshotSkillDir(dest);
                if (!dirSnap || !dirSnap.complete || !curDirSnap || !curDirSnap.complete || !deepEqual(curDirSnap, dirSnap)) {
                  throw new Error(`skip archive dir rollback for "${name}": archive directory was modified by a newer owner`);
                }
                const expectedUsage = usageWritten && writtenUsageSnap !== undefined ? writtenUsageSnap : usageSnap;
                const curUsage = snapshotUsageEntry(root, name);
                if (!deepEqual(curUsage, expectedUsage)) {
                  throw new Error(`skip archive dir rollback for "${name}": usage entry was modified by a newer owner`);
                }
                if (hasNewerSkillRepair(repairSnap, snapshotSkillRepairs(root, name))) {
                  throw new Error(`skip archive dir rollback for "${name}": repair log was updated by a newer owner`);
                }
              }
              assertSafeMetaPath(root, dest);
              assertInsideLearned(root, src);
              lockFence();
              fs.renameSync(dest, src);
              dirRolledBack = true;
            });
          } catch (rbErr) {
            notes.push(`rollback of archive dir skipped/failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        if (usageWritten) {
          if (moved && !dirRolledBack) {
            notes.push(`skipped usage rollback for "${name}": archive directory was not rolled back`);
          } else {
            try {
              restoreUsageEntry(root, name, usageSnap, {
                skipHeldCheck: true,
                expectedWritten: stillOwnsLock ? undefined : writtenUsageSnap,
              });
            } catch (rbErr) {
              notes.push(`rollback of usage failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
            }
          }
        }
        const suffix = notes.length ? `; ${notes.join("; ")}` : "";
        throw new Error(`${String(err && err.message ? err.message : err)}${suffix}`);
      }
      return { ok: true, name, archived: dest };
    },
    options,
  );
}

/**
 * 校验归档来源：必须位于真实归档目录内（逐级无符号链接且未逃逸根目录）、
 * 是真实目录、名字与技能名匹配。不合法返回空字符串，绝不信任被篡改的 archive_path。
 */
function validatedArchiveSrc(root, name, candidate) {
  if (!candidate) return "";
  const arch = archiveDir(root);
  const resolved = path.resolve(String(candidate));
  try {
    assertSafeMetaPath(root, arch);
    assertSafeMetaPath(root, resolved);
  } catch {
    return "";
  }
  const rel = path.relative(path.resolve(arch), resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
  const base = path.basename(resolved);
  if (base !== name && !base.startsWith(`${name}-`)) return "";
  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return "";
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return "";
  let realArch;
  let realSrc;
  try {
    realArch = fs.realpathSync(arch);
    realSrc = fs.realpathSync(resolved);
  } catch {
    return "";
  }
  const realRel = path.relative(realArch, realSrc);
  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) return "";
  return realSrc;
}

function restoreSkill(root, name, options) {
  validateName(name);
  return withSkillLock(
    root,
    name,
    () => {
      const archRoot = archiveDir(root);
      assertSafeMetaPath(root, archRoot);
      const usage = loadUsage(root);
      const entry = usage[name];
      // usage 里的 archive_path 只作提示，必须过 containment 校验；不合法就走归档目录扫描。
      let src = validatedArchiveSrc(root, name, entry?.archive_path);
      if (!src && fs.existsSync(archRoot)) {
        const matches = fs
          .readdirSync(archRoot)
          .filter((d) => d === name || d.startsWith(`${name}-`))
          .sort();
        for (let i = matches.length - 1; i >= 0 && !src; i -= 1) {
          src = validatedArchiveSrc(root, name, path.join(archRoot, matches[i]));
        }
      }
      if (!src) throw new Error(`no archive for "${name}"`);
      assertSafeMetaPath(root, src);
      const dest = skillDir(root, name);
      if (fs.existsSync(dest)) throw new Error(`skill "${name}" already exists`);
      assertInsideLearned(root, dest);
      const usageSnap = snapshotUsageEntry(root, name);
      const repairSnap = snapshotSkillRepairs(root, name);
      let dirSnap = null;
      let moved = false;
      let usageWritten = false;
      let writtenUsageSnap = undefined;
      try {
        assertHeldLocksIntact();
        assertCommitFence();
        dirSnap = snapshotSkillDir(src);
        assertHeldLocksIntact();
        assertCommitFence();
        fs.renameSync(src, dest);
        moved = true;
        writtenUsageSnap = JSON.parse(JSON.stringify(stampUsage(root, name, {})));
        usageWritten = true;
        assertHeldLocksIntact();
        assertCommitFence();
      } catch (err) {
        // 失锁后即使重新抢到技能锁，也必须核对活动目录快照、usage 与 repairs 均未被后继提交改动后才允许搬回归档，
        // 否则保留活动目录与后继元数据，避免移走后继 worker 已提交的修改。
        const notes = [];
        const stillOwnsLock = isLockHeldIntact(root, `skill-${name}`);
        let dirRolledBack = false;
        if (moved) {
          try {
            runWithSkillRollbackLock(root, name, (lockFence) => {
              lockFence();
              if (!fs.existsSync(dest)) {
                throw new Error(`skip restore dir rollback for "${name}": active directory no longer exists`);
              }
              if (fs.existsSync(src)) {
                throw new Error(`skip restore dir rollback for "${name}": archive target already exists`);
              }
              if (!stillOwnsLock) {
                const curDirSnap = snapshotSkillDir(dest);
                if (!dirSnap || !dirSnap.complete || !curDirSnap || !curDirSnap.complete || !deepEqual(curDirSnap, dirSnap)) {
                  throw new Error(`skip restore dir rollback for "${name}": active directory was modified by a newer owner`);
                }
                const expectedUsage = usageWritten ? writtenUsageSnap : usageSnap;
                const curUsage = snapshotUsageEntry(root, name);
                if (!deepEqual(curUsage, expectedUsage)) {
                  throw new Error(`skip restore dir rollback for "${name}": usage entry was modified by a newer owner`);
                }
                if (hasNewerSkillRepair(repairSnap, snapshotSkillRepairs(root, name))) {
                  throw new Error(`skip restore dir rollback for "${name}": repair log was updated by a newer owner`);
                }
              }
              assertInsideLearned(root, dest);
              assertSafeMetaPath(root, path.dirname(src));
              ensureDir(path.dirname(src));
              lockFence();
              fs.renameSync(dest, src);
              dirRolledBack = true;
            });
          } catch (rbErr) {
            notes.push(`rollback of restore dir skipped/failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        if (usageWritten) {
          if (moved && !dirRolledBack) {
            notes.push(`skipped usage rollback for "${name}": active directory was not rolled back`);
          } else {
            try {
              restoreUsageEntry(root, name, usageSnap, {
                skipHeldCheck: true,
                expectedWritten: stillOwnsLock ? undefined : writtenUsageSnap,
              });
            } catch (rbErr) {
              notes.push(`rollback of usage failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
            }
          }
        }
        const suffix = notes.length ? `; ${notes.join("; ")}` : "";
        throw new Error(`${String(err && err.message ? err.message : err)}${suffix}`);
      }
      return { ok: true, name, path: skillFile(root, name) };
    },
    options,
  );
}

function listSkills(root) {
  const usage = loadUsage(root);
  return listManaged(root).map((name) => {
    let description = "";
    try {
      const { fm } = parseFrontmatter(readSkill(root, name));
      description = String(fm.description || "");
    } catch {
      description = "";
    }
    const u = usage[name] || {};
    return {
      name,
      description,
      path: skillFile(root, name),
      created_by: u.created_by || "unknown",
      last_activity_at: u.last_activity_at || null,
      patch_count: u.patch_count || 0,
      pinned: Boolean(u.pinned),
    };
  });
}

/**
 * 支持文件快照：每个已有文件的内容摘要 + 扫描是否完整。
 * `complete` 为 true 表示 SUPPORT_DIRS 已被完整枚举，此时“不在表里”等于
 * “快照时不存在”，修复阶段可以据此拒绝事后新建的文件被覆盖。
 */
function listSupportFiles(root, name, limit = 200) {
  const base = skillDir(root, name);
  const files = {};
  let count = 0;
  let complete = true;
  const walk = (dir, relDir, depth) => {
    if (!complete) return;
    if (depth > 4) {
      complete = false;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // 目录不存在是正常情况（技能可能没有 references/）；其它错误说明看不清，不能断言完整。
      if (!err || err.code !== "ENOENT") complete = false;
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (count >= limit) {
        complete = false;
        return;
      }
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel, depth + 1);
        if (!complete) return;
        continue;
      }
      if (!entry.isFile()) {
        complete = false;
        continue;
      }
      files[rel] = fileDigest(path.join(dir, entry.name));
      count += 1;
    }
  };
  for (const dirName of Array.from(SUPPORT_DIRS)) {
    walk(path.join(base, dirName), dirName, 0);
    if (!complete) break;
  }
  return { files, complete };
}

/**
 * 显式接管一个已存在的技能，使其进入可修复范围。
 * 只登记归属与基准版本，不改正文；原始文件内容原样保留。
 * 用于“用户手写或其他来源、但希望由学习循环维护”的历史技能。
 */
function adoptSkill(root, { name, expectedHash, reason }, options) {
  validateName(name);
  // 接管与 patch 共用同一把锁：否则刚登记的基准版本可能被并发写覆盖。
  return withSkillLock(
    root,
    name,
    () => {
      const file = skillFile(root, name);
      assertInsideLearned(root, file);
      if (!fs.existsSync(file)) throw new Error(`skill "${name}" not found`);
      const content = fs.readFileSync(file, "utf8");
      const digest = skillDigest(content);
      assertExpectedHash(`skill "${name}"`, expectedHash, digest, true);
      if (isManagedName(root, name)) {
        return { ok: true, name, adopted: false, alreadyManaged: true, digest, path: file };
      }
      const usageSnap = snapshotUsageEntry(root, name);
      let usageWritten = false;
      let writtenUsageSnap = undefined;
      let repairTx = null;
      try {
        assertHeldLocksIntact();
        withLock(root, "usage", () => {
          assertSafeMetaPath(root, usagePath(root));
          assertHeldLocksIntact();
          const usage = loadUsage(root);
          const prev = usage[name] && typeof usage[name] === "object" ? usage[name] : {};
          usage[name] = {
            created_by: "user",
            created_at: prev.created_at || new Date().toISOString(),
            last_activity_at: new Date().toISOString(),
            use_count: Number(prev.use_count || 0),
            patch_count: Number(prev.patch_count || 0),
            pinned: Boolean(prev.pinned),
            adopted_at: new Date().toISOString(),
            adopted_from: file,
            adopt_reason: String(reason || "").slice(0, 500),
            base_hash: digest,
          };
          saveUsage(root, usage);
          writtenUsageSnap = JSON.parse(JSON.stringify(usage[name]));
        });
        usageWritten = true;
        repairTx = recordRepairTx(root, {
          name,
          action: "adopt",
          before: digest,
          after: digest,
          reason: String(reason || "").slice(0, 500),
          source: "user",
        });
        assertHeldLocksIntact();
      } catch (err) {
        // 登记或记录失败或锁丢失时恢复原 usage 条目与 repairs，避免“报失败但已接管”；
        // 若已失锁，则仅在 usage 条目仍等于本事务写入版本时才恢复，避免覆盖后继提交。
        const notes = [];
        const stillOwnsLock = isLockHeldIntact(root, `skill-${name}`);
        if (usageWritten) {
          try {
            restoreUsageEntry(root, name, usageSnap, {
              skipHeldCheck: true,
              expectedWritten: stillOwnsLock ? undefined : writtenUsageSnap,
            });
          } catch (rbErr) {
            notes.push(`rollback of usage failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        if (repairTx) {
          try {
            rollbackRepairTx(root, repairTx);
          } catch (rbErr) {
            notes.push(`rollback of repairs failed: ${String(rbErr && rbErr.message ? rbErr.message : rbErr)}`);
          }
        }
        const suffix = notes.length ? `; ${notes.join("; ")}` : "";
        throw new Error(`${String(err && err.message ? err.message : err)}${suffix}`);
      }
      return { ok: true, name, adopted: true, digest, path: file };
    },
    options,
  );
}

/**
 * 历史技能巡检：只读。
 * 返回每个技能的摘要、问题与可选自动修复项；同时给出未被接管的技能，
 * 便于用户决定是否 adopt，而不是让插件擅自改写别人的技能。
 */
function auditSkills(root, options) {
  const opts = options && typeof options === "object" ? options : {};
  const wanted = new Set();
  if (Array.isArray(opts.names)) for (const n of opts.names) wanted.add(String(n));
  if (opts.name) wanted.add(String(opts.name));
  const scope = opts.scope === "project" ? "project" : "global";
  const verifyPaths = Boolean(opts.verifyPaths);

  const managed = new Set(listManaged(root));
  const active = listActive(root);
  const selected = wanted.size ? active.filter((n) => wanted.has(n)) : active;
  const entries = [];
  const triggers = new Map();
  const missing = [];

  for (const n of selected) {
    let content = "";
    try {
      content = readSkill(root, n);
    } catch {
      missing.push(n);
      continue;
    }
    let fm = {};
    let findings = [];
    try {
      ({ fm } = parseFrontmatter(content));
    } catch (err) {
      findings.push({
        code: "invalid-frontmatter",
        category: skillAudit.CATEGORY.STRUCTURE,
        severity: "error",
        message: String(err && err.message ? err.message : err),
        evidence: "",
        candidate: false,
        autoFixable: false,
      });
    }
    findings = findings.concat(
      skillAudit.detectDrift({
        name: n,
        content,
        frontmatter: fm,
        skillDir: skillDir(root, n),
        scope,
        verifyPaths,
      }),
    );
    findings = findings.concat(
      lintsFor(n, content)
        .map((message) => ({
          code: "lint",
          category: skillAudit.CATEGORY.STRUCTURE,
          severity: "info",
          message,
          evidence: "",
          candidate: false,
          autoFixable: false,
        })),
    );
    let support = { files: {}, complete: false };
    try {
      support = listSupportFiles(root, n);
    } catch {
      support = { files: {}, complete: false };
    }
    entries.push({
      name: n,
      path: skillFile(root, n),
      digest: skillDigest(content),
      managed: managed.has(n),
      description: String(fm.description || ""),
      summary: skillAudit.summarize(findings),
      findings,
      supportFiles: support.files,
      supportFilesComplete: Boolean(support.complete),
    });
    if (fm.description) {
      const trigger = skillAudit.normalizeTrigger(fm.description);
      if (trigger) {
        const prev = triggers.get(trigger) || [];
        prev.push(n);
        triggers.set(trigger, prev);
      }
    }
  }

  // 触发条件完全相同的技能会互相抢触发，属于“触发错位”的一种。
  for (const [trigger, names] of triggers) {
    if (names.length < 2) continue;
    for (const n of names) {
      const entry = entries.find((e) => e.name === n);
      if (!entry) continue;
      entry.findings.push({
        code: "duplicate-trigger",
        category: skillAudit.CATEGORY.DUPLICATE,
        severity: "warn",
        message: `description duplicates: ${names.filter((x) => x !== n).join(", ")}`,
        evidence: trigger.slice(0, 120),
        candidate: true,
        autoFixable: false,
      });
    }
  }

  for (const entry of entries) entry.summary = skillAudit.summarize(entry.findings);

  const byCategory = {};
  let findings = 0;
  for (const entry of entries) {
    findings += entry.findings.length;
    for (const f of entry.findings) byCategory[f.category] = (byCategory[f.category] || 0) + 1;
  }
  return {
    root,
    scope,
    verifyPaths,
    generatedAt: new Date().toISOString(),
    skills: entries.length,
    findings,
    byCategory,
    unmanaged: entries.filter((e) => !e.managed).map((e) => e.name),
    missing,
    entries,
  };
}

/** 取出一个技能在本批次里的暂存状态；第一次触碰时读出基准版本。 */
function stageSkill(root, state, name) {
  const key = String(name);
  let entry = state.get(key);
  if (entry) return entry;
  const dir = skillDir(root, key);
  assertInsideLearned(root, dir);
  const file = path.join(dir, "SKILL.md");
  if (!fs.existsSync(file)) throw new Error(`skill "${key}" not found`);
  const base = fs.readFileSync(file, "utf8");
  entry = { name: key, dir, files: new Map(), records: [] };
  entry.files.set("", {
    rel: "",
    dest: file,
    base,
    baseHash: skillDigest(base),
    content: base,
    exists: true,
    dirty: false,
    expectedHash: "",
  });
  state.set(key, entry);
  return entry;
}

/** 同一批次内第一条带 expected_hash 的操作定基准，后续必须与之一致。 */
function checkStagedHash(file, expectedHash, label) {
  if (!expectedHash) return;
  const wanted = String(expectedHash);
  if (file.expectedHash) {
    if (file.expectedHash !== wanted) {
      throw new Error(
        `expected_hash mismatch for ${label}: this batch started from ${file.expectedHash}, got ${wanted}; reread the skill and retry`,
      );
    }
    return;
  }
  assertExpectedHash(label, wanted, file.baseHash, file.exists);
  file.expectedHash = wanted;
}

/** 暂存一条操作；只有 commitStaged 才真正落盘。 */
function stageOp(root, op, createdBy, options, state) {
  const action = String(op?.action || "");
  if (action === "create") {
    return createSkill(root, {
      name: op.name,
      content: op.content,
      createdBy,
      maxSkills: options && options.maxSkills,
    }, options);
  }
  if (action === "delete") return archiveSkill(root, op.name, options);

  const name = String(op.name || "");
  validateName(name);
  assertManaged(root, name);
  const entry = stageSkill(root, state, name);

  if (action === "patch") {
    const main = entry.files.get("");
    checkStagedHash(main, op.expected_hash, "SKILL.md");
    const before = skillDigest(main.content);
    const next = applyPatchToContent(main.content, { oldString: op.old_string, newString: op.new_string });
    main.content = next;
    main.dirty = true;
    const after = skillDigest(next);
    entry.records.push({
      name,
      action: "patch",
      rel: "",
      before,
      after,
      reason: op.reason,
      evidence: op.evidence,
      source: options && options.source,
      old_string: String(op.old_string || "").slice(0, 300),
      new_string: String(op.new_string || "").slice(0, 300),
    });
    return { ok: true, name, path: main.dest, digest: after, lints: lintsFor(name, next), staged: true };
  }

  const rel = normalizeSupportRel(op.file_path);
  const parts = supportFileParts(rel);
  if (typeof op.content !== "string") throw new Error("content is required");
  if (Buffer.byteLength(op.content, "utf8") > MAX_FILE_BYTES) throw new Error("support file exceeds 128 KiB");
  const dest = path.join(entry.dir, ...parts);
  assertInsideLearned(root, dest);
  let file = entry.files.get(rel);
  if (!file) {
    const exists = fs.existsSync(dest);
    const base = exists ? fs.readFileSync(dest, "utf8") : "";
    file = {
      rel,
      dest,
      base,
      baseHash: exists ? skillDigest(base) : "",
      content: base,
      exists,
      dirty: false,
      expectedHash: "",
      expectMissing: false,
    };
    entry.files.set(rel, file);
  }
  // 快照说“那时不存在”，现在却存在 = 期间被别人创建，不能再当新建覆盖。
  if (op.expect_missing) {
    if (file.exists) {
      throw new Error(
        `concurrent creation: ${rel} did not exist in the task snapshot but now exists; re-read the skill and retry`,
      );
    }
    file.expectMissing = true;
  }
  // 已有支持文件必须带摘要：同批次先前操作已定过基准则沿用，否则拒绝无摘要覆盖。
  if (file.exists && !op.expected_hash && !file.expectedHash) {
    throw new Error(
      `expected_hash is required to overwrite existing support file "${rel}"; read or audit it first and pass its digest`,
    );
  }
  checkStagedHash(file, op.expected_hash, rel);
  // 落盘会补一个换行，摘要按补完后的内容算，返回值才能直接用于下一次 expected_hash。
  const body = op.content.endsWith("\n") ? op.content : `${op.content}\n`;
  file.content = body;
  file.dirty = true;
  const after = skillDigest(body);
  entry.records.push({
    name,
    action: "write_file",
    rel,
    before: file.baseHash,
    after,
    reason: op.reason,
    evidence: op.evidence,
    source: options && options.source,
  });
  return { ok: true, name, path: dest, digest: after, lints: [], staged: true };
}
/**
 * 按技能分组在各自有效技能锁保护下回滚已写文件：
 * 失去存储锁后必须先成功取得新技能锁才可执行“比较-写回”；拿不到新锁则跳过该技能的文件回滚，
 * 绝不在无锁条件下执行非原子的读取比较与回写覆盖。
 */
function rollbackWrittenFiles(root, written, options) {
  const opts = options && typeof options === "object" ? options : {};
  const errors = [];
  const bySkill = new Map();
  for (const file of [...written].reverse()) {
    const key = file.skillName || "";
    if (!bySkill.has(key)) bySkill.set(key, []);
    bySkill.get(key).push(file);
  }
  for (const [skillName, files] of bySkill) {
    if (!skillName) {
      for (const file of files) {
        try {
          rollbackFile(file.dest, file.exists, file.base, opts.verifyExpected ? file.writtenBody : undefined);
        } catch (err) {
          errors.push(String(err && err.message ? err.message : err));
        }
      }
      continue;
    }
    try {
      const stillOwnsSkillLock = isLockHeldIntact(root, `skill-${skillName}`);
      const verify = Boolean(opts.verifyExpected || !stillOwnsSkillLock);
      runWithSkillRollbackLock(root, skillName, (lockFence) => {
        for (const file of files) {
          try {
            rollbackFile(file.dest, file.exists, file.base, verify ? file.writtenBody : undefined, lockFence);
          } catch (err) {
            errors.push(String(err && err.message ? err.message : err));
          }
        }
      });
    } catch (lockErr) {
      errors.push(
        `skipped ${skillName} rollback after lock loss (${String(lockErr && lockErr.message ? lockErr.message : lockErr)})`,
      );
    }
  }
  return errors.join("; ");
}

/**
 * 一次性提交本批次全部暂存内容（跨技能整批原子）：
 * 先复核全部基准版本，再统一备份、统一写盘，最后统一登记元数据。
 * 任一阶段失败都回滚本批次已写文件并恢复 usage/修复记录快照，
 * 本批次所有暂存操作一律报失败，不留下“一半技能已提交”。
 * create/delete 是即时操作，不经暂存提交，不在此保证范围内。
 */
function commitStaged(root, state, options) {
  const opts = options && typeof options === "object" ? options : {};
  const checkFence = () => {
    assertHeldLocksIntact();
    assertCommitFence();
    if (typeof opts.fence === "function") opts.fence();
  };
  const staged = [];
  for (const entry of state.values()) {
    const dirty = Array.from(entry.files.values()).filter((file) => file.dirty);
    if (dirty.length) staged.push({ entry, dirty });
  }
  if (!staged.length) return new Map();
  const failAll = (message) => {
    const failures = new Map();
    for (const { entry } of staged) failures.set(entry.name, message);
    return failures;
  };
  const errText = (err) => String(err && err.message ? err.message : err);
  // 阶段一：复核全部基准版本（锁只约束协作方，外部写入仍可能发生）。
  try {
    checkFence();
    for (const { dirty } of staged) {
      for (const file of dirty) {
        const current = fs.existsSync(file.dest) ? fs.readFileSync(file.dest, "utf8") : null;
        if (file.expectMissing && current !== null) {
          throw new Error(`concurrent creation: ${file.rel} appeared before commit`);
        }
        const currentHash = current === null ? "" : skillDigest(current);
        if (file.exists ? currentHash !== file.baseHash : current !== null) {
          throw new Error(`concurrent modification: ${file.rel || "SKILL.md"} changed before commit`);
        }
      }
    }
  } catch (err) {
    return failAll(errText(err));
  }
  const usageSnaps = new Map(staged.map(({ entry }) => [entry.name, snapshotUsageEntry(root, entry.name)]));
  const written = [];
  // 阶段二：统一备份并写盘；备份失败时一行正文都不动。
  const fenceValid = () => {
    try {
      checkFence();
      return true;
    } catch {
      return false;
    }
  };
  try {
    checkFence();
    for (const { entry, dirty } of staged) {
      for (const file of dirty) {
        file.backup = file.exists ? backupBeforeWrite(root, entry.name, file.base) : "";
      }
    }
    for (const { entry, dirty } of staged) {
      for (const file of dirty) {
        if (file.rel) ensureDir(path.dirname(file.dest));
        assertInsideLearned(root, file.dest);
        checkFence();
        const body = file.rel && !file.content.endsWith("\n") ? `${file.content}\n` : file.content;
        file.skillName = entry.name;
        file.writtenBody = body;
        written.push(file);
        atomicWrite(file.dest, body);
      }
    }
    checkFence();
  } catch (err) {
    const canRollback = !heldLockLost() && fenceValid();
    const rb = rollbackWrittenFiles(root, written, {
      verifyExpected: !canRollback,
    });
    return failAll(errText(err) + (rb ? `; rollback incomplete: ${rb}` : ""));
  }
  // 阶段三：先统一登记 usage，再一次原子追加全部修复记录。
  // 修复日志只写一次（持 repairs-log 锁读-追加-截断-原子替换），
  // 写失败时原文件原封不动（含会被截断淘汰的旧记录），不产生半截日志或幽灵记录。
  const stampedNames = [];
  const writtenUsageMap = new Map();
  let repairTx = null;
  try {
    checkFence();
    for (const { entry } of staged) {
      const u = stampUsage(root, entry.name, { patch: true });
      stampedNames.push(entry.name);
      writtenUsageMap.set(entry.name, JSON.parse(JSON.stringify(u)));
    }
    const batchFields = [];
    for (const { entry, dirty } of staged) {
      const byRel = new Map(dirty.map((file) => [file.rel, file]));
      for (const record of entry.records) {
        const file = byRel.get(record.rel);
        const { rel, ...fields } = record;
        batchFields.push({ ...fields, backup: (file && file.backup) || "" });
      }
    }
    repairTx = appendRepairTx(root, batchFields);
    checkFence();
  } catch (err) {
    const rbNotes = [];
    const canRollback = !heldLockLost() && fenceValid();
    const rb = rollbackWrittenFiles(root, written, {
      verifyExpected: !canRollback,
    });
    if (rb) rbNotes.push(rb);
    for (const name of stampedNames) {
      const snap = usageSnaps.get(name);
      try {
        restoreUsageEntry(root, name, snap, {
          skipHeldCheck: true,
          expectedWritten: canRollback ? undefined : writtenUsageMap.get(name),
        });
      } catch (rbErr) {
        rbNotes.push(`usage(${name}): ${errText(rbErr)}`);
      }
    }
    if (repairTx) {
      try {
        rollbackRepairTx(root, repairTx);
      } catch (rbErr) {
        rbNotes.push(`repairs: ${errText(rbErr)}`);
      }
    }
    return failAll(errText(err) + (rbNotes.length ? `; rollback incomplete: ${rbNotes.join("; ")}` : ""));
  }
  return new Map();
}

/**
 * 批量执行操作。
 * 同一技能的多个 patch 先在内存里依次应用、最后一次提交；
 * 否则第二条 patch 会被第一条改动后的摘要判成并发冲突，留下修了一半的技能。
 */
function applyOps(root, ops, createdBy, options) {
  const list = Array.isArray(ops) ? ops : [];
  const opts = options && typeof options === "object" ? options : {};
  const results = new Array(list.length);
  const state = new Map();
  const releases = [];
  const hasFence = typeof opts.fence === "function";
  if (hasFence) activeCommitFences.push(opts.fence);
  try {
    // 先按名字取锁（去重、排序、只取合法名字），再暂存。
    const names = Array.from(
      new Set(
        list
          .filter((op) => op && (op.action === "patch" || op.action === "write_file"))
          .map((op) => String(op.name || "")),
      ),
    )
      .filter((name) => NAME_RE.test(name))
      .sort();
    for (const name of names) {
      releases.push(enterLock(root, `skill-${name}`, { waitMs: opts.lockWaitMs, staleMs: opts.lockStaleMs }));
    }
    for (let i = 0; i < list.length; i += 1) {
      try {
        results[i] = { op: list[i], result: stageOp(root, list[i], createdBy, opts, state) };
      } catch (err) {
        results[i] = { op: list[i], error: String(err && err.message ? err.message : err) };
      }
    }
    const failures = commitStaged(root, state, opts);
    for (let i = 0; i < list.length; i += 1) {
      if (!results[i] || !results[i].result) continue;
      const failure = failures.get(String(list[i].name || ""));
      if (failure) results[i] = { op: list[i], error: `commit failed: ${failure}` };
    }
  } finally {
    if (hasFence) {
      const idx = activeCommitFences.lastIndexOf(opts.fence);
      if (idx >= 0) activeCommitFences.splice(idx, 1);
    }
    for (const release of releases.reverse()) release();
  }
  return list.map((op, i) => results[i] || { op, error: "operation was not applied" });
}

function applyOp(root, op, createdBy, options) {
  const outcome = applyOps(root, [op], createdBy, options)[0];
  if (outcome && outcome.error) throw new Error(outcome.error);
  return outcome ? outcome.result : undefined;
}

function flattenMessage(m) {
  if (!m || typeof m !== "object") return null;
  const role = m.role || m.type || "unknown";
  let content = "";
  const raw = m.content;
  if (typeof raw === "string") content = raw;
  else if (Array.isArray(raw)) {
    content = raw
      .map((p) => {
        if (typeof p === "string") return p;
        if (!p || typeof p !== "object") return "";
        if (typeof p.text === "string") return p.text;
        if (p.type === "toolCall") return `[toolCall ${p.name || ""}] ${JSON.stringify(p.arguments || {}).slice(0, 400)}`;
        if (p.type === "toolResult" || p.type === "text") return String(p.text || p.content || "").slice(0, 1500);
        return JSON.stringify(p).slice(0, 400);
      })
      .filter(Boolean)
      .join("\n");
  } else if (raw && typeof raw === "object") {
    content = JSON.stringify(raw).slice(0, 2000);
  }
  return {
    role: String(role),
    content: content.slice(0, 12000),
    toolName: m.toolName || m.name || undefined,
  };
}

function packMessages(messages, budget = 180000) {
  const out = [];
  let used = 0;
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const flat = flattenMessage(list[i]);
    if (!flat) continue;
    const n = Buffer.byteLength(JSON.stringify(flat), "utf8");
    if (used + n > budget) break;
    out.push(flat);
    used += n;
  }
  out.reverse();
  return { messages: out, truncated: out.length < list.length, chars: used };
}

function selectReviewBodies(root, transcriptBlob, limit = 5) {
  const catalog = listSkills(root);
  const blob = String(transcriptBlob || "").toLowerCase();
  const mentioned = [];
  const rest = [];
  for (const s of catalog) {
    if (s.name && blob.includes(String(s.name).toLowerCase())) mentioned.push(s);
    else rest.push(s);
  }
  rest.sort((a, b) => String(b.last_activity_at || "").localeCompare(String(a.last_activity_at || "")));
  const ordered = mentioned.concat(rest).slice(0, limit);
  const skillBodies = [];
  for (const s of ordered) {
    try {
      const full = readSkill(root, s.name);
      let support = { files: {}, complete: false };
      try {
        support = listSupportFiles(root, s.name);
      } catch {
        support = { files: {}, complete: false };
      }
      skillBodies.push({
        name: s.name,
        content: full.slice(0, 12000),
        digest: skillDigest(full),
        path: skillFile(root, s.name),
        root: path.resolve(root),
        supportFiles: support.files,
        supportFilesComplete: Boolean(support.complete),
      });
    } catch {
      /* ignore */
    }
  }
  return { catalog, skillBodies };
}

function moveFileIfPresent(src, dest) {
  if (!fs.existsSync(src) || fs.existsSync(dest)) return false;
  ensureDir(path.dirname(dest));
  fs.renameSync(src, dest);
  return true;
}

function migrateNestedLearned(root) {
  const nested = path.join(root, "learned");
  const moved = [];
  if (!fs.existsSync(nested)) return { moved };
  moveFileIfPresent(path.join(nested, ".usage.json"), usagePath(root));
  moveFileIfPresent(path.join(nested, ".config.json"), configPath(root));
  const oldQueue = path.join(nested, ".queue");
  if (fs.existsSync(oldQueue)) {
    assertSafeMetaPath(root, queueDir(root));
    ensureDir(queueDir(root));
    for (const name of fs.readdirSync(oldQueue)) {
      moveFileIfPresent(path.join(oldQueue, name), path.join(queueDir(root), name));
    }
  }
  const oldArchive = path.join(nested, ".archive");
  if (fs.existsSync(oldArchive)) {
    assertSafeMetaPath(root, archiveDir(root));
    ensureDir(archiveDir(root));
    for (const name of fs.readdirSync(oldArchive)) {
      moveFileIfPresent(path.join(oldArchive, name), path.join(archiveDir(root), name));
    }
  }
  for (const name of listActive(nested)) {
    const dest = skillDir(root, name);
    const src = skillDir(nested, name);
    let content = "";
    try {
      content = fs.readFileSync(path.join(src, "SKILL.md"), "utf8");
    } catch {
      content = "";
    }
    const thin = content ? structureErrors(content) : ["unreadable"];
    if (thin.length) {
      try {
        fs.rmSync(src, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      continue;
    }
    if (!fs.existsSync(dest)) {
      fs.renameSync(src, dest);
      moved.push(name);
      stampUsage(root, name, { created_by: "agent" });
    } else {
      try {
        fs.rmSync(src, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  for (const leftover of [".config.json", ".usage.json", ".queue", ".archive"]) {
    try {
      fs.rmSync(path.join(nested, leftover), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  try {
    const left = fs.readdirSync(nested).filter((n) => n !== "." && n !== "..");
    if (left.length === 0) fs.rmSync(nested, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  return { moved };
}

module.exports = {
  DEFAULT_CONFIG,
  NAME_RE,
  MAX_ACTIVE,
  MAX_DESC,
  homedir,
  learnedRoot,
  metaDir,
  locksDir,
  lockFilePath,
  lockDirPath,
  ownerFilePath,
  readLockToken,
  releaseLockFile,
  reclaimStaleLock,
  cleanupOrphanLockFiles,
  getPendingLockCleanups,
  enterLock,
  withLock,
  assertHeldLocksIntact,
  assertLockIntact,
  isLockHeldIntact,
  runWithSkillRollbackLock,
  assertSafeMetaPath,
  appendRepairRecords,
  lockSnapshot,
  samePath,
  queueDir,
  archiveDir,
  ensureDir,
  atomicWrite,
  loadConfig,
  loadEffectiveConfig,
  saveConfig,
  normalizeMaxSkills,
  loadUsage,
  listActive,
  listManaged,
  listSkills,
  listSupportFiles,
  skillDir,
  skillFile,
  readSkill,
  createSkill,
  patchSkill,
  writeSupportFile,
  archiveSkill,
  restoreSkill,
  applyOp,
  applyOps,
  parseFrontmatter,
  lintsFor,
  structureErrors,
  flattenMessage,
  packMessages,
  selectReviewBodies,
  validateName,
  migrateNestedLearned,
  skillDigest,
  fileDigest,
  backupBeforeWrite,
  historyDir,
  repairLog,
  recordRepair,
  adoptSkill,
  auditSkills,
};
