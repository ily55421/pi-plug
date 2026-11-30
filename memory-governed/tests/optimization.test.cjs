const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  projectB, scopeA, scopeB, evidence, timestamp, clone, plain, bytes, hash,
  fixture, record, seed, records, save, expectOk, deferred, scratchDirectory,
} = require("./helpers.cjs");

const revise = (h, id, expectedRevision, extra = {}) => h.call("memory_revise", {
  id, expectedRevision, text: "合成项目的缓存决策已重新审核", evidence, ...extra,
});
const revoke = (h, id, expectedRevision, extra = {}) => h.call("memory_revoke", {
  id, expectedRevision, evidence, ...extra,
});
const get = async (h, id) => expectOk(await h.call("memory_get", { id }));
const snapshot = (h) => JSON.stringify(h.state.settings);

async function capacity(h) {
  const status = expectOk(await h.call("memory_status"));
  assert.ok(status.capacity && typeof status.capacity === "object", "缺少 capacity 对象");
  for (const key of ["maxStateBytes", "maxScopeBytes", "maxRecordBytes"]) {
    assert.ok(Number.isSafeInteger(status.capacity[key]) && status.capacity[key] > 0, `无效容量 ${key}`);
  }
  return status.capacity;
}

// 使用合法状态字段及历史填充到指定 UTF-8 字节数，不依赖待实现常量的导出名称。
function sizedRecord(id, targetBytes, overrides = {}) {
  let value = record(id, overrides);
  assert.ok(bytes(value) <= targetBytes, "记录容量不足以容纳最小合成记录");
  while (value.history.length < 90) {
    const { id: _id, createdAt: _createdAt, history: _history, ...previous } = value;
    previous.text = "合成历史 " + "x".repeat(1995);
    const next = { ...value, revision: value.revision + 1, history: [...value.history, previous] };
    if (bytes(next) > targetBytes) break;
    value = next;
  }
  const remaining = targetBytes - bytes(value);
  assert.ok(remaining < 5000, "容量阈值超出合成历史夹具的合理范围");
  value.scopeName += "x".repeat(remaining);
  assert.equal(bytes(value), targetBytes);
  return value;
}

function sizedBucket(targetBytes, limits, scope, prefix = "sized") {
  const bucket = { records: [], updatedAt: timestamp };
  const available = targetBytes - bytes(bucket);
  const recordBudget = limits.maxRecordBytes - 64;
  const count = Math.ceil((available + 1) / (recordBudget + 1));
  assert.ok(count > 0 && count < 200, "必须在记录条数上限内单独测试字节容量");
  const payload = available - (count - 1);
  const each = Math.floor(payload / count);
  const remainder = payload % count;
  for (let i = 0; i < count; i++) {
    bucket.records.push(sizedRecord(`${prefix}-${i}`, each + (i < remainder ? 1 : 0), {
      scope,
      ...(i % 3 === 0 ? { status: "revoked", revokeScope: "semanticKey", revokedAt: timestamp } : {}),
    }));
  }
  assert.equal(bytes(bucket), targetBytes);
  assert.ok(bucket.records.every((r) => bytes(r) < limits.maxRecordBytes));
  return bucket;
}

function sizedState(targetBytes, limits) {
  const empty = { records: [], updatedAt: timestamp };
  const state = { version: 2, scopes: { [scopeA]: { ...empty, records: [record("state-readable")] } } };
  const bucketBudget = limits.maxScopeBytes - 256;
  const count = Math.max(1, Math.ceil((targetBytes - bytes(state)) / bucketBudget));
  const keys = Array.from({ length: count }, (_, i) => `x:/synthetic-capacity/${i}`);
  for (const key of keys) state.scopes[key] = clone(empty);
  const extra = targetBytes - bytes(state);
  const each = Math.floor(extra / count);
  const remainder = extra % count;
  for (const [i, key] of keys.entries()) {
    const target = bytes(empty) + each + (i < remainder ? 1 : 0);
    assert.ok(target < limits.maxScopeBytes, "全局容量夹具不能先触发项目容量");
    state.scopes[key] = sizedBucket(target, limits, key, `state-${i}`);
  }
  assert.equal(bytes(state), targetBytes);
  return state;
}

async function assertStorageBlocked(h, operation) {
  const before = snapshot(h);
  const writes = h.state.writes;
  const result = await operation();
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, "MEMORY_STORAGE_LIMIT", JSON.stringify(result));
  assert.equal(h.state.writes, writes, "超限增长不得调用 setSettings");
  assert.equal(snapshot(h), before, "超限增长不得裁剪历史、墓碑或其它项目数据");
}

for (const status of ["candidate", "rejected"]) {
  test(`${status} 默认仅撤回记录，同主题 confirmed 仍能修订`, async (t) => {
    const h = await fixture(t);
    seed(h, { [scopeA]: [
      record("live", { text: "Redis 缓存采用原方案", semanticKey: "cache.policy" }),
      record("withdrawn", { text: "Redis 缓存采用另一方案", semanticKey: "cache.policy", status }),
    ] });
    expectOk(await revoke(h, "withdrawn", 1));
    assert.equal((await get(h, "withdrawn")).record.revokeScope, "record");
    assert.equal(records(h).find((r) => r.id === "withdrawn").revokeScope, "record");
    assert.equal(expectOk(await revise(h, "live", 1)).revision, 2);
    const replacement = expectOk(await save(h, "Redis 缓存采用第三方案", { semanticKey: "cache.policy" }));
    assert.equal(replacement.status, "candidate");
    assert.equal((await save(h, "Redis 缓存采用另一方案", { semanticKey: "other.topic" })).code, "MEMORY_REVOKED");
  });
}

