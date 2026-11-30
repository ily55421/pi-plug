const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHash, webcrypto } = require("node:crypto");

const source = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");
const projectA = { path: "E:\\code\\projA", name: "projA" };
const projectB = { path: "E:\\code\\projB", name: "projB" };
const scopeA = "e:/code/proja";
const scopeB = "e:/code/projb";
const evidence = "这个项目使用 Redis 缓存";

// 每个测试独占插件实例和内存设置，避免碰到真实宿主或真实记忆。
async function harness(options = {}) {
  const state = { settings: {}, workspace: projectA, messages: [{ role: "user", content: evidence }], writes: 0, reads: 0, workspaceReads: 0 };
  const tools = new Map();
  const pi = {
    plugin: {
      getSettings: async () => {
        state.reads++;
        const snapshot = structuredClone(state.settings);
        await new Promise(setImmediate);
        return snapshot;
      },
      setSettings: async (value) => { state.writes++; await new Promise(setImmediate); state.settings = structuredClone(value); },
    },
    workspace: { get: async () => { state.workspaceReads++; return structuredClone(state.workspace); } },
    session: { getLlmContext: async () => ({ sessionId: "session-a", messages: structuredClone(state.messages) }) },
    agent: {
      registerTool: async (def) => tools.set(def.name, def),
      unregisterTool: async (name) => tools.delete(name),
    },
  };
  const sandbox = { pi, module: { exports: {} }, TextEncoder, crypto: options.fallback ? undefined : webcrypto,
    require: require("node:module").createRequire(path.join(__dirname, "..", "main.js")) };
  vm.runInNewContext(source, sandbox, { filename: "memory-governed/main.js" });
  await sandbox.module.exports.onLoad();
  return { state, pi, tools, mod: sandbox.module.exports, call: (name, args = {}, ctx = {}) => tools.get(name).execute(args, ctx) };
}

function record(id, overrides = {}) {
  return {
    id, text: evidence, semanticKey: `project:${id}`, category: "project", layer: "L2", status: "confirmed", revision: 1,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", history: [], scope: scopeA,
    ...overrides,
  };
}

function seed(h, scopes) {
  h.state.settings = { otherSetting: "保留", memoryState: { version: 2, scopes: Object.fromEntries(Object.entries(scopes).map(([key, records]) => [key, { records }])) } };
}

async function save(h, text = evidence, extra = {}) {
  return h.call("memory_save", { text, evidence, category: "project", ...extra });
}

test("并发保存不会丢失记录或其它设置", async () => {
  const h = await harness({ fallback: true });
  h.state.settings = { otherSetting: "保留" };
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => save(h, `${evidence} ${i}`)));
  assert.ok(results.every((r) => r.ok));
  assert.equal((await h.call("memory_status")).total, 12);
  assert.equal(h.state.settings.otherSetting, "保留");
});

test("相同 revision 的并发修订只能成功一次", async () => {
  const h = await harness({ fallback: true });
  const saved = await save(h);
  const results = await Promise.all(["修改一", "修改二"].map((text) => h.call("memory_revise", { id: saved.id, expectedRevision: 1, text, evidence })));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.find((r) => !r.ok)?.code, "REVISION_CONFLICT");
});

