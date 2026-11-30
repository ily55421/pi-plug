import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 需要支持 composer.transform 的插件宿主进程（PI-Desktop 0.23.0 安装版 out/main/plugin-host-process.js 可提取使用）。
const hostEntry = process.env.PI_PLUGIN_HOST_ENTRY;
const supported = hostEntry ? (await readFile(hostEntry, "utf8")).includes("composer.transform") : false;
test("实际宿主进程：Composer 转换、快捷消息面板往返、工作流配置与卸载", { skip: !hostEntry ? "未设置 PI_PLUGIN_HOST_ENTRY" : !supported && "该宿主进程不支持 composer.transform", timeout: 20000 }, async () => {
  assert.ok(process.env.PI_SCRATCH_DIR, "集成测试需要 PI_SCRATCH_DIR");
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "task-center-host-workflow-"));
  const pluginPath = fileURLToPath(new URL("..", import.meta.url));
  const manifest = JSON.parse(await readFile(join(pluginPath, "manifest.json"), "utf8"));
  const pending = new Map(), apiCalls = [], waiters = [];
  let sequence = 0, stderr = "";
  const child = fork(resolve(hostEntry), [], { stdio: ["ignore", "pipe", "pipe", "ipc"], env: { ...process.env, TMP: directory, TEMP: directory } });
  child.stderr.on("data", (data) => { stderr += data; });
  const answer = (message, value, error) => {
    if (!child.connected) return;
    child.send(error ? { t: "res", id: message.id, ok: false, error: { code: "HOST_TEST_ERROR", message: error.message } } : { t: "res", id: message.id, ok: true, value: value ?? null });
  };
  child.on("message", (message) => {
    if (message.t === "res") {
      const callback = pending.get(message.id);
      pending.delete(message.id);
      if (callback) message.ok ? callback.resolve(message.value) : callback.reject(Object.assign(new Error(message.error?.message), { code: message.error?.code }));
      return;
    }
    if (message.t !== "call") return;
    apiCalls.push({ api: message.api, args: message.args });
    for (const waiter of [...waiters]) if (waiter.api === message.api) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(message.args); }
    switch (message.api) {
      case "plugin.getDataPath": return answer(message, directory);
      case "plugin.getSettings": return answer(message, {});
      case "session.getActive": return answer(message, { id: "A" });
      case "agent.registerTool": case "agent.unregisterTool": case "commands.register": case "commands.unregister":
      case "ui.showToast": case "ui.openPanel": case "ui.closePanel": return answer(message);
      case "ui.revealView": return answer(message, { revealed: true });
      default: return answer(message, null, new Error(`未模拟宿主 API：${message.api}`));
    }
  });
  child.on("exit", () => { for (const callback of pending.values()) callback.reject(new Error(`宿主提前退出：${stderr}`)); pending.clear(); });
  const request = (message) => new Promise((resolve, reject) => { const id = `w-${++sequence}`; pending.set(id, { resolve, reject }); child.send({ ...message, id }); });
  const nextApi = (api) => new Promise((resolve) => waiters.push({ api, resolve }));
  const transform = (id, text) => request({ t: "call", method: "composer.transform", payload: { id, text } });
  const panel = (channel, payload) => request({ t: "call", method: "panel.invoke", payload: { channel, payload } });
  const P = "taskCenter.workflow.picker.";
  try {
    await request({ t: "init", pluginId: manifest.id, pluginPath, main: manifest.main, manifest });
    // 宿主按 manifest 原始 id 调用，并逐字保留需求文本。
    const draft = "  请修改 @src/a.ts\n\n";
    const analyzed = await transform("workflowAnalyze", draft);
    assert.ok(analyzed.startsWith(draft) && analyzed.includes("本次工作流：分析定位"));
    const fixed = await transform("workflowFix", analyzed);
    assert.equal((fixed.match(/<!-- task-center:workflow:/g) || []).length, 1, "切换预设替换旧块");
    assert.equal(await transform("workflowClear", fixed), draft);
    await assert.rejects(transform("taskCenter.workflow.analyze", draft), { code: "WORKFLOW_INVALID_ACTION" });

    // 快捷消息：转换挂起 → 打开面板 → 面板读取令牌并选择 → 转换返回。
    const opened = nextApi("ui.openPanel");
    const inserting = transform("workflowSnippet", "需求");
    await opened;
    const picked = await panel(P + "pending");
    assert.equal(picked.pending, true);
    assert.deepEqual(picked.snippets.map((item) => item.id), ["continue", "evidence", "concise"]);
    const stale = await panel(P + "choose", { token: "forged", id: "continue" });
    assert.equal(stale.ok, false); assert.equal(stale.code, "WORKFLOW_PICKER_STALE");
    const closed = nextApi("ui.closePanel");
    assert.deepEqual(await panel(P + "choose", { token: picked.token, id: "evidence" }), { ok: true });
    const inserted = await inserting;
    await closed;
    assert.ok(inserted.startsWith("需求\n\n<!-- task-center:snippet:v1:evidence:") && inserted.includes("先给出定位依据"));
    assert.equal(await transform("workflowClearSnippets", inserted), "需求");

    // 取消：面板关闭兜底 → 草稿原样返回。
    const reopened = nextApi("ui.openPanel");
    const cancelling = transform("workflowSnippet", inserted);
    await reopened;
    const second = await panel(P + "pending");
    assert.deepEqual(await panel(P + "cancel", { token: second.token }), { ok: true, cancelled: true });
    assert.equal(await cancelling, inserted);

    // 配置读写走 onPanelInvoke，关闭后预设被拒绝但仍可清除。
    const config = await panel("taskCenter.workflow.read");
    assert.equal(config.ok, true); assert.equal(config.presets.length, 4);
    const saved = await panel("taskCenter.workflow.save", { expectedRevision: config.revision, enabled: false, snippets: config.snippets });
    assert.equal(saved.revision, config.revision + 1);
    await assert.rejects(transform("workflowReview", draft), { code: "WORKFLOW_DISABLED" });
    assert.equal(await transform("workflowClear", analyzed), draft);
    const conflict = await panel("taskCenter.workflow.save", { expectedRevision: config.revision, enabled: true, snippets: [] });
    assert.equal(conflict.code, "WORKFLOW_REVISION_CONFLICT");
    const onDisk = JSON.parse(await readFile(join(directory, "workflow.json"), "utf8"));
    assert.equal(onDisk.enabled, false); assert.equal(onDisk.revision, saved.revision);
    await panel("taskCenter.workflow.save", { expectedRevision: saved.revision, enabled: true, snippets: config.snippets });

    const revealed = nextApi("ui.revealView");
    await request({ t: "call", method: "command.run", payload: { id: "taskCenter.workflow.open" } });
    assert.deepEqual((await revealed)[0], { viewId: "workflows" });

    // 卸载时挂起的选择结束，草稿不变。
    const lastOpen = nextApi("ui.openPanel");
    const held = transform("workflowSnippet", "保留");
    await lastOpen;
    await request({ t: "call", method: "lifecycle.unload", payload: {} });
    assert.equal(await held, "保留");
    assert.ok(!apiCalls.some((call) => /^(clipboard|net|agent\.complete|session\.(append|replace))/.test(call.api)), "不访问剪贴板、网络、模型或会话写入");
    assert.equal(stderr, "");
  } finally {
    if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    await rm(directory, { recursive: true, force: true });
  }
});