test("confirmed 默认撤回整个主题，拦截同键的不同表述", async (t) => {
  const h = await fixture(t);
  const saved = expectOk(await save(h, "Redis 缓存采用原方案", { semanticKey: "cache.policy" }));
  expectOk(await revoke(h, saved.id, 1));
  assert.equal((await get(h, saved.id)).record.revokeScope, "semanticKey");
  const before = snapshot(h);
  assert.equal((await save(h, "Redis 缓存采用全新方案", { semanticKey: "cache.policy" })).code, "MEMORY_REVOKED");
  assert.equal(snapshot(h), before);
});

test("显式 record 撤回 confirmed 允许同主题不同内容重新保存", async (t) => {
  const h = await fixture(t);
  const saved = expectOk(await save(h, "Redis 缓存旧方案", { semanticKey: "cache.policy" }));
  expectOk(await revoke(h, saved.id, 1, { revokeScope: "record" }));
  assert.equal((await get(h, saved.id)).record.revokeScope, "record");
  assert.equal(expectOk(await save(h, "Redis 缓存新方案", { semanticKey: "cache.policy" })).status, "confirmed");
});

test("显式 semanticKey 撤回候选会保护整个主题", async (t) => {
  const h = await fixture(t);
  const saved = expectOk(await save(h, "Redis 候选缓存方案", { semanticKey: "cache.policy", assertion: "inferred" }));
  expectOk(await revoke(h, saved.id, 1, { revokeScope: "semanticKey" }));
  assert.equal((await get(h, saved.id)).record.revokeScope, "semanticKey");
  assert.equal((await save(h, "Redis 替代缓存方案", { semanticKey: "cache.policy" })).code, "MEMORY_REVOKED");
});

test("旧 revoked 缺少 revokeScope 时继续按主题墓碑保护", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [record("legacy", { status: "revoked", semanticKey: "cache.policy" })] });
  const before = snapshot(h);
  assert.equal((await save(h, "Redis 新的缓存建议", { semanticKey: "cache.policy" })).code, "MEMORY_REVOKED");
  assert.equal(snapshot(h), before);
});

test("candidate 可拒绝，再凭证据修订重新审核，拒绝不生成墓碑", async (t) => {
  const h = await fixture(t);
  const saved = expectOk(await save(h, "Redis 缓存候选方案", { assertion: "inferred", semanticKey: "cache.review" }));
  const rejected = expectOk(await revise(h, saved.id, 1, { text: "Redis 缓存候选方案", status: "rejected" }));
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.revision, 2);
  const read = await get(h, saved.id);
  assert.equal(read.record.status, "rejected");
  assert.equal(read.history[0].status, "candidate");
  assert.equal(records(h).filter((r) => r.status === "revoked").length, 0);
  assert.equal(read.record.revokedAt, undefined);
  assert.equal(read.record.revokeScope, undefined);
  expectOk(await save(h, "Redis 同主题的独立推断", { assertion: "inferred", semanticKey: "cache.review" }));
  const writes = h.state.writes;
  assert.equal((await revise(h, saved.id, 2, { status: "candidate", evidence: "合成但未出现在消息中的证据" })).code, "MEMORY_EVIDENCE_INVALID");
  assert.equal(h.state.writes, writes);
  const reopened = expectOk(await revise(h, saved.id, 2, { status: "candidate" }));
  assert.equal(reopened.status, "candidate");
  const confirmed = expectOk(await revise(h, saved.id, 3, { text: "Redis 缓存经过证据复核", status: "confirmed" }));
  assert.equal(confirmed.status, "confirmed");
});

test("不能直接拒绝 confirmed，返回 MEMORY_STATUS_INVALID 且不写入", async (t) => {
  const h = await fixture(t);
  const saved = expectOk(await save(h));
  const before = snapshot(h);
  const writes = h.state.writes;
  const result = await revise(h, saved.id, 1, { status: "rejected" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "MEMORY_STATUS_INVALID");
  assert.equal(snapshot(h), before);
  assert.equal(h.state.writes, writes);
});

test("普通 inferred 候选按相关性进入 pending，并携带审核信息", async (t) => {
  const h = await fixture(t);
  const saved = expectOk(await save(h, "Redis 缓存需要进一步审核", { assertion: "inferred", semanticKey: "cache.inferred" }));
  const result = expectOk(await h.call("memory_recall", { query: "Redis" }));
  const pending = result.pending.find((item) => item.id === saved.id);
  assert.ok(pending, JSON.stringify(result));
  assert.match(pending.text, /Redis/);
  assert.equal(pending.revision, 1);
  assert.equal(pending.status, "candidate");
  assert.equal(typeof pending.reason, "string");
  assert.ok(pending.reason.length > 0);
  assert.ok(!result.hits.some((item) => item.id === saved.id));
});

test("召回不夹带无关主题的冲突候选", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [
    record("redis", { text: "Redis 缓存已启用", semanticKey: "cache" }),
    record("palette", { text: "界面采用蓝色配色", semanticKey: "palette" }),
    record("palette-pending", { text: "界面改用绿色配色", semanticKey: "palette", status: "candidate", conflictsWith: "palette" }),
    record("redis-pending", { text: "Redis 缓存等待评估", semanticKey: "cache.alt", status: "candidate", assertion: "inferred" }),
  ] });
  const result = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.equal(result.hits[0]?.id, "redis");
  assert.ok(result.pending.some((item) => item.id === "redis-pending"));
  assert.ok(!result.pending.some((item) => item.id === "palette-pending"));
});

test("冲突由运行期推导，新保存的候选不持久化 conflictsWith", async (t) => {
  const h = await fixture(t);
  const live = expectOk(await save(h, "Redis 缓存原方案", { semanticKey: "cache.policy" }));
  const candidate = expectOk(await save(h, "Redis 缓存新建议", { semanticKey: "cache.policy" }));
  assert.equal(candidate.status, "candidate");
  assert.equal(Object.hasOwn(records(h).find((r) => r.id === candidate.id), "conflictsWith"), false);
  const result = expectOk(await h.call("memory_recall", { query: "Redis" }));
  const hit = result.hits.find((item) => item.id === live.id);
  assert.equal(hit?.hasConflict, true);
  assert.equal(hit.conflictCount, 1);
  assert.ok(result.pending.some((item) => item.id === candidate.id));
});