test("并发重复写入只落库一次", async () => {
  const h = await harness({ fallback: true });
  const results = await Promise.all([save(h), save(h)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.find((r) => !r.ok)?.code, "MEMORY_DUPLICATE");
});

test("证据校验中切换项目仍只写入调用开始时的作用域", async () => {
  const h = await harness();
  seed(h, { [scopeA]: [record("existing")], [scopeB]: [] });
  h.pi.session.getLlmContext = async () => {
    h.state.workspace = projectB;
    return { sessionId: "session-a", messages: h.state.messages };
  };
  assert.equal((await save(h, "另一条缓存记忆")).ok, true);
  assert.equal(h.state.settings.memoryState.scopes[scopeA].records.length, 2);
  assert.equal(h.state.settings.memoryState.scopes[scopeB].records.length, 0);
  assert.equal(h.state.settings.memoryState.scopes[scopeA].records[1].scope, scopeA);
});

test("工作区读取失败不能静默落入 global", async () => {
  const h = await harness();
  h.pi.workspace.get = async () => { throw new Error("IPC failed"); };
  assert.equal((await save(h)).code, "MEMORY_SCOPE_UNAVAILABLE");
  assert.equal(h.state.writes, 0);
});

test("设置读取失败不能被报告为空记忆", async () => {
  const h = await harness();
  h.pi.plugin.getSettings = async () => { throw new Error("storage failed"); };
  assert.equal((await h.call("memory_status")).code, "MEMORY_STORAGE_UNAVAILABLE");
});

test("存储损坏时拒绝覆盖原数据", async () => {
  const h = await harness();
  seed(h, { [scopeA]: [] });
  h.state.settings.memoryState.scopes[scopeA].records = "损坏数据";
  assert.equal((await save(h)).code, "MEMORY_STATE_INVALID");
  assert.equal(h.state.writes, 0);
});

test("失败写入不会阻塞后续操作", async () => {
  const h = await harness();
  const set = h.pi.plugin.setSettings;
  h.pi.plugin.setSettings = async () => { throw new Error("write failed"); };
  assert.equal((await save(h)).code, "MEMORY_STORAGE_UNAVAILABLE");
  h.pi.plugin.setSettings = set;
  assert.equal((await save(h)).ok, true);
});

test("不要记住的用户请求可以用于撤回", async () => {
  const h = await harness();
  const saved = await save(h);
  const withdrawal = "不要记住这个项目使用 Redis 缓存";
  h.state.messages.push({ role: "user", content: withdrawal });
  const result = await h.call("memory_revoke", { id: saved.id, expectedRevision: 1, evidence: withdrawal });
  assert.equal(result.ok, true, JSON.stringify(result));
});

test("不能裁掉不要记住前缀来保存用户禁止保存的内容", async () => {
  const h = await harness();
  h.state.messages = [{ role: "user", content: `不要记住${evidence}` }];
  assert.equal((await save(h)).code, "MEMORY_PRIVATE_CONTENT");
});

test("证据长度上限为 600 字符", async () => {
  const h = await harness();
  const longEvidence = "中文".repeat(301);
  h.state.messages = [{ role: "user", content: longEvidence }];
  assert.equal((await h.call("memory_save", { text: "长度测试", evidence: longEvidence })).code, "MEMORY_EVIDENCE_TOO_LONG");
});

test("工具会话与证据会话不匹配时拒绝写入", async () => {
  const h = await harness();
  assert.equal((await h.call("memory_save", { text: evidence, evidence }, { sessionId: "session-b" })).code, "MEMORY_CONTEXT_MISMATCH");
  assert.equal(h.state.writes, 0);
});

test("修订不能绕过重复检查或墓碑", async () => {
  const h = await harness();
  seed(h, { [scopeA]: [record("live", { text: "存活记忆" }), record("dead", { text: "撤回记忆", status: "revoked" }), record("other", { text: "已有记忆" })] });
  assert.equal((await h.call("memory_revise", { id: "live", expectedRevision: 1, text: "撤回记忆", evidence })).code, "MEMORY_REVOKED");
  assert.equal((await h.call("memory_revise", { id: "live", expectedRevision: 1, text: "已有记忆", evidence })).code, "MEMORY_DUPLICATE");
});

test("冲突候选不能直接确认成同语义键的第二条 confirmed", async () => {
  const h = await harness();
  seed(h, { [scopeA]: [record("first", { semanticKey: "cache" }), record("candidate", { text: "改用 SQLite", semanticKey: "cache", status: "candidate", conflictsWith: "first" })] });
  assert.equal((await h.call("memory_revise", { id: "candidate", expectedRevision: 1, text: "改用 SQLite", status: "confirmed", evidence })).code, "MEMORY_CONFLICT");
});

test("迁移不能绕过目标项目墓碑，撤回墓碑不能迁出源项目", async () => {
  const h = await harness();
  seed(h, { [scopeA]: [record("live")], [scopeB]: [record("dead", { status: "revoked", scope: scopeB })] });
  assert.equal((await h.call("memory_scope", { action: "move", id: "live", targetScope: scopeB })).code, "MEMORY_REVOKED");
  h.state.workspace = projectB;
  assert.equal((await h.call("memory_scope", { action: "move", id: "dead", targetScope: scopeA })).code, "MEMORY_REVOKED");
});

test("迁移拒绝未知作用域且不会写入原型键", async () => {
  const h = await harness();
  seed(h, { [scopeA]: [record("live")] });
  assert.equal((await h.call("memory_scope", { action: "move", id: "live", targetScope: "__proto__" })).code, "MEMORY_TARGET_NOT_FOUND");
  assert.equal(h.state.writes, 0);
});

test("迁移更新 revision，旧 revision 无法覆盖迁移后的条目", async () => {
  const h = await harness();
  seed(h, { [scopeA]: [record("live")], [scopeB]: [] });
  const moved = await h.call("memory_scope", { action: "move", id: "live", targetScope: scopeB, expectedRevision: 1 });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  h.state.workspace = projectB;
  const got = await h.call("memory_get", { id: "live" });
  assert.equal(got.record.revision, 2);
  assert.equal((await h.call("memory_revise", { id: "live", expectedRevision: 1, text: "过时修改", evidence })).code, "REVISION_CONFLICT");
});

test("撤回不突破历史条数上限", async () => {
  const h = await harness();
  seed(h, { [scopeA]: [record("live", { history: Array.from({ length: 100 }, (_, i) => ({ revision: i + 1 })) })] });
  assert.equal((await h.call("memory_revoke", { id: "live", expectedRevision: 1, evidence })).ok, true);
  assert.equal((await h.call("memory_get", { id: "live" })).historyCount, 100);
});

test("召回的命中和冲突候选共同受字符预算约束", async () => {
  const h = await harness();
  seed(h, { [scopeA]: Array.from({ length: 5 }, (_, i) => record(`r${i}`, { text: `Redis ${"中".repeat(1900)}`, status: i > 1 ? "candidate" : "confirmed", ...(i > 1 ? { conflictsWith: "r0" } : {}) })) });
  const result = await h.call("memory_recall", { query: "Redis" });
  const size = JSON.stringify({ hits: result.hits, pending: result.pending }).length;
  assert.ok(size <= 4500, `实际占用 ${size}`);
  assert.equal(result.budgetUsed, size);
});

test("具体查询命中优先于无关置顶偏好", async () => {
  const h = await harness();
  seed(h, { [scopeA]: [record("pref", { text: "回答要简洁", category: "preference", layer: "L3", semanticKey: "answer.style" }), record("cache")] });
  const result = await h.call("memory_recall", { query: "Redis", limit: 1 });
  assert.equal(result.hits[0]?.id, "cache");
});

test("区分 POSIX 路径大小写，保留根目录作用域", async () => {
  const h = await harness();
  h.state.workspace = { path: "/code/Project", name: "Project" };
  assert.equal((await h.call("memory_scope", { action: "current" })).scope.key, "/code/Project");
  h.state.workspace = { path: "/", name: "root" };
  assert.equal((await h.call("memory_scope", { action: "current" })).scope.key, "/");
});

test("取消的调用不读取或修改记忆", async () => {
  const h = await harness();
  const result = await h.call("memory_save", { text: evidence, evidence }, { signal: AbortSignal.abort() });
  assert.equal(result.code, "MEMORY_CANCELLED");
  assert.equal(h.state.reads, 0);
  assert.equal(h.state.writes, 0);
});

test("单次保存只解析一次作用域并读取一次设置", async () => {
  const h = await harness();
  assert.equal((await save(h)).ok, true);
  assert.equal(h.state.workspaceReads, 1);
  assert.equal(h.state.reads, 1);
});

test("无 WebCrypto 时的 Unicode 指纹与标准 SHA-256 一致", async () => {
  const h = await harness({ fallback: true });
  const unicodeEvidence = "中文证据 😀 孤立代理项 \ud800";
  h.state.messages = [{ role: "user", content: unicodeEvidence }];
  const result = await h.call("memory_save", { text: "Unicode 指纹", evidence: unicodeEvidence });
  assert.equal(result.ok, true, JSON.stringify(result));
  const saved = h.state.settings.memoryState.scopes[scopeA].records[0];
  assert.equal(saved.evidenceHash, createHash("sha256").update(unicodeEvidence).digest("hex"));
});

test("运行期工具结构与 manifest 一致", async () => {
  const h = await harness();
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
  assert.equal(h.tools.size, manifest.contributes.agentTools.length);
  for (const def of manifest.contributes.agentTools) {
    assert.deepEqual(JSON.parse(JSON.stringify(h.tools.get(def.name).schema)), def.schema, def.name);
  }
});

test("不同项目并发保存时同时保留两个项目的修改", async () => {
  const h = await harness({ fallback: true });
  h.state.settings = { otherSetting: "保留" };
  const first = save(h, "A 项目缓存");
  h.state.workspace = projectB;
  const second = save(h, "B 项目缓存");
  assert.ok((await Promise.all([first, second])).every((r) => r.ok));
  assert.equal(h.state.settings.memoryState.scopes[scopeA].records.length, 1);
  assert.equal(h.state.settings.memoryState.scopes[scopeB].records.length, 1);
  assert.equal(h.state.settings.otherSetting, "保留");
});

test("并发保存不能突破项目容量上限", async () => {
  const h = await harness({ fallback: true });
  seed(h, { [scopeA]: Array.from({ length: 199 }, (_, i) => record(`old${i}`, { text: `原有记忆 ${i}` })) });
  const results = await Promise.all([save(h, "新记忆一"), save(h, "新记忆二")]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.find((r) => !r.ok)?.code, "MEMORY_LIMIT");
  assert.equal(h.state.settings.memoryState.scopes[scopeA].records.length, 200);
});

test("排队期间取消的调用不会在稍后写入", async () => {
  const h = await harness();
  let enter;
  let release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  h.pi.session.getLlmContext = async () => {
    enter();
    await blocked;
    return { sessionId: "session-a", messages: h.state.messages };
  };
  const first = save(h, "先提交的记忆");
  await entered;
  const controller = new AbortController();
  const second = h.call("memory_save", { text: "已取消的记忆", evidence }, { signal: controller.signal });
  controller.abort();
  release();
  const results = await Promise.all([first, second]);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].code, "MEMORY_CANCELLED");
  assert.equal(h.state.writes, 1);
});

