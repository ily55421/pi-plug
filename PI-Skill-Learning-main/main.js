"use strict";

/**
 * Plugin process: settings → config file, background review via pi.agent.complete
 * (tools: []), library view. Skill writes go through src/skill-store.js (Node fs),
 * same pattern as pi.file-manager — host fs.write cannot target ~/.agents.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const store = require("./src/skill-store.js");
const prompts = require("./src/review-prompt.js");
const apply = require("./src/review-apply.js");
const scopePaths = require("./src/scope-paths.js");

const PLUGIN_VERSION = "0.3.7";

/** 工作区可能是项目子目录：解析到含 .agents/skills 或 .git 的项目根，和 agent 端用同一个 root。 */
function projectDirFor(workspace) {
  if (!workspace) return workspace;
  try {
    return scopePaths.findProjectRoot(workspace, { home: store.homedir() });
  } catch {
    return workspace;
  }
}

let pollTimer;
let running = false;
let settingsEventBus;
let settingsChangedHandler;

function globalRoot() {
  return store.learnedRoot({ scope: "global" });
}

/** 由队列文件位置反推它所属的根目录：<root>/.skill-learning/queue/<id>.json。 */
function queueRootForFile(file) {
  if (!file) return "";
  const qdir = path.dirname(path.resolve(String(file)));
  if (path.basename(qdir) !== "queue") return "";
  const meta = path.dirname(qdir);
  if (path.basename(meta) !== ".skill-learning") return "";
  return path.dirname(meta);
}

function scopeForRoot(root) {
  return store.samePath(root, globalRoot()) ? "global" : "project";
}

/**
 * 任务的固定根目录：优先用任务创建时记录的 job.root，它必须与队列文件所在根目录一致；
 * 旧任务没有 root 时用队列位置（入队时的作用域）兜底。
 * 绝不按“当前配置”重新推导 —— 用户中途切换 global/project 时，待处理任务不会被搬到另一个作用域。
 * 返回 null 表示任务记录与队列位置矛盾，应跳过该任务。
 * 只有既不在队列目录、又没记录 root 的直接调用才回退到当前配置（兼容旧的直调方式）。
 */
function rootForJob(job, file) {
  const fromQueue = queueRootForFile(file);
  if (job && job.root) {
    const recorded = path.resolve(String(job.root));
    if (fromQueue && !store.samePath(recorded, fromQueue)) return null;
    return recorded;
  }
  if (fromQueue) return fromQueue;
  const cfg = store.loadConfig(globalRoot());
  return store.learnedRoot(cfg, projectDirFor(job && job.workspace));
}
/**
 * 把认领文件名还原成逻辑任务名：去掉 `.claimed-<pid>-<rand>` 段。
 * 结果文件（.done/.err/.skip）统一用逻辑名，避免生成 `job.claimed-....done.json` 这类谁也认不出的名字；
 * 旧的 claimed 结果文件也能被识别并改回逻辑名。
 */
function logicalJobPath(file) {
  const value = String(file || "");
  const doneLike = value.replace(/\.claimed-[^.]+\.(done|err|skip)\.json$/, ".$1.json");
  if (doneLike !== value) return doneLike;
  return value.replace(/\.claimed-[^.]+\.json$/, ".json");
}

function resultPathFor(file, suffix) {
  return logicalJobPath(file).replace(/\.json$/, suffix);
}

/** 独立租约路径：<id>.lease（从原始任务 ID 推导，即使传入旧版 *.claimed-*.done/err/skip.json 也对应到 <id>.lease）。 */
function leasePathFor(file) {
  const logical = logicalJobPath(file).replace(/\.(done|err|skip)\.json$/, ".json");
  return /\.json$/.test(logical) ? logical.replace(/\.json$/, ".lease") : `${logical}.lease`;
}

/** 剥离 .done/.err/.skip 与 .claimed-... 段，还原原始认领文件名（供旧结果文件匹配对应 .lease.claimed 字段）。 */
function claimedJobBaseForResult(file) {
  return path.basename(String(file || "")).replace(/\.(done|err|skip)\.json$/, ".json");
}
/** 本进程持有的认领租约表：key 为 claimed 文件绝对路径。 */
const claimLeases = new Map();
/** 删除失败遗留的 .reclaim-* 临时文件，下次扫描安全清理。 */
const pendingReclaimCleanups = new Set();

function safeUnlinkOrPend(file) {
  const resolved = path.resolve(String(file || ""));
  try {
    fs.unlinkSync(file);
    pendingReclaimCleanups.delete(resolved);
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      pendingReclaimCleanups.delete(resolved);
      return true;
    }
    pendingReclaimCleanups.add(resolved);
    return false;
  }
}

function getPendingReclaimCleanups() {
  return Array.from(pendingReclaimCleanups);
}

function readClaimLease(leaseFile) {
  try {
    const data = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
    if (!data || typeof data !== "object") return null;
    if (typeof data.token !== "string" || !data.token) return null;
    return {
      token: data.token,
      claimed: typeof data.claimed === "string" ? data.claimed : "",
      pid: data.pid,
      at: data.at,
    };
  } catch {
    return null;
  }
}