test("confirmed 迁出后不输出旧 conflictsWith，候选仍可独立审核", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [
    record("live", { text: "Redis 旧确认方案", semanticKey: "cache.policy" }),
    record("pending", { text: "Redis 待审核方案", semanticKey: "cache.policy", status: "candidate", conflictsWith: "live" }),
  ], [scopeB]: [] });
  const originalWorkspace = h.state.workspace;
  assert.equal(expectOk(await h.call("memory_recall", { query: "Redis" })).hits[0]?.id, "live");
  h.state.workspace = projectB;
  assert.equal(expectOk(await h.call("memory_recall", { query: "Redis" })).hits.length, 0);
  h.state.workspace = originalWorkspace;
  expectOk(await h.call("memory_scope", { action: "move", id: "live", targetScope: scopeB, expectedRevision: 1 }));
  const result = expectOk(await h.call("memory_recall", { query: "Redis" }));
  const pending = result.pending.find((item) => item.id === "pending");
  assert.ok(pending, JSON.stringify(result));
  assert.ok(pending.conflictsWith == null || (Array.isArray(pending.conflictsWith) && pending.conflictsWith.length === 0));
  const read = await get(h, "pending");
  assert.ok(read.record.conflictsWith == null || (Array.isArray(read.record.conflictsWith) && read.record.conflictsWith.length === 0));
  assert.ok(!result.hits.some((item) => item.id === "live"));
  h.state.workspace = projectB;
  assert.equal((await get(h, "live")).record.scope, scopeB);
  const moved = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.equal(moved.hits[0]?.id, "live");
  assert.equal(moved.hits[0].text, "Redis 旧确认方案");
});

test("长命中保留冲突提示，hits 与 pending 的 JSON 总预算不超过 4500", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [
    ...[0, 1].map((i) => record(`live-${i}`, { text: `Redis ${i} ${"长".repeat(1980)}`, semanticKey: `cache.${i}` })),
    ...[0, 1, 2].map((i) => record(`pending-${i}`, {
      text: `Redis 候选 ${i} ${"候".repeat(1970)}`, semanticKey: `cache.${i % 2}`, status: "candidate", conflictsWith: `live-${i % 2}`,
    })),
  ] });
  const result = expectOk(await h.call("memory_recall", { query: "Redis", limit: 5 }));
  const size = JSON.stringify({ hits: result.hits, pending: result.pending }).length;
  assert.ok(result.hits.length > 0);
  assert.ok(size <= 4500, `实际字符数 ${size}`);
  assert.equal(result.budgetUsed, size);
  for (const hit of result.hits) {
    assert.match(hit.text, /Redis/);
    assert.equal(hit.hasConflict, true);
    assert.equal(hit.conflictCount, hit.id === "live-0" ? 2 : 1);
  }
  if (result.pending.length < 3) assert.ok(result.pendingOmitted > 0);
});

test("rejected 和 revoked 不能作为有效命中或待审核候选召回", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [
    record("live", { text: "Redis 有效缓存策略" }),
    record("rejected", { text: "Redis 已拒绝缓存策略", status: "rejected" }),
    record("revoked", { text: "Redis 已撤回缓存策略", status: "revoked" }),
  ] });
  const result = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.equal(result.hits[0]?.id, "live");
  assert.ok([...result.hits, ...result.pending].every((item) => !["rejected", "revoked"].includes(item.id)));
});

test("export 组合筛选后分页 20，区分 total 与 filteredTotal", async (t) => {
  const h = await fixture(t);
  const matching = Array.from({ length: 26 }, (_, i) => record(`match-${i}`, { text: `Redis 待审核方案 ${i}`, status: "candidate" }));
  const others = [
    ...Array.from({ length: 4 }, (_, i) => record(`task-${i}`, { text: `Redis 任务 ${i}`, status: "candidate", category: "task" })),
    ...Array.from({ length: 3 }, (_, i) => record(`confirmed-${i}`, { text: `Redis 确认方案 ${i}` })),
    record("sqlite", { text: "SQLite 数据库候选", status: "candidate" }),
    record("rejected", { text: "Redis 被拒绝方案", status: "rejected" }),
  ];
  seed(h, { [scopeA]: [...matching, ...others] });
  const filters = { status: "candidate", category: "project", query: "Redis" };
  const first = expectOk(await h.call("memory_export", { ...filters, offset: 0 }));
  const second = expectOk(await h.call("memory_export", { ...filters, offset: 20 }));
  assert.equal(first.total, 35);
  assert.equal(first.filteredTotal, 26);
  assert.equal(second.total, 35);
  assert.equal(second.filteredTotal, 26);
  assert.equal(first.records.length, 20);
  assert.equal(second.records.length, 6);
  assert.deepEqual([...first.records, ...second.records].map((item) => item.id), matching.map((item) => item.id));
  assert.ok([...first.records, ...second.records].every((item) => item.status === "candidate" && item.category === "project" && item.text.includes("Redis")));
  assert.equal(expectOk(await h.call("memory_export", { ...filters, offset: 40 })).records.length, 0);
});

test("export 每个筛选参数独立可选，并允许审查 rejected 条目", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [record("redis"), record("task", { text: "SQLite 数据任务", category: "task" }), record("no", { text: "Redis 拒绝方案", status: "rejected" })] });
  const unfiltered = expectOk(await h.call("memory_export"));
  assert.equal(unfiltered.total, 3);
  assert.equal(unfiltered.filteredTotal, 3);
  for (const [filter, ids] of [[{ status: "rejected" }, ["no"]], [{ category: "task" }, ["task"]], [{ query: "SQLite" }, ["task"]]]) {
    const result = expectOk(await h.call("memory_export", filter));
    assert.equal(result.total, 3);
    assert.equal(result.filteredTotal, ids.length);
    assert.deepEqual(result.records.map((item) => item.id), ids);
  }
});

