import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

// 采样在计时段之外异步运行；两版在独立 Node 进程中串行测试。
const auditRoot = path.dirname(fileURLToPath(import.meta.url));
const environment = JSON.parse(await readFile(path.join(auditRoot, 'environment.json'), 'utf8'));
const execFileAsync = promisify(execFile);
const fixtures = path.join(auditRoot, 'fixtures');
const resultsRoot = path.join(auditRoot, 'results');
const me = fileURLToPath(import.meta.url);
const stats = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return { n: samples.length, p50: sorted[Math.max(0, Math.ceil(sorted.length * .50) - 1)], p95: sorted[Math.max(0, Math.ceil(sorted.length * .95) - 1)], mean: samples.reduce((a, b) => a + b, 0) / samples.length, min: sorted[0], max: sorted.at(-1), samples };
};
const ctx = (cwd, id) => ({ cwd, sessionManager: { getSessionId: () => id } });

async function createFixtures() {
  for (const language of ['typescript', 'pyright']) {
    const ts = language === 'typescript';
    const ext = ts ? 'ts' : 'py';
    for (const kind of ['lifecycle', 'pressure', 'references']) {
      const root = path.join(fixtures, language, kind);
      await mkdir(root, { recursive: true });
      await writeFile(path.join(root, ts ? 'tsconfig.json' : 'pyrightconfig.json'), JSON.stringify(ts ? { compilerOptions: { strict: true, target: 'ES2020', noEmit: true }, include: ['*.ts'] } : { typeCheckingMode: 'basic', include: ['*.py'] }));
      if (kind === 'lifecycle') {
        await writeFile(path.join(root, `lib.${ext}`), ts ? 'export function shared(x: number): number { return x + 1; }\n' : 'def shared(x: int) -> int:\n    return x + 1\n');
        await writeFile(path.join(root, `main.${ext}`), ts ? 'import { shared } from "./lib";\nexport const answer = shared(3);\n' : 'from lib import shared\nanswer = shared(3)\n');
      } else if (kind === 'pressure') {
        for (let i = 0; i < 48; i++) {
          const head = ts ? `export function marker_${i}(x: number): number { return x + ${i}; }\n` : `def marker_${i}(x: int) -> int:\n    return x + ${i}\n`;
          const comment = (ts ? '// ' : '# ') + '文档缓存压力测试使用确定性 ASCII 填充'.replace(/[^\x00-\x7f]/g, 'x') + 'x'.repeat(100) + '\n';
          const text = head + comment.repeat(Math.ceil((65536 - Buffer.byteLength(head)) / Buffer.byteLength(comment)));
          await writeFile(path.join(root, `f${String(i).padStart(2, '0')}.${ext}`), text);
        }
      } else {
        await writeFile(path.join(root, `lib.${ext}`), ts ? 'export function shared(x: number): number { return x + 1; }\n' : 'def shared(x: int) -> int:\n    return x + 1\n');
        for (let i = 0; i < 40; i++) await writeFile(path.join(root, `c${String(i).padStart(2, '0')}.${ext}`), ts ? `import { shared } from "./lib";\nexport const answer_${i} = shared(${i});\n` : `from lib import shared\nanswer_${i} = shared(${i})\n`);
      }
    }
  }
}
async function worker(variant, language, round) {
  const base = path.join(auditRoot, variant, 'extension');
  const { LspManager } = await import(pathToFileURL(path.join(base, 'lsp-manager.mjs')));
  const { LspClient } = await import(pathToFileURL(path.join(base, 'lsp-client.mjs')));
  const { LIMITS } = await import(pathToFileURL(path.join(base, 'config.mjs')));
  const { executeCodeIntel } = await import(pathToFileURL(path.join(base, 'tool.mjs')));
  const ts = language === 'typescript';
  const ext = ts ? 'ts' : 'py';
  const managers = new Set();
  const rootPids = new Set();
  const observedPids = new Set();
  const resources = [];
  const settings = { diagnosticsAfterEdit: true, diagnosticsWaitMs: 1500, serversJson: JSON.stringify({ servers: [
    ...['typescript', 'pyright', 'gopls', 'jdtls'].filter((id) => id !== language).map((id) => ({ id, enabled: false })),
    { id: language, command: process.execPath, args: [environment.toolchains[language].entry, '--stdio'], extensions: [`.${ext}`], languageId: ts ? 'typescript' : 'python', initializationOptions: ts ? { disableAutomaticTypingAcquisition: true, tsserver: { useSyntaxServer: 'never' } } : {} },
  ] }) };
  function manager(limits = {}) {
    const counters = { didOpen: 0, didClose: 0, didChange: 0, reads: 0 };
    const merged = { ...LIMITS, ...limits };
    const item = new LspManager({ settingsProvider: () => settings, limits, clientFactory: (options) => {
      const client = new LspClient({ ...options, limits: merged });
      const notify = client.notify.bind(client);
      client.notify = (method, params) => { if (method.startsWith('textDocument/did')) { const key = method.slice('textDocument/'.length); if (key in counters) counters[key]++; } return notify(method, params); };
      const read = client.readDocument.bind(client);
      client.readDocument = (...args) => { counters.reads++; return read(...args); };
      return client;
    } });
    item.counters = counters;
    managers.add(item);
    return item;
  }
  const clientOf = (item) => [...item.workspaces.values()].flatMap((workspace) => [...workspace.clients.values()].map(({ client }) => client))[0];
  async function run(item, cwd, sessionId, params) {
    const result = await executeCodeIntel({ manager: item, cwd, sessionId, params });
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    const client = clientOf(item);
    if (client?.child?.pid) rootPids.add(client.child.pid);
    return result.details;
  }
  async function timeQuery(item, cwd, sessionId, params) {
    const start = performance.now();
    const result = await run(item, cwd, sessionId, params);
    return { ms: performance.now() - start, result };
  }
  async function snapshot(label, item) {
    global.gc?.();
    const start = performance.now();
    const command = "$ProgressPreference='SilentlyContinue'; $WarningPreference='SilentlyContinue'; @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; name=$_.Name; rss=[double]$_.WorkingSetSize; private=[double]$_.PrivatePageCount; cpu=([double]$_.KernelModeTime+[double]$_.UserModeTime)/10000000} }) | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
    const rows = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
    const picked = new Set([...rootPids, ...observedPids]);
    let changed = true;
    while (changed) { changed = false; for (const row of rows) if (picked.has(row.parent) && !picked.has(row.pid)) { picked.add(row.pid); changed = true; } }
    const servers = rows.filter((row) => picked.has(row.pid));
    for (const row of servers) observedPids.add(row.pid);
    const clients = item ? [...item.workspaces.values()].flatMap((workspace) => [...workspace.clients.values()].map(({ client }) => client)) : [];
    const docs = clients.flatMap((client) => [...client.documents.values()]);
    const info = { label, atMs: (start + performance.now()) / 2, sampleCostMs: performance.now() - start, serverRssMiB: servers.reduce((n, row) => n + row.rss, 0) / 1048576, serverPrivateMiB: servers.reduce((n, row) => n + row.private, 0) / 1048576, serverCpuSeconds: servers.reduce((n, row) => n + row.cpu, 0), serverProcessCount: servers.length, serverProcesses: servers, pluginProcessMemory: process.memoryUsage(), openDocuments: docs.length, retainedTextUtf8Bytes: docs.reduce((n, doc) => n + Buffer.byteLength(doc.text), 0), workspaceCount: item?.workspaces.size ?? 0 };
    resources.push(info);
    return info;
  }
  const output = { variant, language, round, startedAt: new Date().toISOString(), defaults: LIMITS, workerPid: process.pid, resources };
  try {
    const lifeRoot = path.join(fixtures, language, 'lifecycle');
    const mainText = await readFile(path.join(lifeRoot, `main.${ext}`), 'utf8');
    const hover = { action: 'hover', path: `main.${ext}`, line: 2, utf16Column: mainText.split('\n')[1].indexOf('shared') + 1 };
    const cold = [], warm = [], reopen = [], release = [], samePid = [];
    for (let n = 0; n < 3; n++) {
      const item = manager();
      const first = await timeQuery(item, lifeRoot, 'first', hover);
      assert.match(first.result.text, /shared/);
      cold.push(first.ms);
      const pid = clientOf(item).child.pid;
      for (let i = 0; i < 10; i++) await run(item, lifeRoot, 'first', hover);
      for (let i = 0; i < 50; i++) warm.push((await timeQuery(item, lifeRoot, 'first', hover)).ms);
      if (n === 0) await snapshot('one-file-active', item);
      const releaseStart = performance.now();
      await item.releaseSession(ctx(lifeRoot, 'first'));
      release.push(performance.now() - releaseStart);
      if (n === 0) {
        await delay(800);
        const idleStart = await snapshot('no-session-idle-start', item);
        await delay(2000);
        const idleEnd = await snapshot('no-session-idle-end', item);
        output.idleCpuOneCorePercent = (idleEnd.serverCpuSeconds - idleStart.serverCpuSeconds) / ((idleEnd.atMs - idleStart.atMs) / 1000) * 100;
      }
      reopen.push((await timeQuery(item, lifeRoot, 'second', hover)).ms);
      samePid.push(clientOf(item).child.pid === pid);
      await item.closeAll();
      managers.delete(item);
    }
    output.lifecycle = { cold: stats(cold), warm: stats(warm), reopenAfterSessionClose: stats(reopen), releaseSession: stats(release), samePidAfterSessionClose: samePid };
    console.log(JSON.stringify({ progress: 'lifecycle', variant, language, round }));
    // 缩短 idle 阈值只验证状态转移；不把 800ms 声称为真实默认的5/10分钟实测。
    const idleManager = manager({ idleShutdownMs: 150 });
    await run(idleManager, lifeRoot, 'idle-session', hover);
    const idleClient = clientOf(idleManager);
    const idlePid = idleClient.child.pid;
    await delay(800);
    if (variant === 'before') {
      const deadline = performance.now() + 4000;
      while (idleClient.state !== 'stopped' && performance.now() < deadline) await delay(20);
      assert.equal(idleClient.state, 'stopped');
    } else assert.equal(idleClient.state, 'ready');
    const stateBeforeResume = idleClient.state;
    const resumed = await timeQuery(idleManager, lifeRoot, 'idle-session', hover);
    output.activeIdle = { thresholdOverrideMs: 150, waitMs: 800, stateBeforeResume, samePid: clientOf(idleManager).child.pid === idlePid, resumeMs: resumed.ms };
    await idleManager.closeAll();
    managers.delete(idleManager);
    const pressureManager = manager();
    const pressureRoot = path.join(fixtures, language, 'pressure');
    const position = (i) => ({ action: 'hover', path: `f${String(i).padStart(2, '0')}.${ext}`, line: 1, utf16Column: ts ? 'export function '.length + 1 : 'def '.length + 1 });
    for (let i = 0; i < 48; i++) await run(pressureManager, pressureRoot, 'pressure', position(i));
    await delay(1000);
    const cacheMemory = await snapshot('48-files-loaded', pressureManager);
    const fixed = [];
    for (let i = 0; i < 10; i++) await run(pressureManager, pressureRoot, 'pressure', position(47));
    for (let i = 0; i < 90; i++) fixed.push((await timeQuery(pressureManager, pressureRoot, 'pressure', position(47))).ms);
    const countersBefore = { ...pressureManager.counters };
    const ring = [];
    for (let cycle = 0; cycle < 2; cycle++) for (let i = 0; i < 48; i++) ring.push((await timeQuery(pressureManager, pressureRoot, 'pressure', position(i))).ms);
    output.cache = { fileCount: 48, fixedTarget: stats(fixed), cyclic48: stats(ring), countersForCyclic96: Object.fromEntries(Object.keys(countersBefore).map((key) => [key, pressureManager.counters[key] - countersBefore[key]])), memory: cacheMemory };
    await pressureManager.closeAll();
    managers.delete(pressureManager);
    console.log(JSON.stringify({ progress: 'cache', variant, language, round }));
    const refManager = manager();
    const refRoot = path.join(fixtures, language, 'references');
    for (let i = 0; i < 40; i++) {
      const name = `c${String(i).padStart(2, '0')}.${ext}`;
      const text = await readFile(path.join(refRoot, name), 'utf8');
      await run(refManager, refRoot, 'references', { action: 'hover', path: name, line: 2, utf16Column: text.split('\n')[1].indexOf('shared') + 1 });
    }
    const declText = await readFile(path.join(refRoot, `lib.${ext}`), 'utf8');
    const query = { action: 'references', path: `lib.${ext}`, line: 1, utf16Column: declText.split('\n')[0].indexOf('shared') + 1, includeDeclaration: true };
    const wrapped = await run(refManager, refRoot, 'references', query);
    const refClient = clientOf(refManager);
    const document = [...refClient.documents.values()].find((doc) => doc.uri.endsWith(`/lib.${ext}`));
    assert.ok(document);
    const raw = await refClient.request('textDocument/references', { textDocument: { uri: document.uri }, position: { line: 0, character: query.utf16Column - 1 }, context: { includeDeclaration: true } });
    const uriSet = new Set((raw ?? []).map((location) => location.uri));
    output.references = { expectedCallerFiles: 40, rawLocationCount: raw?.length ?? 0, rawCallerFiles: [...uriSet].filter((uri) => !uri.endsWith(`/lib.${ext}`)).length, wrappedLocationCount: wrapped.items.length, wrappedTruncated: wrapped.truncated ?? false, openDocuments: refClient.documents.size, raw };
    await refManager.closeAll();
    managers.delete(refManager);
    const cleaned = await snapshot('after-close-all', null);
    assert.equal(cleaned.serverProcessCount, 0, '本worker启动的语言服务器必须全部退出');
    output.finishedAt = new Date().toISOString();
    await writeFile(path.join(resultsRoot, `${variant}-${language}-${round}.json`), JSON.stringify(output, null, 2));
  } finally {
    for (const item of managers) await item.closeAll();
  }
}
async function main() {
  await mkdir(resultsRoot, { recursive: true });
  await createFixtures();
  const runs = [];
  const rounds = Number(process.env.AUDIT_ROUNDS || 3);
  for (let round = 0; round < rounds; round++) {
    for (const language of ['typescript', 'pyright']) {
      const order = round % 2 ? ['after', 'before'] : ['before', 'after'];
      for (const variant of order) {
        const child = spawn(process.execPath, ['--expose-gc', me, '--worker', variant, language, String(round)], { stdio: 'inherit', windowsHide: true });
        const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code) => resolve(code)); });
        assert.equal(exit, 0, `${variant}/${language}/${round} worker失败`);
        runs.push(JSON.parse(await readFile(path.join(resultsRoot, `${variant}-${language}-${round}.json`), 'utf8')));
      }
    }
  }
  const summary = [];
  for (const language of ['typescript', 'pyright']) for (const variant of ['before', 'after']) {
    const selected = runs.filter((run) => run.language === language && run.variant === variant);
    summary.push({ language, variant, cold: stats(selected.flatMap((run) => run.lifecycle.cold.samples)), warm: stats(selected.flatMap((run) => run.lifecycle.warm.samples)), reopen: stats(selected.flatMap((run) => run.lifecycle.reopenAfterSessionClose.samples)), release: stats(selected.flatMap((run) => run.lifecycle.releaseSession.samples)), activeIdleResume: stats(selected.map((run) => run.activeIdle.resumeMs)), fixed48: stats(selected.flatMap((run) => run.cache.fixedTarget.samples)), cyclic48: stats(selected.flatMap((run) => run.cache.cyclic48.samples)), serverRssMiBAt48: stats(selected.map((run) => run.cache.memory.serverRssMiB)), serverPrivateMiBAt48: stats(selected.map((run) => run.cache.memory.serverPrivateMiB)), driverHeapMiBAt48: stats(selected.map((run) => run.cache.memory.pluginProcessMemory.heapUsed / 1048576)), noSessionRssMiB: stats(selected.map((run) => run.resources.find((sample) => sample.label === 'no-session-idle-end').serverRssMiB)), noSessionCpuOneCorePercent: stats(selected.map((run) => run.idleCpuOneCorePercent)), openDocuments: selected.map((run) => run.cache.memory.openDocuments), retainedTextUtf8Bytes: selected.map((run) => run.cache.memory.retainedTextUtf8Bytes), cyclicDidOpen: selected.map((run) => run.cache.countersForCyclic96.didOpen), cyclicDidClose: selected.map((run) => run.cache.countersForCyclic96.didClose), referenceCounts: selected.map((run) => ({ ...run.references, raw: undefined })), allServersCleaned: selected.every((run) => run.resources.at(-1).serverProcessCount === 0) });
  }
  await writeFile(path.join(auditRoot, 'benchmark.json'), JSON.stringify({ environment, methodology: { rounds, coldPerVariantLanguage: rounds * 3, warmPerVariantLanguage: rounds * 150, cyclicPerVariantLanguage: rounds * 96, pressureDocumentTargetBytes: 65536, pressureFileCount: 48, resourceSampling: '异步PowerShell阶段边界快照；server进程树RSS/PrivatePageCount之和，采样不在请求计时区间；各版独立Node进程，串行AB/BA顺序；OS页缓存未清除', idleTransition: '仅活动会话空闲场景把阈值缩短至150ms；会话关闭后保温使用默认10分钟且只测短时重新查询；未等待默认5/10分钟' }, summary, runs }, null, 2));
  console.log(JSON.stringify({ finished: true, summary: summary.map((row) => ({ language: row.language, variant: row.variant, reopenP50: row.reopen.p50, fixed48P50: row.fixed48.p50, cyclic48P50: row.cyclic48.p50, rssMiB: row.serverRssMiBAt48.p50, referenceCounts: row.referenceCounts, allServersCleaned: row.allServersCleaned })) }, null, 2));
}
if (process.argv[2] === '--worker') await worker(process.argv[3], process.argv[4], Number(process.argv[5]));
else await main();
