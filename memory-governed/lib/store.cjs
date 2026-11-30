"use strict";
const { KEY_STATE, CATEGORIES, STATUSES, MAX_STATE_BYTES, MAX_SCOPE_BYTES, MAX_RECORD_BYTES,
  REVOCATION_RESERVE_BYTES, isObject, owns, memoryError, jsonBytes } = require("./core.cjs");
const { stripDerivedConflicts } = require("./governance.cjs");

function stateFor(settings, scopeKey) {
  const scopes = settings[KEY_STATE]?.scopes ?? {};
  if (!owns(scopes, scopeKey)) return { records: [], settings };
  const bucket = scopes[scopeKey];
  const ids = new Set();
  if (!isObject(bucket) || !Array.isArray(bucket.records)) throw memoryError("MEMORY_STATE_INVALID", "项目记忆格式无效，已保留原数据。");
  for (const r of bucket.records) {
    if (!isObject(r) || typeof r.id !== "string" || !r.id || ids.has(r.id) || typeof r.text !== "string" ||
      typeof r.semanticKey !== "string" || !STATUSES.includes(r.status) || !CATEGORIES.includes(r.category) ||
      !Number.isSafeInteger(r.revision) || r.revision < 1 || !Array.isArray(r.history) || r.history.some((h) => !isObject(h)) ||
      (r.revokeScope !== undefined && !["record", "semanticKey"].includes(r.revokeScope))) {
      throw memoryError("MEMORY_STATE_INVALID", "项目记忆记录无效，已停止操作并保留原数据。");
    }
    ids.add(r.id);
  }
  return { records: bucket.records, settings };
}
function normalizeSettings(settings) {
  if (!isObject(settings)) throw memoryError("MEMORY_STATE_INVALID", "插件设置格式无效，已停止操作。");
  const all = settings[KEY_STATE];
  if (all !== undefined && (!isObject(all) || all.version !== 2 || !isObject(all.scopes))) throw memoryError("MEMORY_STATE_INVALID", "记忆存储格式或版本无效，已保留原数据。");
  if (!all) return settings;
  // 保留旧根目录兼容性，读取本身不写回。
  for (const legacyKey of Object.keys(all.scopes)) {
    const canonicalKey = legacyKey === "" ? "/" : /^[a-z]:$/i.test(legacyKey) ? legacyKey.toLowerCase() + "/" : legacyKey;
    if (canonicalKey === legacyKey) continue;
    const legacy = stateFor(settings, legacyKey);
    const current = stateFor(settings, canonicalKey);
    const byId = new Map();
    for (const record of [...current.records, ...legacy.records]) {
      const normalizedRecord = { ...record, scope: canonicalKey };
      const existing = byId.get(record.id);
      if (existing && JSON.stringify(existing) !== JSON.stringify(normalizedRecord)) throw memoryError("MEMORY_STATE_INVALID", "旧新根目录记忆存在同 ID 冲突，已保留原数据。");
      byId.set(record.id, normalizedRecord);
    }
    all.scopes[canonicalKey] = { ...all.scopes[legacyKey], ...all.scopes[canonicalKey], records: [...byId.values()] };
    delete all.scopes[legacyKey];
  }
  return settings;
}
function measure(settings) {
  const scopes = settings[KEY_STATE]?.scopes ?? {};
  const scopeBytes = new Map();
  const recordBytes = new Map();
  let historyBytes = 0;
  for (const key of Object.keys(scopes)) {
    const { records } = stateFor(settings, key);
    scopeBytes.set(key, jsonBytes(scopes[key]));
    for (const record of records) {
      recordBytes.set(`${key}\0${record.id}`, jsonBytes(record));
      historyBytes += jsonBytes(record.history);
    }
  }
  return { settingsBytes: jsonBytes(settings), stateBytes: jsonBytes(settings[KEY_STATE] ?? { version: 2, scopes: {} }), scopeBytes, recordBytes, historyBytes };
}
function assertCapacity(previous, next, withdrawal = false) {
  const extra = withdrawal ? REVOCATION_RESERVE_BYTES : 0;
  function limitGrowth(before, after, limit, label) {
    if (after > limit && after > before) throw memoryError("MEMORY_STORAGE_LIMIT", `${label}超过插件字节预算（${after}/${limit}）；原数据未修改，请先导出复核。`);
  }
  limitGrowth(previous.settingsBytes, next.settingsBytes, MAX_STATE_BYTES + extra, "全部设置");
  for (const [key, bytes] of next.scopeBytes) limitGrowth(previous.scopeBytes.get(key) || 0, bytes, MAX_SCOPE_BYTES + extra / 2, "项目记忆");
  for (const [key, bytes] of next.recordBytes) limitGrowth(previous.recordBytes.get(key) || 0, bytes, MAX_RECORD_BYTES + extra / 16, "单条记忆及历史");
}
function createStore({ getSettings, setSettings, checkCancelled }) {
  const baselines = new WeakMap();
  const measurements = new WeakMap();
  let snapshotEnabled = false;
  let readSnapshot = null;
  let epoch = 0;
  function invalidate() { epoch++; readSnapshot = null; }
  function setSnapshotEnabled(enabled) { snapshotEnabled = enabled; invalidate(); }
  async function readSettings(options = {}) {
    if (snapshotEnabled && !options.fresh && readSnapshot) return readSnapshot;
    const startedEpoch = epoch;
    let settings;
    try {
      settings = await getSettings();
    } catch {
      invalidate();
      throw memoryError("MEMORY_STORAGE_UNAVAILABLE", "无法读取记忆设置，请稍后重试。");
    }
    settings = normalizeSettings(settings);
    if (options.mutation) baselines.set(settings, measure(settings));
    // 修改使用独立的新快照；绝不把将被原地修改的记录放进只读缓存。
    if (snapshotEnabled && !options.mutation && startedEpoch === epoch) readSnapshot = settings;
    return settings;
  }
  async function readState(operation, options = {}) {
    const settings = await readSettings(options);
    checkCancelled(operation);
    return stateFor(settings, operation.scope.key);
  }
  async function persistSettings(settings, scopes, operation) {
    const nextSettings = { ...settings, [KEY_STATE]: { version: 2, scopes } };
    const previous = baselines.get(settings);
    if (!previous) throw memoryError("MEMORY_STATE_INVALID", "写入缺少原始容量快照，已停止操作。");
    const next = measure(nextSettings);
    assertCapacity(previous, next, operation.withdrawal);
    checkCancelled(operation);
    invalidate();
    try {
      await setSettings(nextSettings);
    } catch {
      throw memoryError("MEMORY_STORAGE_UNAVAILABLE", "保存结果尚未确认；请先重新读取状态，确认是否已落库，再决定是否重试。");
    } finally {
      // setSettings 先落盘再报错也不能继续使用旧只读快照。
      invalidate();
    }
  }
  async function writeState(state, operation) {
    stripDerivedConflicts(state.records);
    const scopes = { ...state.settings[KEY_STATE]?.scopes };
    scopes[operation.scope.key] = { records: state.records, updatedAt: new Date().toISOString() };
    await persistSettings(state.settings, scopes, operation);
  }
  function stats(settings, scopeKey) {
    let measured = measurements.get(settings);
    if (!measured) { measured = measure(settings); measurements.set(settings, measured); }
    const records = stateFor(settings, scopeKey).records;
    const scopeBytes = measured.scopeBytes.get(scopeKey) || 0;
    const exceeded = measured.settingsBytes > MAX_STATE_BYTES || scopeBytes > MAX_SCOPE_BYTES ||
      records.some((r) => (measured.recordBytes.get(`${scopeKey}\0${r.id}`) || 0) > MAX_RECORD_BYTES);
    return {
      storage: { settingsBytes: measured.settingsBytes, stateBytes: measured.stateBytes, scopeBytes, historyBytes: measured.historyBytes,
        scopes: measured.scopeBytes.size, tombstones: records.filter((r) => r.status === "revoked").length },
      capacity: { maxStateBytes: MAX_STATE_BYTES, maxScopeBytes: MAX_SCOPE_BYTES, maxRecordBytes: MAX_RECORD_BYTES,
        revocationReserveBytes: REVOCATION_RESERVE_BYTES, warningRatio: 0.8, exceeded,
        warning: exceeded || measured.settingsBytes >= MAX_STATE_BYTES * 0.8 || scopeBytes >= MAX_SCOPE_BYTES * 0.8 },
    };
  }
  return { readSettings, readState, stateFor, persistSettings, writeState, invalidate, setSnapshotEnabled, stats,
    snapshotEnabled: () => snapshotEnabled };
}
module.exports = { stateFor, normalizeSettings, measure, assertCapacity, createStore };