test("显式 semanticKey 接受 128 字符，129 字符明确拒绝且不写入", async (t) => {
  const h = await fixture(t);
  const key = "k".repeat(128);
  const saved = expectOk(await save(h, "Redis 边界键测试", { semanticKey: key }));
  assert.equal((await get(h, saved.id)).record.semanticKey, key);
  const before = snapshot(h);
  assert.equal((await save(h, "Redis 超长键测试", { semanticKey: key + "k" })).code, "MEMORY_SEMANTIC_KEY_TOO_LONG");
  assert.equal(snapshot(h), before);
});

test("recall 与 export 查询接受 512 字符，513 字符返回 MEMORY_QUERY_TOO_LONG", async (t) => {
  const h = await fixture(t);
  for (const name of ["memory_recall", "memory_export"]) {
    expectOk(await h.call(name, { query: "q".repeat(512) }));
    const result = await h.call(name, { query: "q".repeat(513) });
    assert.equal(result.ok, false);
    assert.equal(result.code, "MEMORY_QUERY_TOO_LONG");
  }
  assert.equal(h.state.writes, 0);
});

test("text 的 2000 字符与 evidence 的 600 字符边界保持不变", async (t) => {
  const h = await fixture(t);
  expectOk(await save(h, "文".repeat(2000), { semanticKey: "boundary.text" }));
  assert.equal((await save(h, "文".repeat(2001))).code, "MEMORY_TEXT_TOO_LONG");
  const quote = "合成".repeat(300);
  h.state.messages = [{ role: "user", content: quote + "多" }];
  expectOk(await save(h, "证据长度恰好六百", { evidence: quote, semanticKey: "boundary.evidence" }));
  assert.equal((await save(h, "证据长度超过六百", { evidence: quote + "多" })).code, "MEMORY_EVIDENCE_TOO_LONG");
  assert.equal(records(h).length, 2);
});

test("缺省 semanticKey 返回稳定且有长度限制的 hash 键，不冒充同义句识别", async (t) => {
  const first = await fixture(t);
  const second = await fixture(t);
  const text = "本合成项目使用 Node 内建测试框架执行测试";
  const a = expectOk(await save(first, text));
  const b = expectOk(await save(second, text));
  for (const [host, result] of [[first, a], [second, b]]) {
    assert.equal(result.semanticKeyGenerated, true);
    assert.equal(typeof result.semanticKey, "string");
    assert.ok(result.semanticKey.length > 0 && result.semanticKey.length <= 128);
    assert.equal(result.semanticKey, (await get(host, result.id)).record.semanticKey);
    assert.notEqual(result.semanticKey, `project:${text}`);
  }
  assert.equal(a.semanticKey, b.semanticKey);
  const paraphrase = expectOk(await save(first, "本合成项目的测试通过 node:test 运行"));
  assert.equal(paraphrase.semanticKeyGenerated, true);
  assert.notEqual(paraphrase.semanticKey, a.semanticKey, "文本 hash 不应声称识别任意同义表达");
});

test("无效输入类型、未知枚举与非整数分页均拒绝且不污染设置", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [record("live"), record("candidate", { text: "Redis 候选", status: "candidate" })], [scopeB]: [] });
  const validSave = { text: "新的合成缓存方案", evidence, category: "project" };
  const validRevise = { id: "candidate", expectedRevision: 1, text: "合成修订方案", evidence };
  const validRevoke = { id: "candidate", expectedRevision: 1, evidence };
  const cases = [
    ["memory_save", null], ["memory_save", []],
    ...[42, false, {}, []].map((text) => ["memory_save", { ...validSave, text }]),
    ...[{}, [], 42].map((value) => ["memory_save", { ...validSave, evidence: value }]),
    ...[42, {}, []].map((semanticKey) => ["memory_save", { ...validSave, semanticKey }]),
    ["memory_save", { ...validSave, category: "unknown" }],
    ["memory_save", { ...validSave, assertion: "unknown" }],
    ["memory_revise", { ...validRevise, id: 42 }],
    ["memory_revise", { ...validRevise, text: {} }],
    ...["1", 1.5].map((expectedRevision) => ["memory_revise", { ...validRevise, expectedRevision }]),
    ...["unknown", "revoked", 42].map((status) => ["memory_revise", { ...validRevise, status }]),
    ["memory_revoke", { ...validRevoke, id: {} }],
    ["memory_revoke", { ...validRevoke, expectedRevision: "1" }],
    ["memory_revoke", { ...validRevoke, revokeScope: "workspace" }],
    ...[42, [], {}].map((query) => ["memory_recall", { query }]),
    ...[1.5, "2"].map((limit) => ["memory_recall", { query: "Redis", limit }]),
    ["memory_export", { status: "unknown" }],
    ["memory_export", { category: "unknown" }],
    ["memory_export", { query: {} }],
    ...[-1, 0.5, "1", NaN, Infinity].map((offset) => ["memory_export", { offset }]),
    ["memory_get", { id: {} }],
    ...[-1, 0.5, "1"].map((historyOffset) => ["memory_get", { id: "live", historyOffset }]),
    ["memory_scope", { action: {} }],
    ["memory_scope", { action: "move", id: "live", targetScope: {} }],
  ];
  const before = snapshot(h);
  const writes = h.state.writes;
  for (const [name, args] of cases) {
    const result = await h.call(name, args);
    assert.equal(result.ok, false, `${name} 未拒绝 ${JSON.stringify(args)}: ${JSON.stringify(result)}`);
    assert.match(result.code, /^MEMORY_/);
    assert.notEqual(result.code, "MEMORY_OPERATION_FAILED", "输入校验应给出明确错误，不能靠未捕获异常拒绝");
    assert.equal(snapshot(h), before, `${name} 的非法输入污染了设置`);
    assert.equal(h.state.writes, writes);
  }
});

