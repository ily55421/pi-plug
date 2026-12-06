import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { cpus, release } from "node:os";
import path from "node:path";
import { loadOfficialRunner } from "../tests/host-harness.mjs";
import { realFixture, mainText, cleanText } from "../tests/real-fixture.mjs";

assert.equal(process.platform, "linux");
const output = process.argv[2];
assert.ok(output);
const start = performance.now();
const results = {};
const resources = [];
let sampling = false;
async function readOrNull(name) { try { return await readFile(name, "utf8"); } catch { return null; } }
async function processTree(pid, seen = new Set()) {
  if (seen.has(pid)) return seen;
  seen.add(pid);
  const children = (await readOrNull(`/proc/${pid}/task/${pid}/children`) ?? "").trim().split(/\s+/).filter(Boolean);
  for (const child of children) await processTree(Number(child), seen);
  return seen;
}
async function sampleResources() {
  if (sampling) return;
  sampling = true;
  try {
    let rssBytes = 0;
    const pids = [...await processTree(process.pid)];
    for (const pid of pids) {
      const status = await readOrNull(`/proc/${pid}/status`);
      rssBytes += Number(/VmRSS:\s+(\d+)/.exec(status ?? "")?.[1] ?? 0) * 1024;
    }
    resources.push({ elapsedMs: performance.now() - start, processCount: pids.length, treeRssBytes: rssBytes, cgroupMemoryBytes: Number(await readOrNull("/sys/fs/cgroup/memory.current")) || null });
  } finally { sampling = false; }
}
const sampler = setInterval(() => { void sampleResources(); }, 50);
const cpuStart = await readOrNull("/sys/fs/cgroup/cpu.stat");
const cpuValue = (text) => Number(/^usage_usec\s+(\d+)/m.exec(text ?? "")?.[1] ?? 0);
const percentile = (sorted, quantile) => sorted[Math.max(0, Math.ceil(sorted.length * quantile) - 1)];
function summarize(samples, elapsedMs) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { count: samples.length, meanMs: samples.reduce((a, b) => a + b, 0) / samples.length, p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95), minMs: sorted[0], maxMs: sorted.at(-1), elapsedMs, operationsPerSecond: samples.length * 1000 / elapsedMs, samplesMs: samples };
}
async function measure(name, count, operation) {
  const samples = [];
  const started = performance.now();
  for (let index = 0; index < count; index++) {
    const before = performance.now();
    await operation(index);
    samples.push(performance.now() - before);
  }
  results[name] = summarize(samples, performance.now() - started);
  console.log(`${name}: n=${count} p50=${results[name].p50Ms.toFixed(2)}ms p95=${results[name].p95Ms.toFixed(2)}ms`);
}
const settingsDir = path.join(process.env.PI_DESKTOP_DATA_DIR, "plugins", "data", "local.code-intel");
await mkdir(settingsDir, { recursive: true });
const active = new Set();
let session = 0;
async function createProject() {
  const f = await realFixture();
  // 100 个文件，每文件 40 个导出；没有网络、外部库或随机输入。
  for (let moduleIndex = 0; moduleIndex < 100; moduleIndex++) {
    await writeFile(path.join(f.root, `module-${moduleIndex}.ts`), Array.from({ length: 40 }, (_, index) => `export const value${index}: number = ${moduleIndex * 40 + index};`).join("\n"));
  }
  await writeFile(path.join(settingsDir, "settings.json"), JSON.stringify(f.settings));
  const host = await loadOfficialRunner(f.root, `benchmark-${++session}`);
  const close = async () => { await host.runner.dispose(); await f.close(); active.delete(project); };
  const project = { ...f, host, close };
  active.add(project);
  return project;
}
const hover = { action: "hover", path: "main.ts", line: 2, utf16Column: 31 };
async function query(project, params) {
  const result = await project.host.query(params);
  assert.equal(result.details.ok, true, JSON.stringify(result.details));
  return result;
}
try {
  const coldSamples = [];
  for (let index = 0; index < 5; index++) {
    const project = await createProject();
    const before = performance.now();
    const value = await query(project, hover);
    assert.match(value.details.text, /add/);
    // 只测首次查询，不含夹具创建、loader 和清理耗时。
    coldSamples.push(performance.now() - before);
    await project.close();
  }
  results.coldHover = summarize(coldSamples, coldSamples.reduce((a, b) => a + b, 0));
  console.log(`coldHover: n=5 p50=${results.coldHover.p50Ms.toFixed(2)}ms p95=${results.coldHover.p95Ms.toFixed(2)}ms`);
  const project = await createProject();
  for (let index = 0; index < 10; index++) await query(project, hover);
  await measure("warmHover", 100, () => query(project, hover));
  await measure("warmDefinition", 50, async () => {
    const value = await query(project, { ...hover, action: "definition" });
    assert.ok(value.details.items.some((item) => item.path === "lib.ts"));
  });
  await measure("warmReferences", 30, () => query(project, { action: "references", path: "lib.ts", line: 1, utf16Column: 17, includeDeclaration: true }));
  await measure("warmDocumentSymbols", 30, () => query(project, { action: "documentSymbols", path: "main.ts" }));
  await measure("editToDiagnostics", 20, async (index) => {
    const text = (index % 2 ? cleanText : mainText) + `// revision ${index}\n`;
    await writeFile(path.join(project.root, "main.ts"), text);
    const value = await query(project, { action: "diagnostics", path: "main.ts" });
    assert.equal(value.details.fresh, true);
    assert.equal(value.details.items.some((item) => item.code === "2322"), index % 2 === 0);
  });
  await measure("editHook", 20, async (index) => {
    await writeFile(path.join(project.root, "main.ts"), mainText + `// hook ${index}\n`);
    const patch = await project.host.edit({ type: "tool_result", toolName: "Write", toolCallId: `edit-${index}`, input: { path: "main.ts" }, content: [{ type: "text", text: "write-ok" }], details: {}, isError: false });
    assert.match(patch?.content?.at(-1)?.text ?? "", /2322/);
  });
  const other = await createProject();
  for (let index = 0; index < 5; index++) await query(other, hover);
  const parallel = [];
  const parallelStart = performance.now();
  await Promise.all(Array.from({ length: 8 }, async (_, worker) => {
    const chosen = worker % 2 ? project : other;
    for (let index = 0; index < 25; index++) {
      const before = performance.now();
      await query(chosen, hover);
      parallel.push(performance.now() - before);
    }
  }));
  results.twoWorkspaceConcurrency8 = summarize(parallel, performance.now() - parallelStart);
  const treeBeforeCleanup = [...await processTree(process.pid)];
  await other.close();
  await project.close();
  await sampleResources();
  const remainingChildren = [...await processTree(process.pid)].filter((pid) => pid !== process.pid);
  assert.deepEqual(remainingChildren, []);
  const cpuEnd = await readOrNull("/sys/fs/cgroup/cpu.stat");
  const report = {
    schemaVersion: 1, capturedAt: new Date().toISOString(), hostRevision: "516814bf519994b2677bc2addbdd9fb93fa51e18",
    node: process.version, kernel: release(), arch: process.arch, visibleCpuCount: cpus().length,
    workload: { projectFiles: 103, syntheticModules: 100, exportsPerModule: 40, coldSamples: 5, warmupQueries: 10, concurrency: 8, concurrentWorkspaces: 2, samplingIntervalMs: 50 },
    results, resources: { cgroupCpuUsec: cpuValue(cpuEnd) - cpuValue(cpuStart), totalWallMs: performance.now() - start, peakTreeRssBytes: Math.max(...resources.map((sample) => sample.treeRssBytes)), peakCgroupMemoryBytes: Math.max(...resources.map((sample) => sample.cgroupMemoryBytes ?? 0)), maxProcessCount: Math.max(...resources.map((sample) => sample.processCount)), samples: resources, treeBeforeCleanup, remainingChildren },
  };
  await writeFile(output, JSON.stringify(report, null, 2));
  console.log(`Benchmark written: ${output}`);
} finally {
  clearInterval(sampler);
  for (const project of [...active]) await project.close();
}