function leaseSnapshot(leaseFile) {
  try {
    const st = fs.statSync(leaseFile);
    const lease = readClaimLease(leaseFile);
    if (!lease) return null;
    return { token: lease.token, claimed: lease.claimed, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function sameLeaseSnapshot(a, b) {
  return Boolean(
    a && b && a.token === b.token && a.claimed === b.claimed && a.mtimeMs === b.mtimeMs && a.size === b.size,
  );
}

/** 针对同一逻辑任务的跨进程协调锁键名：串联终态结果发布与租约撤销/回收。 */
function jobCoordLockInfo(file) {
  const root = queueRootForFile(file);
  const logicalBase = path
    .basename(logicalJobPath(file))
    .replace(/\.(done|err|skip)\.json$/, "")
    .replace(/\.json$/, "");
  return { root, key: `job-${logicalBase}` };
}

function withJobCoord(file, fn, options) {
  const opts = options && typeof options === "object" ? options : {};
  const { root, key } = jobCoordLockInfo(file);
  if (!root || !fs.existsSync(root)) return fn(() => {});
  const lockOpts = { skipHeldCheck: true };
  if (Number.isFinite(Number(opts.lockWaitMs))) lockOpts.waitMs = Number(opts.lockWaitMs);
  if (Number.isFinite(Number(opts.lockStaleMs))) lockOpts.staleMs = Number(opts.lockStaleMs);
  return store.withLock(
    root,
    key,
    () => {
      const coordFence = () => {
        try {
          store.assertLockIntact(root, key);
        } catch (err) {
          if (err && typeof err === "object") err.code = "JOB_COORD_LOCK_LOST";
          throw err;
        }
      };
      coordFence();
      return fn(coordFence);
    },
    lockOpts,
  );
}

function makeTerminalPublishFence(file, coordFence) {
  return () => {
    if (typeof coordFence === "function") coordFence();
    assertClaimLeaseIntact(file);
    if (hasTerminalJobResult(logicalJobPath(file))) {
      const err = new Error("claim lease lost: terminal job result already published");
      err.code = "CLAIM_LEASE_LOST";
      throw err;
    }
  };
}

/** 校验当前 worker 是否仍合法持有该 claimed 任务的租约。 */
function isClaimLeaseIntact(file) {
  const key = path.resolve(String(file || ""));
  const entry = claimLeases.get(key);
  const base = path.basename(String(file || ""));
  if (!entry) {
    if (base.includes(".claimed-")) {
      const lease = readClaimLease(leasePathFor(file));
      if (lease && lease.claimed && lease.claimed !== base) return false;
    }
    return true;
  }
  if (entry.lost) return false;
  const disk = readClaimLease(entry.leaseFile);
  if (!disk || disk.token !== entry.token || disk.claimed !== entry.claimedName || !fs.existsSync(file)) {
    entry.lost = true;
    return false;
  }
  return true;
}

function assertClaimLeaseIntact(file) {
  if (!isClaimLeaseIntact(file)) {
    const err = new Error(`claim lease lost: ${path.basename(String(file || ""))} was reclaimed by another worker`);
    err.code = "CLAIM_LEASE_LOST";
    throw err;
  }
}
function releaseClaimLease(file) {
  const key = path.resolve(String(file || ""));
  const entry = claimLeases.get(key);
  claimLeases.delete(key);
  if (!entry) return true;
  const disk = readClaimLease(entry.leaseFile);
  if (!disk || disk.token !== entry.token) return false;
  const aside = `${entry.leaseFile}.reclaim-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(entry.leaseFile, aside);
  } catch {
    return false;
  }
  const moved = readClaimLease(aside);
  if (!moved || moved.token !== entry.token) {
    try {
      fs.linkSync(aside, entry.leaseFile);
    } catch {
      /* 新租约已占用时不覆盖 */
    }
    safeUnlinkOrPend(aside);
    return false;
  }
  return safeUnlinkOrPend(aside);
}

/**
 * 原子认领队列任务：把 <id>.json rename 成 <id>.claimed-<pid>-<rand>.json，
 * 并创建独立不移动的 <id>.lease 租约文件（带 owner token）。
 * rename 只有一个赢家，第二个 worker（另一进程/热重载交叠）认领失败直接跳过。
 */
function claimJobFile(file) {
  if (!/\.json$/.test(String(file || ""))) return null;
  const claimed = String(file).replace(
    /\.json$/,
    `.claimed-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`,
  );
  try {
    fs.renameSync(file, claimed);
  } catch {
    return null;
  }
  const now = new Date();
  try {
    fs.utimesSync(claimed, now, now);
  } catch {
    /* ignore */
  }
  const leaseFile = leasePathFor(claimed);
  const token = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const claimedName = path.basename(claimed);
  try {
    store.atomicWrite(
      leaseFile,
      `${JSON.stringify({ token, claimed: claimedName, pid: process.pid, at: now.toISOString() })}\n`,
    );
    claimLeases.set(path.resolve(claimed), { leaseFile, token, claimedName, lost: false });
    return claimed;
  } catch {
    try {
      if (!fs.existsSync(file)) fs.renameSync(claimed, file);
    } catch {
      /* ignore */
    }
    return null;
  }
}

/**
 * 认领租约心跳：刷新独立 .lease 文件（若存在且仍归自己所有）与 claimed 文件 mtime。
 * 若 .lease 已被回收撤销或易主，立即标记 lost 并停止保活，避免在 claimed 被搬走后继续运行。
 */
function startClaimHeartbeat(file, intervalMs = 30000) {
  const key = path.resolve(String(file || ""));
  const beat = () => {
    const entry = claimLeases.get(key);
    if (entry) {
      if (entry.lost) return;
      const disk = readClaimLease(entry.leaseFile);
      if (!disk || disk.token !== entry.token || disk.claimed !== entry.claimedName) {
        entry.lost = true;
        return;
      }
      const now = new Date();
      try {
        fs.utimesSync(entry.leaseFile, now, now);
      } catch {
        entry.lost = true;
        return;
      }
      try {
        if (fs.existsSync(file)) fs.utimesSync(file, now, now);
      } catch {
        /* claimed 可能正处于回收隔离检查窗口，只要 lease 未撤销便不影响 */
      }
      return;
    }
    // 兼容未走 claimJobFile 的单元测试：若已有其他 owner 的 .lease 存在则停止碰它。
    const leaseFile = leasePathFor(file);
    const disk = readClaimLease(leaseFile);
    if (disk && disk.claimed && disk.claimed !== path.basename(String(file || ""))) return;
    try {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } catch {
      /* 文件已被处理完删掉或改名 */
    }
  };
  beat();
  const timer = setInterval(beat, Math.max(10, Number(intervalMs) || 30000));
  if (typeof timer.unref === "function") timer.unref();
  const stop = () => clearInterval(timer);
  stop.beat = beat;
  return stop;
}

/** claimed 文件快照：mtime + 大小，心跳刷新 mtime 后快照必然变化。 */
function claimSnapshot(file) {
  try {
    const st = fs.statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function sameClaimSnapshot(a, b) {
  return Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size);
}

/** 检查逻辑任务是否已存在终态结果文件（.done.json / .err.json / .skip.json）。 */
function hasTerminalJobResult(logicalFile) {
  const base = String(logicalFile || "");
  if (!/\.json$/.test(base)) return false;
  for (const suffix of [".done.json", ".err.json", ".skip.json"]) {
    if (fs.existsSync(base.replace(/\.json$/, suffix))) return true;
  }
  return false;
}

/** 解析 .reclaim-<tag> 文件对应的回收事务 guard 路径。 */
function reclaimGuardPath(reclaimFile) {
  return `${reclaimFile}.guard`;
}

/** 校验某次回收事务是否仍处于活跃状态：guard 文件存在、含 owner 且未超期。 */
function isReclaimGuardActive(reclaimFile, staleMs) {
  const guard = reclaimGuardPath(reclaimFile);
  try {
    const st = fs.lstatSync(guard);
    if (!st.isFile()) return false;
    const raw = JSON.parse(fs.readFileSync(guard, "utf8"));
    if (!raw || typeof raw.owner !== "string" || !raw.owner) return false;
    return Date.now() - st.mtimeMs < staleMs;
  } catch {
    return false;
  }
}

/** 提取 `.reclaim-...` 隔离后缀前的原始文件路径。 */
function stripReclaimSuffix(reclaimFile) {
  return String(reclaimFile || "").replace(/\.reclaim-[^/\\]+$/, "");
}

/** 刷新隔离临时文件 mtime（须在快照核对之后或对仅作保护的临时文件调用）。 */
function touchIsolatedMtime(file) {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
  } catch {
    /* ignore */
  }
}

/**
 * 恢复到原路径时同步回原本的 mtime（仅用于因心跳活跃而放弃回收、把文件恢复回原位的路径）。
 * 若忽略不恢复 mtime，刚被 touchIsolatedMtime 刷新也不会破坏任何安全约束；但尽量保留简洁一致。
 */
function restoreIsolatedFile(aside, target, origMtimeMs) {
  if (typeof origMtimeMs === "number" && Number.isFinite(origMtimeMs)) {
    try {
      const dt = new Date(origMtimeMs);
      fs.utimesSync(aside, dt, dt);
    } catch {
      /* ignore */
    }
  }
  try {
    if (!fs.existsSync(target)) fs.linkSync(aside, target);
  } catch {
    /* 新 owner 已占住时不覆盖 */
  }
}

/** 安全清理上次删除失败或超期遗留的 .reclaim-* 孤儿临时文件与对应 guard。 */
function cleanupOrphanReclaims(qdir, staleMs = 10 * 60 * 1000) {
  const now = Date.now();
  const resolvedQdir = path.resolve(qdir);
  for (const pending of Array.from(pendingReclaimCleanups)) {
    if (path.dirname(pending) !== resolvedQdir) continue;
    if (pending.endsWith(".guard")) {
      const ownerReclaim = pending.slice(0, -".guard".length);
      const isPendingOwner = pendingReclaimCleanups.has(path.resolve(ownerReclaim));
      if (isPendingOwner || !fs.existsSync(ownerReclaim) || !isReclaimGuardActive(ownerReclaim, staleMs)) {
        safeUnlinkOrPend(pending);
      }
      continue;
    }
    // 本进程已知删除失败入账的孤儿，即使 guard 也因同一轮 unlink 失败而残留，仍应直接清理。
    if (pending.includes(".lease.reclaim-")) {
      safeUnlinkOrPend(pending);
      safeUnlinkOrPend(reclaimGuardPath(pending));
      continue;
    }
    const srcClaimed = stripReclaimSuffix(pending);
    const logical = logicalJobPath(srcClaimed);
    if (fs.existsSync(srcClaimed) || fs.existsSync(logical) || hasTerminalJobResult(logical)) {
      safeUnlinkOrPend(pending);
      safeUnlinkOrPend(reclaimGuardPath(pending));
    }
  }
  let names = [];
  try {
    names = fs.readdirSync(qdir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.includes(".reclaim-")) continue;
    const full = path.join(qdir, name);
    const resolved = path.resolve(full);
    if (name.endsWith(".guard")) {
      const ownerReclaim = full.slice(0, -".guard".length);
      if (!fs.existsSync(ownerReclaim)) {
        let gst;
        try {
          gst = fs.lstatSync(full);
        } catch {
          pendingReclaimCleanups.delete(resolved);
          continue;
        }
        if (gst.isFile() && (pendingReclaimCleanups.has(resolved) || now - gst.mtimeMs >= staleMs)) {
          safeUnlinkOrPend(full);
        }
      }
      continue;
    }
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      pendingReclaimCleanups.delete(resolved);
      continue;
    }
    if (!st.isFile()) continue;
    // 活跃 guard 保护的回收事务正在进行中，绝不提前干预。
    // 活跃 guard 保护的回收事务正在进行中，绝不提前干预。
    if (isReclaimGuardActive(full, staleMs)) continue;
    const expired = now - st.mtimeMs >= staleMs;
    if (!pendingReclaimCleanups.has(resolved) && !expired) continue;
    if (name.includes(".lease.reclaim-")) {
      safeUnlinkOrPend(full);
      safeUnlinkOrPend(reclaimGuardPath(full));
      continue;
    }
    const srcClaimed = stripReclaimSuffix(full);
    const logical = logicalJobPath(srcClaimed);
    if (fs.existsSync(srcClaimed) || fs.existsSync(logical) || hasTerminalJobResult(logical)) {
      safeUnlinkOrPend(full);
      safeUnlinkOrPend(reclaimGuardPath(full));
    } else if (expired && logical !== srcClaimed) {
      try {
        fs.renameSync(full, logical);
        pendingReclaimCleanups.delete(resolved);
        safeUnlinkOrPend(reclaimGuardPath(full));
      } catch {
        /* ignore */
      }
    }
  }
  // 清理无对应活跃 .claimed- 文件且已过期的残留 .lease（如旧版结果已改名但释放 lease 前崩溃）。
  for (const name of names) {
    if (!name.endsWith(".lease")) continue;
    const leaseFile = path.join(qdir, name);
    const leaseSnap = leaseSnapshot(leaseFile);
    if (!leaseSnap || Date.now() - leaseSnap.mtimeMs < staleMs) continue;
    const lease = readClaimLease(leaseFile);
    if (!lease || !lease.claimed) continue;
    const claimedPath = path.join(qdir, lease.claimed);
    if (fs.existsSync(claimedPath)) continue;
    const logicalBase = name.slice(0, -".lease".length);
    const hasActiveAside = names.some(
      (f) => f.includes(".reclaim-") && !f.endsWith(".guard") && f.startsWith(`${logicalBase}.claimed-`),
    );
    if (hasActiveAside) continue;
    const logicalPending = path.join(qdir, `${logicalBase}.json`);
    if (!fs.existsSync(logicalPending) && !hasTerminalJobResult(logicalPending)) continue;
    withJobCoord(leaseFile, () => {
      releaseOrphanLeaseForClaimed(leaseFile, lease.claimed);
    });
  }
}
function releaseOrphanLeaseForClaimed(leaseFile, claimedName, altClaimedName) {
  const orphanLease = readClaimLease(leaseFile);
  if (!orphanLease) return;
  const matches = orphanLease.claimed === claimedName || (altClaimedName && orphanLease.claimed === altClaimedName);
  const reclaimTag = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  if (!matches) return;
  const asideOrphan = `${leaseFile}.reclaim-${reclaimTag}`;
  const guardOrphan = reclaimGuardPath(asideOrphan);
  try {
    store.atomicWrite(
      guardOrphan,
      `${JSON.stringify({ owner: reclaimTag, target: path.basename(leaseFile), at: new Date().toISOString() })}\n`,
    );
    fs.renameSync(leaseFile, asideOrphan);
    const checked = readClaimLease(asideOrphan);
    touchIsolatedMtime(asideOrphan);
    if (checked && checked.token === orphanLease.token) {
      safeUnlinkOrPend(asideOrphan);
    } else {
      restoreIsolatedFile(asideOrphan, leaseFile, checked ? undefined : undefined);
      safeUnlinkOrPend(asideOrphan);
    }
  } catch {
    /* ignore */
  } finally {
    safeUnlinkOrPend(guardOrphan);
  }
}

/**
 * 回收崩溃后搁置的认领文件：
 * 1. 先清理遗留 .reclaim-* 孤儿（跳过活跃 guard 保护的正在进行的回收事务）；
 * 2. 若逻辑任务已存在终态结果（.done/.err/.skip.json），在确认该 claimed 文件已陈旧后，
 *    直接清理冗余 claimed 与对应租约，绝不重新入队重跑；
 * 3. 若任务有独立 .lease，写回收事务 guard 并双读 lease+claimed 快照确认陈旧；
 *    隔离 claimed（先读取隔离后快照、再刷新其 mtime 防被误判陈旧孤儿）后再撤销 .lease；
 *    若隔离窗口内活跃 worker 刷新了 .lease（mtime 变化），立即恢复 .lease 与 claimed 放弃回收；
 *    一旦 .lease 撤销成功，原 worker 后续心跳与完成前校验都会检测到租约丢失并中止，绝不重复写入。
 */
function reclaimStaleClaims(qdir, staleMs = 10 * 60 * 1000, options) {
  const opts = options && typeof options === "object" ? options : {};
  const coordOpts = Number.isFinite(Number(opts.coordLockStaleMs)) ? { lockStaleMs: Number(opts.coordLockStaleMs) } : {};
  const restored = [];
  cleanupOrphanReclaims(qdir, staleMs);
  let names = [];
  try {
    names = fs.readdirSync(qdir);
  } catch {
    return restored;
  }
  for (const name of names) {
    if (!name.includes(".claimed-") || !name.endsWith(".json")) continue;
    const file = path.join(qdir, name);
    try {
      const original = logicalJobPath(file);
      if (original === file) continue;
      const isResult = /\.(done|err|skip)\.json$/.test(original);
      const leaseFile = leasePathFor(file);
      const terminalExists = !isResult && hasTerminalJobResult(original);
      if (fs.existsSync(original) || terminalExists) {
        if (terminalExists) {
          const lease1 = readClaimLease(leaseFile);
          const ownsLease = Boolean(lease1 && lease1.claimed === name);
          const leaseSnap1 = ownsLease ? leaseSnapshot(leaseFile) : null;
          const snap1 = claimSnapshot(file);
          if (!snap1) continue;
          const latestMtime1 = leaseSnap1 ? Math.max(snap1.mtimeMs, leaseSnap1.mtimeMs) : snap1.mtimeMs;
          if (Date.now() - latestMtime1 < staleMs) continue;
          const snap2 = claimSnapshot(file);
          const leaseSnap2 = ownsLease ? leaseSnapshot(leaseFile) : null;
          if (!sameClaimSnapshot(snap1, snap2)) continue;
          if (ownsLease && !sameLeaseSnapshot(leaseSnap1, leaseSnap2)) continue;
          const reclaimTag = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
          const asideDone = `${file}.reclaim-${reclaimTag}`;
          const guardDone = reclaimGuardPath(asideDone);
          try {
            store.atomicWrite(
              guardDone,
              `${JSON.stringify({ owner: reclaimTag, target: name, at: new Date().toISOString() })}\n`,
            );
          } catch {
            continue;
          }
          try {
            fs.renameSync(file, asideDone);
          } catch {
            safeUnlinkOrPend(guardDone);
            continue;
          }
          const doneSnapAside = claimSnapshot(asideDone);
          touchIsolatedMtime(asideDone);
          if (!sameClaimSnapshot(doneSnapAside, snap2)) {
            restoreIsolatedFile(asideDone, file, doneSnapAside && doneSnapAside.mtimeMs);
            safeUnlinkOrPend(asideDone);
            safeUnlinkOrPend(guardDone);
            continue;
          }
          if (ownsLease) {
            const asideLeaseDone = `${leaseFile}.reclaim-${reclaimTag}`;
            const guardLeaseDone = reclaimGuardPath(asideLeaseDone);
            let leaseMovedDone = false;
            try {
              store.atomicWrite(
                guardLeaseDone,
                `${JSON.stringify({ owner: reclaimTag, target: path.basename(leaseFile), at: new Date().toISOString() })}\n`,
              );
              fs.renameSync(leaseFile, asideLeaseDone);
              leaseMovedDone = true;
            } catch {
              leaseMovedDone = false;
            }
            const leaseAsideDone = leaseMovedDone ? leaseSnapshot(asideLeaseDone) : null;
            if (leaseMovedDone) touchIsolatedMtime(asideLeaseDone);
            if (!leaseMovedDone || !sameLeaseSnapshot(leaseAsideDone, leaseSnap2)) {
              if (leaseMovedDone) {
                restoreIsolatedFile(asideLeaseDone, leaseFile, leaseAsideDone && leaseAsideDone.mtimeMs);
                safeUnlinkOrPend(asideLeaseDone);
              }
              safeUnlinkOrPend(guardLeaseDone);
              restoreIsolatedFile(asideDone, file, doneSnapAside && doneSnapAside.mtimeMs);
              safeUnlinkOrPend(asideDone);
              safeUnlinkOrPend(guardDone);
              continue;
            }
            safeUnlinkOrPend(asideLeaseDone);
            safeUnlinkOrPend(guardLeaseDone);
          }
          safeUnlinkOrPend(asideDone);
          safeUnlinkOrPend(guardDone);
        }
        continue;
      }

      const lease1 = !isResult ? readClaimLease(leaseFile) : null;
      const ownsLease = Boolean(lease1 && lease1.claimed === name);
      const leaseSnap1 = ownsLease ? leaseSnapshot(leaseFile) : null;
      const snap1 = claimSnapshot(file);
      if (!snap1) continue;
      const latestMtime1 = leaseSnap1 ? Math.max(snap1.mtimeMs, leaseSnap1.mtimeMs) : snap1.mtimeMs;
      if (Date.now() - latestMtime1 < staleMs) continue;
      const snap2 = claimSnapshot(file);
      const leaseSnap2 = ownsLease ? leaseSnapshot(leaseFile) : null;
      if (!sameClaimSnapshot(snap1, snap2)) continue;
      if (ownsLease && !sameLeaseSnapshot(leaseSnap1, leaseSnap2)) continue;
      if (fs.existsSync(original) || (!isResult && hasTerminalJobResult(original))) continue;

      withJobCoord(
        file,
        (coordFence) => {
          coordFence();
          if (!fs.existsSync(file) || fs.existsSync(original) || (!isResult && hasTerminalJobResult(original))) return;
          const snapNow = claimSnapshot(file);
          if (!sameClaimSnapshot(snapNow, snap2)) return;
          if (ownsLease && !sameLeaseSnapshot(leaseSnapshot(leaseFile), leaseSnap2)) return;

          const reclaimTag = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
          const aside = `${file}.reclaim-${reclaimTag}`;
          const guardFile = reclaimGuardPath(aside);
          try {
            store.atomicWrite(
              guardFile,
              `${JSON.stringify({ owner: reclaimTag, target: name, at: new Date().toISOString() })}\n`,
            );
          } catch {
            return;
          }
          try {
            coordFence();
            fs.renameSync(file, aside);
          } catch {
            safeUnlinkOrPend(guardFile);
            return;
          }
          const snapAside = claimSnapshot(aside);
          touchIsolatedMtime(aside);

          if (ownsLease) {
            const asideLease = `${leaseFile}.reclaim-${reclaimTag}`;
            const leaseGuard = reclaimGuardPath(asideLease);
            try {
              store.atomicWrite(
                leaseGuard,
                `${JSON.stringify({ owner: reclaimTag, target: path.basename(leaseFile), at: new Date().toISOString() })}\n`,
              );
            } catch {
              restoreIsolatedFile(aside, file, snapAside && snapAside.mtimeMs);
              safeUnlinkOrPend(aside);
              safeUnlinkOrPend(guardFile);
              return;
            }
            let leaseMoved = false;
            try {
              coordFence();
              fs.renameSync(leaseFile, asideLease);
              leaseMoved = true;
            } catch {
              leaseMoved = false;
            }
            const leaseAside = leaseMoved ? leaseSnapshot(asideLease) : null;
            if (leaseMoved) touchIsolatedMtime(asideLease);
            const leaseActiveOrReplaced =
              !leaseMoved ||
              !sameLeaseSnapshot(leaseAside, leaseSnap2) ||
              !sameClaimSnapshot(snapAside, snap2) ||
              fs.existsSync(original) ||
              hasTerminalJobResult(original);
            if (leaseActiveOrReplaced) {
              if (leaseMoved) {
                restoreIsolatedFile(asideLease, leaseFile, leaseAside && leaseAside.mtimeMs);
                safeUnlinkOrPend(asideLease);
              }
              safeUnlinkOrPend(leaseGuard);
              restoreIsolatedFile(aside, file, snapAside && snapAside.mtimeMs);
              safeUnlinkOrPend(aside);
              safeUnlinkOrPend(guardFile);
              return;
            }
            coordFence();
            safeUnlinkOrPend(leaseGuard);
            safeUnlinkOrPend(asideLease);
            fs.renameSync(aside, original);
            safeUnlinkOrPend(guardFile);
            restored.push(original);
            return;
          }

          if (!sameClaimSnapshot(snapAside, snap2) || fs.existsSync(original) || (!isResult && hasTerminalJobResult(original))) {
            restoreIsolatedFile(aside, file, snapAside && snapAside.mtimeMs);
            safeUnlinkOrPend(aside);
            safeUnlinkOrPend(guardFile);
            return;
          }
          coordFence();
          // 旧版结果迁移先清理匹配租约，再改名，确保即使两步之间崩溃也不遗留过期租约。
          if (isResult) releaseOrphanLeaseForClaimed(leaseFile, name, claimedJobBaseForResult(file));
          fs.renameSync(aside, original);
          safeUnlinkOrPend(guardFile);
          restored.push(original);
        },
        coordOpts,
      );
    } catch {
      /* ignore */
    }
  }
  return restored;
}

/** 当前生效根目录：项目作用域时用当前工作区的 .agents/skills，否则全局根目录。 */
async function activeRoot() {
  const gRoot = globalRoot();
  const cfg = store.loadConfig(gRoot);
  if (cfg.scope === "project" && pi.workspace && typeof pi.workspace.get === "function") {
    try {
      const ws = await pi.workspace.get();
      if (ws && ws.path) {
        const root = store.learnedRoot(cfg, projectDirFor(ws.path));
        if (!store.samePath(root, gRoot)) return { root, scope: "project", cfg };
      }
    } catch {
      /* no workspace */
    }
  }
  return { root: gRoot, scope: "global", cfg };
}

async function syncConfigFromSettings() {
  const settings = (await pi.plugin.getSettings()) || {};
  const root = globalRoot();
  store.ensureDir(root);
  store.saveConfig(root, {
    enabled: settings.enabled !== false,
    reviewEnabled: settings.reviewEnabled !== false,
    reviewAfterToolCalls: Number(settings.reviewAfterToolCalls || 10),
    maxSkills: store.normalizeMaxSkills(settings.maxSkills),
    scope: settings.scope === "project" ? "project" : "global",
    writeApproval: settings.writeApproval || "notify",
    modelKey: String(settings.modelKey || ""),
  });
}

function extractJson(text) {
  return apply.extractJson(text);
}

async function resolveModelKey(configured) {
  if (configured && String(configured).includes("/")) return String(configured);
  const models = await pi.models.list();
  if (!Array.isArray(models) || !models.length) throw new Error("no authenticated model for review");
  const grok = models.find((m) => /grok/i.test(String(m.key || m.id || m.modelId || "")));
  return (grok && grok.key) || models[0].key;
}

function writeLastReview(root, summary) {
  try {
    store.atomicWrite(path.join(store.metaDir(root), "last-review.json"), `${JSON.stringify({ pluginVersion: PLUGIN_VERSION, ...summary }, null, 2)}
`);
  } catch {
    /* ignore */
  }
}

async function completeReview(modelKey, userContent, system) {
  const completion = await pi.agent.complete({
    modelKey,
    system: system || prompts.REVIEW_SYSTEM,
    messages: [{ role: "user", content: userContent }],
    tools: [],
  });
  return apply.completionText(completion);
}

async function processJob(file, options) {
  const opts = options && typeof options === "object" ? options : {};
  const coordOpts = Number.isFinite(Number(opts.coordLockStaleMs)) ? { lockStaleMs: Number(opts.coordLockStaleMs) } : {};
  assertClaimLeaseIntact(file);
  const raw = fs.readFileSync(file, "utf8");
  const job = JSON.parse(raw);
  const root = rootForJob(job, file);
  if (!root || (job.scope && job.scope !== scopeForRoot(root))) {
    // 任务记录与队列位置矛盾（或作用域对不上）：标记过期跳过，绝不搬到另一个作用域执行。
    withJobCoord(
      file,
      (coordFence) => {
        const publishFence = makeTerminalPublishFence(file, coordFence);
        publishFence();
        try {
          store.atomicWrite(resultPathFor(file, ".skip.json"), raw, { fence: publishFence });
          fs.unlinkSync(file);
        } catch (err) {
          if (err && (err.code === "CLAIM_LEASE_LOST" || err.code === "JOB_COORD_LOCK_LOST")) throw err;
        }
        releaseClaimLease(file);
      },
      coordOpts,
    );
    return;
  }
  const cfg = store.loadEffectiveConfig(root);
  if (!cfg.enabled || !cfg.reviewEnabled) {
    withJobCoord(
      file,
      (coordFence) => {
        const publishFence = makeTerminalPublishFence(file, coordFence);
        publishFence();
        store.atomicWrite(resultPathFor(file, ".skip.json"), raw, { fence: publishFence });
        try {
          fs.unlinkSync(file);
        } catch {
          /* ignore */
        }
        releaseClaimLease(file);
      },
      coordOpts,
    );
    return;
  }
  const targets = Array.isArray(job.repairTargets) ? job.repairTargets : [];
  const repairMode = job.reviewMode === "repair" && targets.length > 0;
  const system = repairMode ? prompts.REPAIR_SYSTEM : prompts.REVIEW_SYSTEM;
  const modelKey = await resolveModelKey(cfg.modelKey);
  let user = repairMode
    ? prompts.packRepairUser({ ...job, maxSkills: cfg.maxSkills })
    : prompts.packReviewUser({ ...job, maxSkills: cfg.maxSkills });
  assertClaimLeaseIntact(file);
  let text;
  try {
    text = await completeReview(modelKey, user, system);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (!/timed out|timeout/i.test(msg)) throw err;
    assertClaimLeaseIntact(file);
    text = await completeReview(modelKey, apply.shrinkReviewUser(user, 40000), system);
  }
  assertClaimLeaseIntact(file);
  let parsed;
  try {
    parsed = apply.extractJson(text);
  } catch (err) {
    assertClaimLeaseIntact(file);
    text = await completeReview(
      modelKey,
      apply.shrinkReviewUser(`${user}

Previous output was not JSON. Return ONLY the JSON object.`, 40000),
      system,
    );
    assertClaimLeaseIntact(file);
    parsed = apply.extractJson(text);
  }
  const normalized = apply.normalizeReview(parsed, repairMode ? 6 : 8);
  let ops = normalized.ops;
  let dropped = Number(normalized.droppedOps) || 0;
  if (repairMode) {
    // 服务端兜底：只能改队列里记录的那个文件，且必须带对应文件的版本摘要。
    const constrained = apply.constrainRepairOps(ops, targets, {
      root,
      skillPathFor: (name) => store.skillFile(root, name),
    });
    dropped += constrained.dropped.length;
    ops = constrained.ops;
  } else {
    // 普通复盘同样受快照约束：patch/write_file 只能作用于入队时快照里的技能，
    // 并强制使用快照摘要；create 原样放行（落盘拒绝同名已存在）。
    // 旧任务的 skillBodies 没有摘要时，对应 patch/write_file 会被丢弃，不做无摘要写入。
    const snapshotTargets = (Array.isArray(job.skillBodies) ? job.skillBodies : []).map((b) => ({
      name: b && b.name,
      digest: (b && b.digest) || "",
      root: (b && b.root) || root,
      path: (b && b.path) || path.join(root, String((b && b.name) || ""), "SKILL.md"),
      supportFiles: b && b.supportFiles,
      supportFilesComplete: b && b.supportFilesComplete,
    }));
    const constrained = apply.constrainReviewOps(ops, snapshotTargets, {
      root,
      skillPathFor: (name) => store.skillFile(root, name),
    });
    dropped += constrained.dropped.length;
    ops = constrained.ops;
  }
  const leaseFence = () => assertClaimLeaseIntact(file);
  leaseFence();
  const applied = ops.length
    ? store.applyOps(root, ops, "agent", {
        maxSkills: cfg.maxSkills,
        source: repairMode ? "repair" : "review",
        fence: leaseFence,
      })
    : [];
  if (applied.some((r) => r && r.error && /claim lease lost/i.test(String(r.error)))) {
    leaseFence();
  }
  const summary = {
    id: job.id,
    reviewMode: repairMode ? "repair" : "review",
    targets: targets.map((t) => t.name),
    decision: ops.length ? "update" : normalized.decision === "update" ? "skip" : normalized.decision,
    reason: normalized.reason,
    applied,
    droppedOps: dropped,
    modelKey,
    pluginVersion: PLUGIN_VERSION,
    at: new Date().toISOString(),
  };
  withJobCoord(
    file,
    (coordFence) => {
      const publishFence = makeTerminalPublishFence(file, coordFence);
      publishFence();
      store.atomicWrite(resultPathFor(file, ".done.json"), `${JSON.stringify(summary, null, 2)}\n`, {
        fence: publishFence,
      });
      writeLastReview(root, summary);
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
      releaseClaimLease(file);
    },
    coordOpts,
  );
  const wrote = applied.filter((r) => r.result && r.result.ok);
  const failed = applied.filter((r) => r.error);
  if (cfg.writeApproval !== "off" && pi.ui && typeof pi.ui.showToast === "function") {
    try {
      if (wrote.length) {
        const names = wrote.map((r) => r.result.name).join(", ");
        await pi.ui.showToast(`${repairMode ? "Repaired skill" : "Learned skill"}: ${names}`);
      } else if (summary.decision === "skip") {
        // stay quiet on skip
      } else if (failed.length) {
        await pi.ui.showToast(`Skill review failed: ${failed[0].error}`);
      }
    } catch {
      /* 通知弹窗失败不影响已提交完成的复盘任务状态 */
    }
  }
}

async function pollQueue() {
  if (running) return;
  running = true;
  try {
    const cfg = store.loadConfig(globalRoot());
    const roots = new Set([globalRoot()]);
    if (cfg.scope === "project") {
      try {
        const ws = pi.workspace && typeof pi.workspace.get === "function" ? await pi.workspace.get() : null;
        if (ws && ws.path) roots.add(store.learnedRoot(cfg, projectDirFor(ws.path)));
      } catch {
        /* no workspace */
      }
    }
    for (const root of roots) {
      const qdir = store.queueDir(root);
      if (!fs.existsSync(qdir)) continue;
      reclaimStaleClaims(qdir);
      const jobs = fs
        .readdirSync(qdir)
        .filter(
          (f) =>
            f.endsWith(".json") &&
            !f.includes(".done") &&
            !f.includes(".err") &&
            !f.includes(".skip") &&
            !f.includes(".claimed") &&
            !f.includes(".reclaim-"),
        )
        .sort();
      for (const name of jobs) {
        const file = path.join(qdir, name);
        // 原子认领：两个 worker 同时扫到同一任务时只有一个 rename 成功。
        const claimed = claimJobFile(file);
        if (!claimed) continue;
        const stopBeat = startClaimHeartbeat(claimed);
        try {
          await processJob(claimed);
        } catch (err) {
          if (
            (err && (err.code === "CLAIM_LEASE_LOST" || err.code === "JOB_COORD_LOCK_LOST")) ||
            !isClaimLeaseIntact(claimed)
          ) {
            // 租约或协调锁已失：任务已由回收方或新 worker 接管，绝不写入 .err.json 或删除文件。
          } else {
            try {
              withJobCoord(claimed, (coordFence) => {
                const publishFence = makeTerminalPublishFence(claimed, coordFence);
                if (!isClaimLeaseIntact(claimed)) return;
                if (hasTerminalJobResult(logicalJobPath(claimed))) {
                  // 终态结果（.done/.err/.skip）已落盘后的收尾异常：不再覆写 .err.json，只清理残留 claimed 与租约。
                  try {
                    coordFence();
                    if (fs.existsSync(claimed)) fs.unlinkSync(claimed);
                  } catch {
                    /* ignore */
                  }
                  releaseClaimLease(claimed);
                } else {
                  const msg = String(err && err.message ? err.message : err);
                  store.atomicWrite(
                    resultPathFor(claimed, ".err.json"),
                    `${JSON.stringify({ error: msg, at: new Date().toISOString() }, null, 2)}\n`,
                    { fence: publishFence },
                  );
                  try {
                    fs.unlinkSync(claimed);
                  } catch {
                    /* ignore */
                  }
                  releaseClaimLease(claimed);
                }
              });
            } catch {
              /* 协调锁易主或发布前失租时静默中止，不覆盖新结果 */
            }
          }
        } finally {
          stopBeat();
          claimLeases.delete(path.resolve(claimed));
        }
      }
    }
  } finally {
    running = false;
  }
}

async function onLoad() {
  await syncConfigFromSettings();
  try {
    const moved = store.migrateNestedLearned(globalRoot());
    if (moved.moved && moved.moved.length) {
      await pi.ui.showToast(`Moved ${moved.moved.length} skill(s) into Skills UI`);
    }
  } catch {
    /* ignore */
  }

  await pi.commands.register({
    id: "skill-learning.open",
    title: "Skill Learning: Library",
    keywords: ["skill", "learn", "library"],
    run: async () => {
      const { root } = await activeRoot();
      await pi.ui.showToast(`${store.listSkills(root).length} learned skill(s)`);
    },
  });

  await pi.commands.register({
    id: "skill-learning.review-now",
    title: "Skill Learning: Drain review queue",
    keywords: ["skill", "review"],
    run: async () => {
      await pollQueue();
      await pi.ui.showToast("Review queue drained");
    },
  });

  await pi.commands.register({
    id: "skill-learning.audit",
    title: "Skill Learning: Audit learned skills",
    keywords: ["skill", "audit", "stale"],
    run: async () => {
      // 按当前生效根目录审计：项目作用域审计工作区技能并把报告写到项目元目录，
      // 不能固定扫全局目录再套项目规则。
      const { root, scope: activeScope } = await activeRoot();
      const report = store.auditSkills(root, { verifyPaths: true, scope: activeScope });
      store.atomicWrite(
        path.join(store.metaDir(root), "last-audit.json"),
        `${JSON.stringify(report, null, 2)}\n`,
      );
      const stale = report.byCategory["stale-content"] || 0;
      const scope = report.byCategory["scope-misplacement"] || 0;
      await pi.ui.showToast(
        `${report.skills} skill(s), ${report.findings} finding(s)${stale ? ` · ${stale} stale path` : ""}${scope ? ` · ${scope} scope` : ""}`,
      );
    },
  });

  if (pi.events && typeof pi.events.on === "function") {
    settingsEventBus = pi.events;
    settingsChangedHandler = () => {
      void syncConfigFromSettings().catch((err) => {
        console.error("[skill-learning] settings sync failed:", err);
      });
    };
    settingsEventBus.on("plugin:settingsChanged", settingsChangedHandler);
  }

  pi.services.register({
    id: "reviewer",
    start: ({ log }) => {
      log("skill-learning reviewer started");
      void pollQueue();
      pollTimer = setInterval(() => {
        void pollQueue();
      }, 3000);
    },
    stop: () => {
      clearInterval(pollTimer);
      pollTimer = undefined;
    },
  });
}

async function onUnload() {
  clearInterval(pollTimer);
  pollTimer = undefined;
  if (settingsEventBus && settingsChangedHandler && typeof settingsEventBus.off === "function") {
    settingsEventBus.off("plugin:settingsChanged", settingsChangedHandler);
  }
  settingsEventBus = undefined;
  settingsChangedHandler = undefined;
  try {
    await pi.commands.unregister("skill-learning.open");
    await pi.commands.unregister("skill-learning.review-now");
    await pi.commands.unregister("skill-learning.audit");
  } catch {
    /* ignore */
  }
}

async function onPanelInvoke(channel) {
  if (channel === "library.list") {
    const { root } = await activeRoot();
    const cfg = store.loadEffectiveConfig(root);
    return {
      skills: store.listSkills(root),
      config: cfg,
      root,
      repairs: store.repairLog(root, 12),
    };
  }
  if (channel === "library.archive") {
    return { error: "use the agent skill_manage delete action, or restore from .archive/" };
  }
  return { error: `unknown channel ${channel}` };
}
module.exports = { onLoad, onUnload, onPanelInvoke, processJob, pollQueue, rootForJob, queueRootForFile, claimJobFile, reclaimStaleClaims, startClaimHeartbeat, logicalJobPath, activeRoot, leasePathFor, readClaimLease, isClaimLeaseIntact, assertClaimLeaseIntact, releaseClaimLease, cleanupOrphanReclaims, getPendingReclaimCleanups, hasTerminalJobResult, reclaimGuardPath, isReclaimGuardActive, withJobCoord };