test("检索 NFKC 归一化全角 Redis，排序首项必须是缓存正文", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [
    record("noise", { text: "SQLite 数据库查询", semanticKey: "database" }),
    record("redis", { text: "Ｒｅｄｉｓ 缓存采用合成策略", semanticKey: "cache" }),
  ] });
  const half = expectOk(await h.call("memory_recall", { query: "Redis" }));
  const full = expectOk(await h.call("memory_recall", { query: "Ｒｅｄｉｓ" }));
  assert.equal(half.hits[0]?.id, "redis");
  assert.match(half.hits[0].text, /Ｒｅｄｉｓ/);
  assert.deepEqual(full.hits.map((item) => item.id), half.hits.map((item) => item.id));
});

test("查询缓存不能因孤立汉字噪声命中服务器启动较为缓慢", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [
    record("slow", { text: "服务器启动较为缓慢", semanticKey: "boot.latency" }),
    record("cache", { text: "缓存采用 Redis 存储合成结果", semanticKey: "cache.policy" }),
  ] });
  const result = expectOk(await h.call("memory_recall", { query: "缓存" }));
  assert.equal(result.hits[0]?.id, "cache");
  assert.match(result.hits[0].text, /缓存/);
  assert.ok(!result.hits.some((item) => item.id === "slow"), JSON.stringify(result));
});

for (const [name, query, once, repeated] of [
  ["英文", "Redis", "Redis Redis alpha alpha alpha alpha alpha alpha", "Redis Redis Redis Redis Redis Redis alpha alpha"],
  ["中文", "缓存", "缓存 缓存 苹果 苹果 苹果 苹果 苹果 苹果", "缓存 缓存 缓存 缓存 缓存 缓存 苹果 苹果"],
]) {
  test(`${name}重复词保持 TF，重复相关词的正文排序更高`, async (t) => {
    const h = await fixture(t);
    seed(h, { [scopeA]: [
      record("once", { text: once, semanticKey: "slot.once" }),
      record("repeated", { text: repeated, semanticKey: "slot.repeated" }),
      record("unrelated", { text: "SQLite database document", semanticKey: "slot.other" }),
    ] });
    const result = expectOk(await h.call("memory_recall", { query }));
    assert.equal(result.hits[0]?.id, "repeated");
    assert.equal(result.hits[0].text, repeated);
    assert.ok(result.hits.findIndex((item) => item.id === "once") > 0);
    assert.ok(!result.hits.some((item) => item.id === "unrelated"));
  });
}

test("status 提供 storage、capacity 和可观测缓存指标", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [record("one")] });
  const result = expectOk(await h.call("memory_status"));
  assert.ok(result.storage && typeof result.storage === "object" && !Array.isArray(result.storage));
  await capacity(h);
  assert.ok(result.cache && typeof result.cache === "object");
  for (const name of ["builds", "hits", "entries"]) {
    assert.ok(Number.isSafeInteger(result.cache[name]) && result.cache[name] >= 0, `无效 cache.${name}`);
  }
  assert.equal(result.cache.snapshotEnabled, false);
});

test("单记录字节超限拒绝修订增长，原记录与历史完全保留", async (t) => {
  const h = await fixture(t);
  const limits = await capacity(h);
  const existing = sizedRecord("near-record-limit", limits.maxRecordBytes - 64);
  seed(h, { [scopeA]: [existing] });
  assert.ok(existing.history.length < 100);
  const quote = "证".repeat(600);
  h.state.messages = [{ role: "user", content: quote }];
  await assertStorageBlocked(h, () => revise(h, existing.id, existing.revision, { text: "新".repeat(2000), evidence: quote }));
});

test("单项目字节超限拒绝保存，不自动裁历史与墓碑", async (t) => {
  const h = await fixture(t);
  const limits = await capacity(h);
  const bucket = sizedBucket(limits.maxScopeBytes - 128, limits, scopeA);
  seed(h, { [scopeA]: bucket.records });
  assert.ok(records(h).some((r) => r.status === "revoked"));
  assert.ok(records(h).some((r) => r.history.length > 0));
  const quote = "证".repeat(600);
  h.state.messages = [{ role: "user", content: quote }];
  await assertStorageBlocked(h, () => save(h, "新".repeat(2000), { evidence: quote }));
});

test("全局状态字节超限拒绝增长，不影响其它项目合成数据", async (t) => {
  const h = await fixture(t);
  const limits = await capacity(h);
  h.replaceSettings({ otherSetting: "跨项目合成设置", memoryState: sizedState(limits.maxStateBytes - 128, limits) });
  const quote = "证".repeat(600);
  h.state.messages = [{ role: "user", content: quote }];
  await assertStorageBlocked(h, () => save(h, "全".repeat(2000), { evidence: quote }));
});

for (const dimension of ["record", "scope", "state"]) {
  test(`已有 ${dimension} 字节超限仍可读取，拒绝增长时绝不静默清空`, async (t) => {
    const h = await fixture(t);
    const limits = await capacity(h);
    if (dimension === "record") {
      seed(h, { [scopeA]: [sizedRecord("oversized", limits.maxRecordBytes + 1024)] });
    } else if (dimension === "scope") {
      const bucket = sizedBucket(limits.maxScopeBytes + 1024, limits, scopeA, "oversized");
      seed(h, { [scopeA]: bucket.records });
    } else {
      h.replaceSettings({ otherSetting: "保留超限合成数据", memoryState: sizedState(limits.maxStateBytes + 1024, limits) });
    }
    const before = snapshot(h);
    const status = expectOk(await h.call("memory_status"));
    assert.equal(status.total, records(h).length);
    const page = expectOk(await h.call("memory_export"));
    assert.equal(page.total, records(h).length);
    assert.equal(page.records[0]?.id, records(h)[0].id);
    assert.equal((await get(h, records(h)[0].id)).record.text, records(h)[0].text);
    assert.equal(snapshot(h), before);
    const existing = records(h)[0];
    await assertStorageBlocked(h, () => dimension === "record"
      ? revise(h, existing.id, existing.revision, { text: "新".repeat(2000) })
      : save(h, "已有超限状态下的合成新增"));
  });
}

