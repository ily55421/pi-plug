import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
const auditRoot = path.dirname(fileURLToPath(import.meta.url));
const output = [];
async function until(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) { assert.ok(Date.now() < deadline, '等待启动状态超时'); await delay(2); }
}
const context = (cwd, id) => ({ cwd, sessionManager: { getSessionId: () => id } });
for (const variant of ['before', 'after']) {
  const base = path.join(auditRoot, variant);
  const { LspManager } = await import(pathToFileURL(path.join(base, 'extension/lsp-manager.mjs')));
  const { executeCodeIntel } = await import(pathToFileURL(path.join(base, 'extension/tool.mjs')));
  const settings = { diagnosticsAfterEdit: true, diagnosticsWaitMs: 1500, serversJson: JSON.stringify({ servers: [
    ...['typescript', 'pyright', 'gopls', 'jdtls'].map((id) => ({ id, enabled: false })),
    { id: 'fake', command: process.execPath, args: [path.join(base, 'tests/fake-lsp.mjs')], languageId: 'typescript', extensions: ['.ts'], environment: { FAKE_LSP_MODE: 'slow-init' } },
  ] }) };
  const roots = [];
  for (let i = 0; i < 2; i++) {
    const root = path.join(auditRoot, 'probe-fixtures', variant, String(i));
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'a.ts'), 'const value = 1;\n');
    roots.push(root);
  }
  const manager = new LspManager({ settingsProvider: () => settings });
  try {
    const queries = roots.map((cwd, i) => executeCodeIntel({ manager, cwd, sessionId: `s${i}`, params: { action: 'hover', path: 'a.ts', line: 1, utf16Column: 7 } }));
    await until(() => manager.workspaces.size === 2 && [...manager.workspaces.values()].every((workspace) => workspace.clients.get('fake')?.client.startPromise));
    const clients = [...manager.workspaces.values()].map((workspace) => workspace.clients.get('fake').client);
    await Promise.all(roots.map((root, i) => manager.releaseSession(context(root, `s${i}`))));
    const aborted = await Promise.all(queries);
    await Promise.all(clients.map((client) => client.startPromise?.catch(() => {})));
    await delay(50);
    const record = { scenario: '关闭会话时两台服务器仍在共享初始化，启动完成后观察空闲数量', variant, idleShutdownMs: manager.limits.idleShutdownMs, maximum: manager.limits.maxIdleWorkspaces ?? null, retainedSessions: manager.retainedSessions.size, retainedRoots: manager.retainedRoots.size, workspacesAfterStartup: manager.workspaces.size, states: [...manager.workspaces.values()].map((workspace) => workspace.clients.get('fake').client.state), queryCodes: aborted.map((result) => result.details.code), pendingRequests: clients.map((client) => client.pending.size), timers: manager.idleTimers.size };
    if (variant === 'before') assert.equal(record.workspacesAfterStartup, 0);
    else { assert.equal(record.workspacesAfterStartup, 2); assert.equal(record.maximum, 1); assert.equal(record.retainedSessions, 0); assert.ok(record.states.every((state) => state === 'ready')); }
    await manager.closeAll();
    record.cleanedWorkspaces = manager.workspaces.size;
    record.liveClientPidsAfterCloseAll = clients.map((client) => client.child?.pid).filter(Boolean);
    assert.deepEqual(record.liveClientPidsAfterCloseAll, []);
    output.push(record);
  } finally { await manager.closeAll(); }
}
await writeFile(path.join(auditRoot, 'lifecycle-probe.json'), JSON.stringify(output, null, 2));
console.log(JSON.stringify(output, null, 2));
