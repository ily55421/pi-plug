import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createPicker } from "../workflow/picker.cjs";
import { createController, TRANSFORMS } from "../workflow/controller.cjs";
const P = "taskCenter.workflow.picker.";
const snippets = [{ id: "a", title: "甲", text: "正文甲" }, { id: "b", title: "乙", text: "正文乙" }];
function fakeUi({ openFails = false } = {}) {
  const calls = [];
  return { calls, ui: { openPanel: async (options) => { calls.push(["open", options]); if (openFails) throw new Error("denied"); }, closePanel: async () => { calls.push(["close"]); } } };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function waitPending(target) {
  for (let i = 0; i < 200; i++) { const value = await target.invoke(P + "pending"); if (value.pending) return value; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error("等待选择请求超时");
}

test("manifest 声明的转换 id 与控制器映射一一对应，面板入口指向选择器", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.contributes.composerTransforms.map((item) => item.id).sort(), Object.keys(TRANSFORMS).sort());
  for (const item of manifest.contributes.composerTransforms) assert.match(item.id, /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
  assert.equal(manifest.ui.panel, "renderer/picker.html");
  assert.ok(manifest.permissions.includes("composer.transform") && manifest.permissions.includes("ui.panel"));
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.version, manifest.version, "package.json 与 manifest 版本一致");
});

test("选择：打开面板、读取待选、按令牌选择后关闭面板", async () => {
  const { ui, calls } = fakeUi();
  const picker = createPicker({ ui: () => ui });
  assert.deepEqual(await picker.invoke(P + "pending"), { ok: true, pending: false });
  const result = picker.pick(snippets);
  await tick();
  assert.deepEqual(calls[0], ["open", undefined]);
  const pending = await picker.invoke(P + "pending", {});
  assert.equal(pending.pending, true);
  assert.deepEqual(pending.snippets, snippets);
  pending.snippets[0].text = "篡改";
  assert.equal((await picker.invoke(P + "pending")).snippets[0].text, "正文甲", "返回副本，面板无法改写插件快照");
  await assert.rejects(picker.invoke(P + "choose", { token: "wrong", id: "a" }), { code: "WORKFLOW_PICKER_STALE" });
  await assert.rejects(picker.invoke(P + "choose", { token: pending.token, id: "zzz" }), { code: "WORKFLOW_INVALID_SNIPPET" });
  await assert.rejects(picker.invoke(P + "choose", { token: pending.token, id: "a", text: "注入" }), { code: "WORKFLOW_INVALID_ARGUMENT" });
  assert.deepEqual(await picker.invoke(P + "choose", { token: pending.token, id: "b" }), { ok: true });
  assert.equal(await result, "b");
  await tick();
  assert.deepEqual(calls.at(-1), ["close"]);
  await assert.rejects(picker.invoke(P + "choose", { token: pending.token, id: "a" }), { code: "WORKFLOW_PICKER_STALE" }, "令牌只能使用一次");
  assert.deepEqual(await picker.invoke(P + "cancel", { token: pending.token }), { ok: true, cancelled: false }, "关闭兜底取消幂等");
});

test("取消、新请求取代旧请求、超时、打开失败与卸载都返回原草稿语义", async () => {
  const { ui } = fakeUi();
  const picker = createPicker({ ui: () => ui, timeoutMs: 60 });
  const first = picker.pick(snippets);
  const { token } = await picker.invoke(P + "pending");
  const second = picker.pick(snippets);
  assert.equal(await first, null, "旧请求按取消结束");
  const next = await picker.invoke(P + "pending");
  assert.notEqual(next.token, token);
  assert.deepEqual(await picker.invoke(P + "cancel", { token }), { ok: true, cancelled: false }, "旧令牌不能取消新请求");
  assert.equal(picker.pending, true);
  assert.deepEqual(await picker.invoke(P + "cancel", { token: next.token }), { ok: true, cancelled: true });
  assert.equal(await second, null);
  await assert.rejects(picker.pick(snippets), { code: "WORKFLOW_PICKER_TIMEOUT" });
  assert.equal(picker.pending, false);
  const failing = createPicker({ ui: () => fakeUi({ openFails: true }).ui });
  await assert.rejects(failing.pick(snippets), { code: "WORKFLOW_PICKER_UNAVAILABLE" });
  assert.equal(failing.pending, false);
  await assert.rejects(createPicker({ ui: () => ({}) }).pick(snippets), { code: "WORKFLOW_PICKER_UNAVAILABLE" });
  const unloading = createPicker({ ui: () => ui });
  const held = unloading.pick(snippets);
  unloading.dispose();
  assert.equal(await held, null);
  await assert.rejects(picker.invoke(P + "pending", { extra: 1 }), { code: "WORKFLOW_INVALID_ARGUMENT" });
  await assert.rejects(picker.invoke(P + "cancel", {}), { code: "WORKFLOW_INVALID_ARGUMENT" });
  await assert.rejects(picker.invoke(P + "other", {}), { code: "UNKNOWN_CHANNEL" });
});

test("控制器端到端：快捷消息经面板选择插入；旧式前缀 id 被拒绝", async () => {
  assert.ok(process.env.PI_SCRATCH_DIR);
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "task-picker-"));
  const { ui, calls } = fakeUi();
  const controller = createController({ dataPath: async () => directory, ui: () => ui });
  try {
    await assert.rejects(controller.onComposerTransform({ id: "taskCenter.workflow.analyze", text: "x" }), { code: "WORKFLOW_INVALID_ACTION" });
    await assert.rejects(controller.onComposerTransform({ id: "toString", text: "x" }), { code: "WORKFLOW_INVALID_ACTION" });
    const pending = controller.onComposerTransform({ id: "workflowSnippet", text: "需求" });
    const request = await waitPending(controller);
    assert.equal(request.snippets.length, 3);
    await controller.invoke(P + "choose", { token: request.token, id: "concise" });
    const changed = await pending;
    assert.ok(changed.startsWith("需求\n\n<!-- task-center:snippet:v1:concise:"));
    assert.ok(calls.some(([name]) => name === "open"));
    const held = controller.onComposerTransform({ id: "workflowSnippet", text: changed });
    await waitPending(controller);
    await controller.settled();
    assert.equal(await held, changed, "卸载时挂起选择结束且草稿不变");
    await assert.rejects(controller.onComposerTransform({ id: "workflowSnippet", text: "x".repeat(100001) }), { code: "WORKFLOW_INVALID_ARGUMENT" });
  } finally { controller.dispose(); await rm(directory, { recursive: true, force: true }); }
});
