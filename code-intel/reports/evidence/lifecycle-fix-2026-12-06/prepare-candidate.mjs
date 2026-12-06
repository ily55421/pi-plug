import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 仅生成隔离候选，不修改工作区内已触发停写保护的 manager。
const repairRoot = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(process.argv[2]);
const candidateRoot = path.join(repairRoot, "candidate");
await mkdir(candidateRoot);
await cp(pluginRoot, candidateRoot, {
  recursive: true,
  filter: (source) => !path.relative(pluginRoot, source).split(path.sep).some((part) => ["reports", "dist"].includes(part)),
});
function replaceOnce(text, oldText, newText) {
  assert.equal(text.split(oldText).length, 2, `候选源码锚点必须唯一：${oldText.slice(0, 90)}`);
  return text.replace(oldText, newText);
}
const managerFile = path.join(candidateRoot, "extension/lsp-manager.mjs");
const original = await readFile(managerFile, "utf8");
let source = original.replaceAll("\r\n", "\n");
assert.equal(source.trimEnd().split("\n").length, 230);
source = replaceOnce(source,
  "      if (!controllers.size && this.sessionAbortControllers.get(sessionId) === controllers) this.sessionAbortControllers.delete(sessionId);",
  "      if (!controllers.size && this.sessionAbortControllers.get(sessionId) === controllers) this.sessionAbortControllers.delete(sessionId);\n      await this.#enforceIdleWorkspaceLimit();");
source = replaceOnce(source,
  "    await client.start(signal);\n    return client;",
  `    const waiting = client.start(signal);
    const sharedStart = client.startPromise;
    // 调用方取消只结束 waiting；共享初始化真正完成后仍需补做空闲淘汰。
    if (sharedStart && entry.observedStart !== sharedStart) {
      entry.observedStart = sharedStart;
      const settled = () => this.#enforceIdleWorkspaceLimit();
      void sharedStart.then(settled, settled).catch(() => {});
    }
    await waiting;
    return client;`);
const sectionStart = source.indexOf("  async #enforceIdleWorkspaceLimit() {");
const sectionEnd = source.indexOf("  async closeWorkspace(root) {", sectionStart);
assert.ok(sectionStart > 0 && sectionEnd > sectionStart);
source = source.slice(0, sectionStart) + `  async #enforceIdleWorkspaceLimit() {
    if (!this.idleTimers.size) return;
    const maximum = Number.isSafeInteger(this.limits.maxIdleWorkspaces)
      ? Math.max(0, this.limits.maxIdleWorkspaces) : 1;
    // 串行处理忙转闲通知，避免两个完成回调同时按不同快照淘汰。
    const previous = this.idleEnforcementPromise ?? Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      const idle = [...this.workspaces.values()]
        .filter((workspace) => !this.retainedRoots.get(workspace.root)?.size && !this.#workspaceBusy(workspace.root, workspace))
        .map((workspace) => ({ workspace, lastUsedAt: workspace.lastUsedAt }))
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
      for (const { workspace, lastUsedAt } of idle.slice(maximum)) {
        if (this.workspaces.get(workspace.root) !== workspace || workspace.lastUsedAt !== lastUsedAt
          || this.retainedRoots.get(workspace.root)?.size || this.#workspaceBusy(workspace.root, workspace)) continue;
        await this.closeWorkspace(workspace.root);
      }
    });
    this.idleEnforcementPromise = current;
    try { await current; }
    finally {
      if (this.idleEnforcementPromise === current) this.idleEnforcementPromise = null;
    }
  }

` + source.slice(sectionEnd);
source = replaceOnce(source,
  "    await Promise.allSettled([...this.workspaces.keys()].map((root) => this.closeWorkspace(root)));",
  `    // 已移出 Map 但尚在关闭的淘汰任务也属于本管理器的最终清理范围。
    await Promise.allSettled([
      ...(this.idleEnforcementPromise ? [this.idleEnforcementPromise] : []),
      ...[...this.workspaces.keys()].map((root) => this.closeWorkspace(root)),
    ]);`);
await writeFile(managerFile, source);
const fingerprint = (text) => createHash("sha256").update(text).digest("hex");
const details = {
  candidateRoot,
  workspaceManager: path.join(pluginRoot, "extension/lsp-manager.mjs"),
  workspaceManagerSha256: fingerprint(original),
  candidateManagerSha256: fingerprint(source),
  appliedToWorkspace: false,
  reason: "工作区 manager 三次旧 tag 编辑被拒绝后按开发者规则停写；候选仅供隔离验证与后续应用。",
};
await writeFile(path.join(repairRoot, "candidate-info.json"), JSON.stringify(details, null, 2));
console.log(JSON.stringify(details, null, 2));