test("多次召回重用派生检索索引，builds 不增长而 hits 增长", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [record("redis")] });
  const before = expectOk(await h.call("memory_status")).cache;
  const first = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.equal(first.hits[0]?.id, "redis");
  const built = expectOk(await h.call("memory_status")).cache;
  assert.ok(built.builds > before.builds);
  assert.ok(built.entries > 0);
  const repeated = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.equal(repeated.hits[0]?.text, evidence);
  const reused = expectOk(await h.call("memory_status")).cache;
  assert.equal(reused.builds, built.builds);
  assert.ok(reused.hits > built.hits);
});

test("保存、修订、撤回之后检索索引更新，不返回旧正文", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [record("first", { semanticKey: "slot.one" })] });
  expectOk(await h.call("memory_recall", { query: "Redis" }));
  const built = expectOk(await h.call("memory_status")).cache.builds;
  const added = expectOk(await save(h, "Redis 第二条合成缓存", { semanticKey: "slot.two" }));
  let result = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.ok(result.hits.some((item) => item.id === added.id));
  assert.ok(expectOk(await h.call("memory_status")).cache.builds > built);
  expectOk(await revise(h, "first", 1, { text: "PostgreSQL 数据查询策略" }));
  result = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.ok(!result.hits.some((item) => item.id === "first"));
  expectOk(await revoke(h, added.id, 1, { revokeScope: "record" }));
  result = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.equal(result.hits.length, 0);
  const changed = expectOk(await h.call("memory_recall", { query: "PostgreSQL" }));
  assert.equal(changed.hits[0]?.id, "first");
  assert.equal(changed.hits[0].text, "PostgreSQL 数据查询策略");
});

test("无事件宿主外部直接修改正文后召回不能陈旧，即使 revision 与时间未变", async (t) => {
  const h = await fixture(t);
  seed(h, { [scopeA]: [record("external", { text: "Redis 初始缓存", semanticKey: "slot.external" })] });
  expectOk(await h.call("memory_recall", { query: "Redis" }));
  const before = expectOk(await h.call("memory_status")).cache;
  const reads = h.state.reads;
  records(h)[0].text = "SQLite 外部合成修改";
  const old = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.ok(!old.hits.some((item) => item.id === "external"));
  const fresh = expectOk(await h.call("memory_recall", { query: "SQLite" }));
  assert.equal(fresh.hits[0]?.id, "external");
  assert.equal(fresh.hits[0].text, "SQLite 外部合成修改");
  assert.ok(h.state.reads > reads);
  const after = expectOk(await h.call("memory_status")).cache;
  assert.equal(after.snapshotEnabled, false);
  assert.ok(after.builds > before.builds);
});

test("有 on/off 的宿主允许只读快照缓存，settingsChanged 使快照与索引失效", async (t) => {
  const h = await fixture(t, { events: true });
  seed(h, { [scopeA]: [record("event", { text: "Redis 事件前正文", semanticKey: "slot.event" })] });
  await h.emitSettingsChanged();
  expectOk(await h.call("memory_recall", { query: "Redis" }));
  const first = expectOk(await h.call("memory_status")).cache;
  assert.equal(first.snapshotEnabled, true);
  const reads = h.state.reads;
  const repeated = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.equal(repeated.hits[0]?.text, "Redis 事件前正文");
  const reused = expectOk(await h.call("memory_status")).cache;
  assert.equal(h.state.reads, reads);
  assert.equal(reused.builds, first.builds);
  assert.ok(reused.hits > first.hits);
  records(h)[0].text = "SQLite 设置事件后的合成正文";
  assert.ok(await h.emitSettingsChanged(), "必须订阅 settingsChanged 事件");
  const updated = expectOk(await h.call("memory_recall", { query: "SQLite" }));
  assert.equal(updated.hits[0]?.text, "SQLite 设置事件后的合成正文");
  assert.ok(h.state.reads > reads);
  const old = expectOk(await h.call("memory_recall", { query: "Redis" }));
  assert.ok(!old.hits.some((item) => item.id === "event"));
});

test("即使启用快照，所有 mutation 仍重新 getSettings 并保留未通知的外部变更", async (t) => {
  const h = await fixture(t, { events: true });
  seed(h, { [scopeA]: [record("live", { semanticKey: "slot.live" }), record("candidate", { text: "Redis 候选", status: "candidate" })], [scopeB]: [] });
  await h.emitSettingsChanged();
  let added;
  const operations = [
    async () => { added = expectOk(await save(h, "Redis 新增合成条目", { semanticKey: "slot.added" })); },
    async () => expectOk(await revise(h, "live", 1)),
    async () => expectOk(await revoke(h, "candidate", 1)),
    async () => expectOk(await h.call("memory_scope", { action: "move", id: added.id, targetScope: scopeB, expectedRevision: 1 })),
  ];
  for (const [i, operation] of operations.entries()) {
    expectOk(await h.call("memory_recall", { query: "Redis" }));
    h.state.settings.otherSetting = `外部未发事件的合成修改 ${i}`;
    records(h).push(record(`external-${i}`, { text: `外部独立合成条目 ${i}` }));
    const reads = h.state.reads;
    await operation();
    assert.ok(h.state.reads > reads, `第 ${i} 个 mutation 使用了陈旧快照`);
    assert.equal(h.state.settings.otherSetting, `外部未发事件的合成修改 ${i}`);
    assert.ok(records(h).some((r) => r.id === `external-${i}`));
  }
});

test("onUnload 对每个事件 on 使用相同事件名与回调 off，重载不泄漏订阅", async (t) => {
  const h = await fixture(t, { events: true });
  assert.ok(h.eventCalls.on.some(({ name }) => /settings.*changed|changed.*settings/i.test(name)));
  for (let cycle = 0; cycle < 2; cycle++) {
    const active = h.activeListenerCount();
    assert.ok(active > 0);
    await h.unload();
    assert.equal(h.activeListenerCount(), 0);
    assert.equal(h.eventCalls.off.length, h.eventCalls.on.length);
    for (const subscription of h.eventCalls.on) {
      const matches = (entry) => entry.name === subscription.name && entry.listener === subscription.listener;
      assert.equal(h.eventCalls.off.filter(matches).length, h.eventCalls.on.filter(matches).length);
    }
    if (cycle === 0) await h.load();
  }
});

