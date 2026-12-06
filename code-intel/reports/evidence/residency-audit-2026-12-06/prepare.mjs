import assert from 'node:assert/strict';
import { cp, mkdir, readFile, readdir, writeFile, access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir, cpus, totalmem } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 只在本脚本所在的 scratch 目录创建快照，不改工作区源文件。
const auditRoot = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(process.argv[2]);
for (const variant of ['before', 'after']) {
  const destination = path.join(auditRoot, variant);
  await mkdir(destination);
  await cp(pluginRoot, destination, { recursive: true, filter: (source) => !path.relative(pluginRoot, source).split(path.sep).includes('reports') });
}
function replaceOnce(text, expected, replacement) {
  assert.equal(text.split(expected).length, 2, `预期唯一源码片段：${expected.slice(0, 100)}`);
  return text.replace(expected, replacement);
}
const beforeManagerPath = path.join(auditRoot, 'before/extension/lsp-manager.mjs');
let manager = (await readFile(beforeManagerPath, 'utf8')).replaceAll('\r\n', '\n');
manager = replaceOnce(manager, '    this.#scheduleIdleShutdown(root);\n    await this.#enforceIdleWorkspaceLimit();', '    await this.closeWorkspace(root);');
const sectionStart = manager.indexOf('\n  #workspaceBusy(');
const sectionEnd = manager.indexOf('\n  async closeWorkspace(');
assert.ok(sectionStart > 0 && sectionEnd > sectionStart);
const originalIdle = `

  #scheduleIdleShutdown(root) {
    clearTimeout(this.idleTimers.get(root));
    const timer = setTimeout(async () => {
      this.idleTimers.delete(root);
      const workspace = this.workspaces.get(root);
      const busy = [...(workspace?.clients.values() ?? [])].some(({ client }) => client.pending.size || client.startPromise)
        || [...(this.retainedRoots.get(root) ?? [])].some((id) => this.sessionAbortControllers.get(id)?.size);
      if (busy || workspace && Date.now() - workspace.lastUsedAt < this.limits.idleShutdownMs) {
        this.#scheduleIdleShutdown(root);
        return;
      }
      await this.closeWorkspace(root);
    }, this.limits.idleShutdownMs);
    timer.unref?.();
    this.idleTimers.set(root, timer);
  }
`;
manager = manager.slice(0, sectionStart) + originalIdle + manager.slice(sectionEnd);
assert.equal(manager.trimEnd().split('\n').length, 207, '修改前 manager 应有 207 行');
await writeFile(beforeManagerPath, manager);
const beforeConfigPath = path.join(auditRoot, 'before/extension/config.mjs');
let config = (await readFile(beforeConfigPath, 'utf8')).replaceAll('\r\n', '\n');
config = replaceOnce(config, '  maxOpenDocumentsPerWorkspace: 32,', '  maxOpenDocumentsPerWorkspace: 64,');
config = replaceOnce(config, '  idleShutdownMs: 600000,\n  maxIdleWorkspaces: 1,', '  idleShutdownMs: 300000,');
await writeFile(beforeConfigPath, config);
const hashes = {};
for (const variant of ['before', 'after']) {
  hashes[variant] = {};
  for (const name of (await readdir(path.join(auditRoot, variant, 'extension'))).filter((name) => name.endsWith('.mjs')).sort()) {
    const content = await readFile(path.join(auditRoot, variant, 'extension', name));
    hashes[variant][name] = createHash('sha256').update(content).digest('hex');
  }
}
const changed = Object.keys(hashes.before).filter((name) => hashes.before[name] !== hashes.after[name]);
assert.deepEqual(changed, ['config.mjs', 'lsp-manager.mjs']);
const chainRoot = path.join(homedir(), '.pi-desktop/toolchains/code-intel/node/node_modules');
const toolchains = {
  typescript: { entry: path.join(chainRoot, 'typescript-language-server/lib/cli.mjs'), package: 'typescript-language-server' },
  pyright: { entry: path.join(chainRoot, 'pyright/langserver.index.js'), package: 'pyright' },
};
for (const toolchain of Object.values(toolchains)) {
  await access(toolchain.entry);
  toolchain.version = JSON.parse(await readFile(path.join(chainRoot, toolchain.package, 'package.json'), 'utf8')).version;
}
const environment = { recordedAt: new Date().toISOString(), pluginRoot, auditRoot, node: process.version, executable: process.execPath, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, logicalCpus: cpus().length, ramBytes: totalmem(), toolchains, typescriptVersion: JSON.parse(await readFile(path.join(chainRoot, 'typescript/package.json'), 'utf8')).version, baselineMethod: '从本次修改后的快照中定向还原上轮修改前源码；非 git commit 基线；其他扩展模块哈希相同', hashes };
await writeFile(path.join(auditRoot, 'environment.json'), JSON.stringify(environment, null, 2));
console.log(JSON.stringify({ auditRoot, changed, toolchains }, null, 2));
