import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createController } from "../workflow/controller.cjs";
const PREFIX = "taskCenter.workflow.";
async function fixture(chooseSnippet) {
  assert.ok(process.env.PI_SCRATCH_DIR);
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "task-controller-"));
  const controller = createController({ dataPath: async () => directory, ui: () => ({}), chooseSnippet });
  return { directory, controller, cleanup: () => rm(directory, { recursive: true, force: true }) };
}
const IDS = { analyze: "workflowAnalyze", implement: "workflowImplement", fix: "workflowFix", review: "workflowReview", snippet: "workflowSnippet", clear: "workflowClear", clearSnippets: "workflowClearSnippets" };
const run = (f, action, text = "需求") => f.controller.onComposerTransform({ id: IDS[action] ?? action, text });
const read = (f) => f.controller.invoke(PREFIX + "read");
const save = (f, config, changes) => f.controller.invoke(PREFIX + "save", { expectedRevision: config.revision, enabled: config.enabled, snippets: config.snippets, ...changes });

test("配置接口独立于会话，预览与实际插入一致；未知参数拒绝", async () => {
  const f = await fixture();
  try {
    const config = await read(f);
    assert.equal(config.presets.length, 4);
    for (const preset of config.presets) assert.ok((await run(f, preset.id)).includes(preset.preview));
    await assert.rejects(f.controller.invoke(PREFIX + "read", { sessionId: "other" }), { code: "WORKFLOW_INVALID_ARGUMENT" });
    await assert.rejects(run(f, "unknown"), { code: "WORKFLOW_INVALID_ACTION" });
  } finally { await f.cleanup(); }
});

test("快捷消息取消不改草稿，选择以稳定id插入，不发送模型请求", async () => {
  let selection = null, calls = 0;
  const f = await fixture(async (_ui, snippets) => { calls++; assert.equal(snippets.length, 3); return selection; });
  try {
    assert.equal(await run(f, "snippet"), "需求");
    selection = "continue";
    const changed = await run(f, "snippet");
    assert.ok(changed.includes("继续完成当前任务"));
    assert.equal(await run(f, "snippet", changed), changed);
    selection = "missing";
    await assert.rejects(run(f, "snippet"), { code: "WORKFLOW_INVALID_SNIPPET" });
    assert.equal(calls, 4);
  } finally { await f.cleanup(); }
});

test("选择期间配置更新，拒绝过期选择而不重放", async () => {
  let select;
  const entered = new Promise((resolve) => { select = resolve; });
  let release;
  const f = await fixture(async () => { select(); return new Promise((resolve) => { release = resolve; }); });
  try {
    const pending = run(f, "snippet");
    await entered;
    const config = await read(f);
    await save(f, config, { enabled: false });
    release("continue");
    await assert.rejects(pending, { code: "WORKFLOW_REVISION_CONFLICT" });
  } finally { release?.(null); await f.cleanup(); }
});

test("关闭只阻止新增；损坏配置仍可清除草稿且不覆盖配置", async () => {
  const f = await fixture();
  try {
    const changed = await run(f, "fix");
    const config = await read(f);
    await save(f, config, { enabled: false });
    await assert.rejects(run(f, "implement"), { code: "WORKFLOW_DISABLED" });
    assert.equal(await run(f, "clear", changed), "需求");
    await writeFile(join(f.directory, "workflow.json"), "{broken");
    await assert.rejects(read(f), { code: "WORKFLOW_CONFIG_INVALID" });
    assert.equal(await run(f, "clear", changed), "需求");
    assert.equal(await readFile(join(f.directory, "workflow.json"), "utf8"), "{broken");
  } finally { await f.cleanup(); }
});

test("空快捷消息列表提示管理，不调用选择器", async () => {
  const f = await fixture(() => { throw new Error("不应调用"); });
  try {
    await save(f, await read(f), { snippets: [] });
    await assert.rejects(run(f, "snippet"), { code: "WORKFLOW_NO_SNIPPETS" });
  } finally { await f.cleanup(); }
});