for (const reload of [false, true]) {
  test(`证据校验期间卸载${reload ? "并重新加载" : ""}插件会停止旧调用提交`, async () => {
    const h = await harness();
    h.pi.session.getLlmContext = async () => {
      await h.mod.onUnload();
      if (reload) await h.mod.onLoad();
      return { sessionId: "session-a", messages: h.state.messages };
    };
    assert.equal((await save(h)).code, "MEMORY_CANCELLED");
    assert.equal(h.state.writes, 0);
    assert.equal(h.tools.size, reload ? 8 : 0);
  });
}

for (const [workspacePath, oldKey, canonicalKey] of [["E:\\", "e:", "e:/"], ["/", "", "/"]]) {
  test(`旧根目录作用域 ${JSON.stringify(oldKey)} 可读取，修改后无损合并到规范键`, async () => {
    const h = await harness();
    h.state.workspace = { path: workspacePath, name: "root" };
    seed(h, { [oldKey]: [record("legacy", { scope: oldKey })], [canonicalKey]: [record("modern", { text: "另一条根目录记忆", scope: canonicalKey })] });
    assert.equal((await h.call("memory_status")).total, 2);
    assert.equal((await h.call("memory_get", { id: "legacy" })).ok, true);
    assert.equal(h.state.writes, 0);
    const list = await h.call("memory_scope", { action: "list" });
    assert.equal(list.projects.length, 1);
    assert.equal(list.projects[0].scopeKey, canonicalKey);
    assert.equal((await save(h, "根目录新增记忆")).ok, true);
    assert.equal(h.state.settings.memoryState.scopes[canonicalKey].records.length, 3);
    assert.ok(!Object.hasOwn(h.state.settings.memoryState.scopes, oldKey));
    assert.ok(h.state.settings.memoryState.scopes[canonicalKey].records.every((r) => r.scope === canonicalKey));
  });
}

test("只有旧根目录桶时，原有记忆可直接读取", async () => {
  const h = await harness();
  h.state.workspace = { path: "E:\\", name: "root" };
  seed(h, { "e:": [record("legacy", { scope: "e:" })] });
  assert.equal((await h.call("memory_status")).total, 1);
  assert.equal((await h.call("memory_get", { id: "legacy" })).ok, true);
  assert.equal(h.state.writes, 0);
});

test("旧新根目录桶同 ID 内容冲突时保留原数据", async () => {
  const h = await harness();
  h.state.workspace = { path: "E:\\", name: "root" };
  seed(h, { "e:": [record("same", { scope: "e:", text: "旧数据" })], "e:/": [record("same", { scope: "e:/", text: "新数据" })] });
  assert.equal((await save(h)).code, "MEMORY_STATE_INVALID");
  assert.equal(h.state.writes, 0);
});
