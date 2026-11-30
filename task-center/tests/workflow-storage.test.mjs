import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { createStore, MAX_BYTES, validate } from "../workflow/store.cjs";
async function fixture() {
  assert.ok(process.env.PI_SCRATCH_DIR, "测试需要 PI_SCRATCH_DIR");
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "task-workflow-"));
  return { directory, store: createStore(async () => directory), cleanup: () => rm(directory, { recursive: true, force: true }) };
}
const input = (config, changes = {}) => ({ expectedRevision: config.revision, enabled: config.enabled, snippets: config.snippets, ...changes });

test("默认配置不落盘，保存、重载、禁用及幂等保存独立于任务文件", async () => {
  const f = await fixture();
  try {
    const initial = await f.store.read();
    assert.equal(initial.revision, 0); assert.equal(initial.snippets.length, 3);
    assert.deepEqual(await readdir(f.directory), []);
    await writeFile(join(f.directory, "settings.json"), "用户原有任务索引");
    const saved = await f.store.save(input(initial, { enabled: false, snippets: initial.snippets.slice().reverse() }));
    assert.equal(saved.revision, 1); assert.equal(saved.enabled, false);
    assert.deepEqual(await createStore(async () => f.directory).read(), saved);
    assert.equal((await f.store.save(input(saved))).unchanged, true);
    assert.equal((await f.store.read()).revision, 1);
    assert.equal(await readFile(join(f.directory, "settings.json"), "utf8"), "用户原有任务索引");
    assert.deepEqual((await readdir(f.directory)).sort(), ["settings.json", "workflow.json"]);
  } finally { await f.cleanup(); }
});

test("并行保存只提交一个版本，过期窗口拒绝覆盖；错误后队列可继续", async () => {
  const f = await fixture();
  try {
    const initial = await f.store.read();
    const results = await Promise.allSettled([f.store.save(input(initial, { enabled: false })), f.store.save(input(initial, { snippets: [] }))]);
    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[1].reason.code, "WORKFLOW_REVISION_CONFLICT");
    const current = await f.store.read();
    const next = await f.store.save(input(current, { snippets: [] }));
    assert.equal(next.revision, 2); assert.equal(next.snippets.length, 0);
    await assert.rejects(f.store.save({ enabled: true, snippets: [] }), { code: "WORKFLOW_INVALID_REVISION" });
  } finally { await f.cleanup(); }
});

test("损坏、未来版本、过量、重复id及非普通文件不被默认配置覆盖", async () => {
  const f = await fixture();
  const file = join(f.directory, "workflow.json");
  try {
    const initial = await f.store.read();
    const cases = ["{broken", "null", JSON.stringify({ ...initial, schemaVersion: 2 }), JSON.stringify({ ...initial, snippets: [initial.snippets[0], initial.snippets[0]] }), JSON.stringify({ ...initial, snippets: Array(21).fill(initial.snippets[0]) })];
    for (const raw of cases) {
      await writeFile(file, raw);
      await assert.rejects(f.store.read(), { code: "WORKFLOW_CONFIG_INVALID" });
      await assert.rejects(f.store.save(input(initial, { enabled: false })), { code: "WORKFLOW_CONFIG_INVALID" });
      assert.equal(await readFile(file, "utf8"), raw);
    }
    await writeFile(file, "x".repeat(MAX_BYTES + 1));
    await assert.rejects(f.store.read(), { code: "WORKFLOW_CONFIG_LIMIT" });
    await rm(file); await mkdir(file);
    await assert.rejects(f.store.read(), { code: "WORKFLOW_CONFIG_INVALID" });
  } finally { await f.cleanup(); }
});

test("配置校验拒绝保留标记、未知字段与非法消息；空列表合法", () => {
  const initial = { schemaVersion: 1, revision: 0, enabled: true, snippets: [] };
  assert.deepEqual(validate(initial), initial);
  for (const value of [{ ...initial, extra: true }, { ...initial, revision: -1 }, { ...initial, enabled: "yes" }, { ...initial, snippets: [{ id: "ok", title: "标题", text: "<!-- task-center:fake -->" }] }, { ...initial, snippets: Array(1) }]) {
    assert.throws(() => validate(value), { code: "WORKFLOW_CONFIG_INVALID" });
  }
});

test("链接配置不能把写入导向其他文件", async (t) => {
  const f = await fixture();
  try {
    const target = join(f.directory, "target.json");
    await writeFile(target, "保留");
    try { await symlink(target, join(f.directory, "workflow.json"), "file"); }
    catch (error) { if (["EPERM", "EACCES"].includes(error.code)) { t.skip("当前 Windows 未授予创建符号链接权限"); return; } throw error; }
    await assert.rejects(f.store.read(), { code: "WORKFLOW_CONFIG_INVALID" });
    assert.equal(await readFile(target, "utf8"), "保留");
  } finally { await f.cleanup(); }
});
