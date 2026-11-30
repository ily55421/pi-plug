"use strict";
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { execFileSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const mainPath = path.resolve(__dirname, "..", "main.js");
const pluginRoot = path.dirname(mainPath);
const scopeA = "e:/benchmark/current";
const samples = 12;
// 固定旧版本提交，避免发布提交之后 HEAD 变化使性能对照失去基线。
const baselineRef = process.env.MEMORY_BENCHMARK_BASELINE || "0d98e91cc63b66b3db553cef0870b1dcab67c972";
function record(id, scope, count) {
  const value = { id, text: `Redis 缓存项目部署约定 ${id} ` + "服务端统一使用缓存并保留回滚能力。".repeat(8),
    category: "project", layer: "L2", semanticKey: `project.cache.${id}`, status: "confirmed", revision: count + 1,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    evidence: "这个项目使用 Redis 缓存", evidenceHash: "a".repeat(64), sourceHash: "b".repeat(64), assertion: "explicit", scope,
    scopeName: scope.split("/").pop(), history: [] };
  const { id: unusedId, createdAt: unusedCreated, history: unusedHistory, ...snapshot } = value;
  value.history = Array.from({ length: count }, (_, i) => ({ ...snapshot, revision: i + 1 }));
  return value;
}
function settingsFor(scopesCount, historyCount) {
  const scopes = {};
  for (let i = 0; i < scopesCount; i++) {
    const key = i === 0 ? scopeA : `e:/benchmark/project${i}`;
    scopes[key] = { records: Array.from({ length: 200 }, (_, j) => record(`r${i}_${j}`, key, historyCount)) };
  }
  return { memoryState: { version: 2, scopes } };
}
async function load(source, settings, withEvents) {
  const tools = new Map();
  const listeners = new Map();
  const stats = { reads: 0, cloneMs: 0 };
  const pi = {
    plugin: {
      getSettings: async () => {
        const started = performance.now();
        const result = structuredClone(settings);
        stats.cloneMs += performance.now() - started;
        stats.reads++;
        return result;
      },
      setSettings: async () => { throw new Error("基准测试禁止写入"); },
    },
    workspace: { get: async () => ({ path: "E:\\benchmark\\current", name: "current" }) },
    agent: { registerTool: async (def) => tools.set(def.name, def), unregisterTool: async (name) => tools.delete(name) },
  };
  if (withEvents) pi.events = { on: (name, handler) => listeners.set(name, handler), off: (name) => listeners.delete(name) };
  const sandbox = { pi, module: { exports: {} }, require: createRequire(mainPath), TextEncoder };
  vm.runInNewContext(source, sandbox, { filename: mainPath });
  await sandbox.module.exports.onLoad();
  return { stats, mod: sandbox.module.exports, call: () => tools.get("memory_recall").execute({ query: "Redis 缓存" }, { sessionId: "benchmark" }) };
}
const rounded = (value) => Math.round(value * 100) / 100;
async function measure(label, source, config, events) {
  const settings = settingsFor(config.scopes, config.history);
  const bytes = Buffer.byteLength(JSON.stringify(settings));
  const h = await load(source, settings, events);
  for (let i = 0; i < 2; i++) assert.equal((await h.call()).ok, true);
  if (global.gc) global.gc();
  h.stats.reads = 0;
  h.stats.cloneMs = 0;
  const durations = [];
  for (let i = 0; i < samples; i++) {
    const started = performance.now();
    const response = await h.call();
    durations.push(performance.now() - started);
    assert.equal(response.ok, true);
    assert.ok(response.hits.some((hit) => hit.text.includes("Redis")));
    assert.ok(JSON.stringify({ hits: response.hits, pending: response.pending }).length <= 4500);
  }
  durations.sort((a, b) => a - b);
  const result = { mode: label, scopes: config.scopes, recordsPerScope: 200, historyPerRecord: config.history,
    settingsMiB: rounded(bytes / 1024 / 1024), p50Ms: rounded(durations[Math.floor(samples / 2)]),
    p95Ms: rounded(durations[Math.ceil(samples * 0.95) - 1]), settingsReads: h.stats.reads,
    averageCloneMs: rounded(h.stats.cloneMs / samples) };
  await h.mod.onUnload();
  return result;
}
function baselineFromGit() {
  try {
    const options = { cwd: path.resolve(pluginRoot, ".."), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true };
    return { source: execFileSync("git", ["show", `${baselineRef}:memory-governed/main.js`], options),
      version: JSON.parse(execFileSync("git", ["show", `${baselineRef}:memory-governed/manifest.json`], options)).version };
  } catch { return null; }
}
async function main() {
  if (process.argv[2] === "--case") {
    const config = JSON.parse(process.argv[3]);
    const source = config.kind === "baseline" ? baselineFromGit()?.source : fs.readFileSync(mainPath, "utf8");
    if (!source) throw new Error("指定的 Git 基线不可用");
    console.log(JSON.stringify(await measure(config.label, source, config, config.events)));
    return;
  }
  const baseline = baselineFromGit();
  const currentVersion = JSON.parse(fs.readFileSync(path.join(pluginRoot, "manifest.json"), "utf8")).version;
  const results = [];
  for (const size of [{ scopes: 1, history: 0 }, { scopes: 1, history: 25 }, { scopes: 5, history: 25 }]) {
    const modes = [
      ...(baseline ? [{ kind: "baseline", label: `基线 ${baseline.version}`, events: false }] : []),
      { kind: "current", label: `当前 ${currentVersion}：无设置事件`, events: false },
      { kind: "current", label: `当前 ${currentVersion}：有设置事件`, events: true },
    ];
    // 各组使用独立进程，避免先前大快照分组的堆压力污染后续结果。
    for (const mode of modes) {
      const output = execFileSync(process.execPath, ["--expose-gc", __filename, "--case", JSON.stringify({ ...size, ...mode })],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      results.push(JSON.parse(output));
    }
  }
  console.log(JSON.stringify({ note: "每组独立进程；预热2次后GC、采样12次。合成虚拟宿主，不含真实 IPC、磁盘和宿主容量限制。超出新写入预算的数据组仅测旧数据兼容读取。",
    baselineRef, baselineAvailable: Boolean(baseline), results }, null, 2));
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