test("卸载并重载后旧 generation 的异步写入取消，新调用仍可提交", { timeout: 10000 }, async (t) => {
  const h = await fixture(t, { events: true });
  const entered = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const original = h.pi.session.getLlmContext;
  h.pi.session.getLlmContext = async () => {
    entered.resolve();
    await release.promise;
    return original();
  };
  const pending = save(h, "Redis 旧生命周期的合成保存");
  await entered.promise;
  await h.unload();
  await h.load();
  h.pi.session.getLlmContext = original;
  release.resolve();
  const cancelled = await pending;
  assert.equal(cancelled.code, "MEMORY_CANCELLED");
  assert.equal(h.state.writes, 0);
  expectOk(await save(h, "Redis 新生命周期的合成保存"));
  assert.equal(records(h).length, 1);
});

test("证据 source 记录会话、可用 turnId、原消息偏移与长度，并保留双哈希", async (t) => {
  const quote = "合成偏好要求使用中文注释";
  const latest = `前缀😀 ${quote}，这是最新一条合成消息。`;
  const h = await fixture(t, { messages: [
    { role: "user", content: quote, turnId: "synthetic-turn-old" },
    { role: "assistant", content: latest },
    { role: "user", content: latest, turnId: "synthetic-turn-new" },
  ] });
  const saved = expectOk(await h.call("memory_save", { text: "合成用户偏好中文注释", evidence: quote, category: "preference" }, {
    sessionId: h.state.sessionId, turnId: "synthetic-turn-new",
  }));
  const read = (await get(h, saved.id)).record;
  assert.equal(read.source?.sessionId, h.state.sessionId);
  assert.equal(read.source.turnId, "synthetic-turn-new");
  assert.equal(read.source.offset, latest.indexOf(quote));
  assert.equal(read.source.messageLength, latest.length);
  assert.equal(read.evidenceHash, hash(quote));
  assert.equal(read.sourceHash, hash(latest));
  assert.deepEqual(read.source, plain(records(h)[0].source));
});

test("修订更新 source 到新证据来源，未提供 turnId 时仍保留完整定位信息", async (t) => {
  const h = await fixture(t);
  const saved = expectOk(await save(h));
  const quote = "合成项目改用 SQLite 保存离线测试数据";
  const message = `新的合成说明：${quote}。`;
  h.state.sessionId = "synthetic-session-b";
  h.state.messages = [{ role: "user", content: message }];
  expectOk(await h.call("memory_revise", { id: saved.id, expectedRevision: 1, text: "SQLite 合成存储方案", evidence: quote }, { sessionId: h.state.sessionId }));
  const read = (await get(h, saved.id)).record;
  assert.equal(read.source?.sessionId, h.state.sessionId);
  assert.equal(read.source.offset, message.indexOf(quote));
  assert.equal(read.source.messageLength, message.length);
  assert.equal(read.evidenceHash, hash(quote));
  assert.equal(read.sourceHash, hash(message));
});

test("独占 scratch 设置文件落盘后，在全新 VM 重启仍保留状态、历史、来源与墓碑", async (t) => {
  const directory = scratchDirectory(t);
  const settingsPath = path.join(directory, "synthetic-settings.json");
  fs.writeFileSync(settingsPath, "{}", "utf8");
  const h = await fixture(t, { settingsPath });
  const live = expectOk(await save(h, "Redis 合成持久化记录", { semanticKey: "disk.live" }));
  expectOk(await revise(h, live.id, 1, { text: "Redis 已修订的合成持久化记录" }));
  const rejected = expectOk(await save(h, "Redis 合成待拒绝记录", { semanticKey: "disk.rejected", assertion: "inferred" }));
  expectOk(await revise(h, rejected.id, 1, { text: "Redis 合成待拒绝记录", status: "rejected" }));
  const dead = expectOk(await save(h, "Redis 合成主题撤回记录", { semanticKey: "disk.dead" }));
  expectOk(await revoke(h, dead.id, 1));
  const before = new Map();
  for (const item of [live, rejected, dead]) before.set(item.id, await get(h, item.id));
  await h.unload();
  const diskBefore = fs.readFileSync(settingsPath, "utf8");
  const restarted = await fixture(t, { settingsPath });
  assert.equal(expectOk(await restarted.call("memory_status")).total, 3);
  for (const [id, original] of before) assert.deepEqual(await get(restarted, id), original);
  assert.equal(fs.readFileSync(settingsPath, "utf8"), diskBefore, "只读重启不能修改合成设置文件");
  assert.equal((await save(restarted, "Redis 已换说法的撤回主题", { semanticKey: "disk.dead" })).code, "MEMORY_REVOKED");
});

test("setSettings 落盘后抛错须复读确认状态，重试保存与重启均不产生重复", async (t) => {
  const directory = scratchDirectory(t);
  const settingsPath = path.join(directory, "synthetic-settings.json");
  fs.writeFileSync(settingsPath, "{}", "utf8");
  const h = await fixture(t, { settingsPath, events: true });
  assert.equal(expectOk(await h.call("memory_status")).total, 0);
  h.state.throwAfterWrite = 1;
  const attempted = await save(h, "Redis 合成的响应丢失记录", { semanticKey: "disk.uncertain" });
  // 响应丢失可以明确报告存储结果未知；调用方必须复读，不能据此假设回滚。
  if (!attempted.ok) assert.equal(attempted.code, "MEMORY_STORAGE_UNAVAILABLE");
  assert.equal(h.state.writes, 1);
  const reads = h.state.reads;
  const confirmed = expectOk(await h.call("memory_export"));
  assert.ok(h.state.reads > reads, "响应丢失后复读不能使用写入前的只读快照");
  assert.equal(confirmed.total, 1);
  assert.equal(confirmed.records.length, 1);
  const id = confirmed.records[0].id;
  assert.equal((await get(h, id)).record.semanticKey, "disk.uncertain");
  const persisted = JSON.parse(fs.readFileSync(settingsPath, "utf8")).memoryState.scopes[scopeA].records;
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].id, id);
  if (attempted.ok) assert.equal(attempted.id, id);
  const duplicate = await save(h, "Redis 合成的响应丢失记录", { semanticKey: "disk.uncertain" });
  assert.equal(duplicate.code, "MEMORY_DUPLICATE");
  assert.equal(h.state.writes, 1);
  await h.unload();
  const restarted = await fixture(t, { settingsPath });
  assert.equal(expectOk(await restarted.call("memory_status")).total, 1);
  assert.equal((await get(restarted, id)).record.semanticKey, "disk.uncertain");
  assert.equal((await save(restarted, "Redis 合成的响应丢失记录", { semanticKey: "disk.uncertain" })).code, "MEMORY_DUPLICATE");
  assert.equal(restarted.state.writes, 0);
});

for (const legacy of [false, true]) {
  test(`${legacy ? "旧墓碑" : "主题撤回"}禁止同主题存量记录召回或迁出，保留审计读取`, async (t) => {
    const h = await fixture(t, { events: true });
    seed(h, { [scopeA]: [
      record("topic-live", { text: "Redis 主题原方案", semanticKey: "cache.withdrawal" }),
      record("topic-pending", { text: "Redis 主题待审方案", semanticKey: "cache.withdrawal", status: "candidate" }),
      record("topic-second", { text: "Redis 历史确认方案", semanticKey: "cache.withdrawal", category: "preference", layer: "L3" }),
      record("unrelated", { text: "Redis 独立主题方案", semanticKey: "cache.other" }),
    ], [scopeB]: [] });
    await h.emitSettingsChanged();
    assert.ok(expectOk(await h.call("memory_recall", { query: "Redis" })).hits.some((r) => r.id === "topic-live"));
    expectOk(await revoke(h, "topic-live", 1));
    if (legacy) {
      delete records(h).find((r) => r.id === "topic-live").revokeScope;
      await h.emitSettingsChanged();
    }
    const before = snapshot(h);
    const recalled = expectOk(await h.call("memory_recall", { query: "Redis" }));
    assert.deepEqual(recalled.hits.map((r) => r.id), ["unrelated"]);
    assert.equal(recalled.pending.length, 0);
    assert.equal(recalled.confirmed, 1);
    for (const id of ["topic-pending", "topic-second"]) {
      const writes = h.state.writes;
      assert.equal((await h.call("memory_scope", { action: "move", id, targetScope: scopeB, expectedRevision: 1 })).code, "MEMORY_REVOKED");
      assert.equal((await revise(h, id, 1)).code, "MEMORY_REVOKED");
      assert.equal(h.state.writes, writes);
      assert.equal((await get(h, id)).record.id, id);
    }
    assert.equal(expectOk(await h.call("memory_export")).total, 4);
    assert.equal(snapshot(h), before);
  });
}

test("事件订阅失败后清理残留订阅、禁用设置快照，并继续读取外部变更", async (t) => {
  const h = await fixture(t, { events: true, failEventSubscription: true });
  assert.equal(h.tools.size, 8);
  assert.equal(h.eventCalls.on.length, 1);
  assert.equal(h.eventCalls.off.length, 1);
  assert.equal(h.activeListenerCount(), 0);
  seed(h, { [scopeA]: [record("fallback", { text: "Redis 订阅失败前正文" })] });
  assert.equal(expectOk(await h.call("memory_status")).cache.snapshotEnabled, false);
  assert.equal(expectOk(await h.call("memory_recall", { query: "Redis" })).hits[0]?.id, "fallback");
  const reads = h.state.reads;
  records(h)[0].text = "SQLite 订阅失败后的外部正文";
  assert.equal(expectOk(await h.call("memory_recall", { query: "Redis" })).hits.length, 0);
  assert.equal(expectOk(await h.call("memory_recall", { query: "SQLite" })).hits[0]?.text, "SQLite 订阅失败后的外部正文");
  assert.ok(h.state.reads > reads);
  await h.unload();
  assert.equal(h.activeListenerCount(), 0);
});

test("引用旧消息时区分证据 turnId 和 invocationTurnId，不伪造缺失的来源轮次", async (t) => {
  const quote = "合成项目长期采用 Redis 缓存";
  const h = await fixture(t, { messages: [
    { role: "user", content: quote, turnId: "synthetic-evidence-turn" },
    { role: "user", content: "现在只讨论测试结果", turnId: "synthetic-current-turn" },
  ] });
  const first = expectOk(await save(h, "Redis 旧消息来源测试", { evidence: quote, semanticKey: "source.old" }));
  assert.equal((await get(h, first.id)).record.source.turnId, "synthetic-evidence-turn");
  const second = expectOk(await h.call("memory_save", { text: "Redis 调用与来源轮次区分", evidence: quote, semanticKey: "source.distinct" }, {
    sessionId: h.state.sessionId, turnId: "synthetic-current-turn",
  }));
  const source = (await get(h, second.id)).record.source;
  assert.equal(source.turnId, "synthetic-evidence-turn");
  assert.equal(source.invocationTurnId, "synthetic-current-turn");
  delete h.state.messages[0].turnId;
  const third = expectOk(await h.call("memory_save", { text: "Redis 来源轮次未暴露", evidence: quote, semanticKey: "source.unknown" }, { turnId: "synthetic-current-turn" }));
  const unknown = (await get(h, third.id)).record.source;
  assert.equal(unknown.turnId, undefined);
  assert.equal(unknown.invocationTurnId, "synthetic-current-turn");
  assert.equal(unknown.offset, 0);
});
