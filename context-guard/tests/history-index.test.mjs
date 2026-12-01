import test from "node:test";
import assert from "node:assert/strict";
import historyIndex from "../history-index.cjs";
import { createHistoryHooks } from "../extension/history.mjs";

function seed() {
  let archive = historyIndex.emptyArchive();
  for (const row of [
    { sessionId: "s1", scope: "E:/Repo", role: "user", turnId: "t1", text: "实现缓存索引与压缩目录", at: 1, id: "u1" },
    { sessionId: "s1", scope: "E:/Repo", role: "assistant", turnId: "t1", text: "已完成缓存索引，测试通过", at: 2, id: "a1" },
    { sessionId: "s1", scope: "E:/Repo", role: "tool", turnId: "t1", text: "Read main.cjs", at: 3, id: "tool1" },
    { sessionId: "s2", scope: "E:/Other", role: "user", turnId: "t2", text: "实现数据库迁移", at: 4, id: "u2" },
  ]) archive = historyIndex.addRecord(archive, row).archive;
  return archive;
}

test("建立回合目录并按项目隔离检索", () => {
  const archive = seed();
  const stats = historyIndex.stats(archive);
  assert.equal(stats.sessions, 2);
  assert.equal(stats.records, 4);
  assert.equal(stats.directories, 2);
  assert.equal(historyIndex.searchArchive(archive, "缓存索引", { scope: "e:/repo" })[0].recordId, "u1");
  assert.equal(historyIndex.searchArchive(archive, "缓存索引", { scope: "e:/other" }).length, 0);
});

test("中文双字检索、全角英文归一化和重复词频可用", () => {
  const archive = seed();
  let next = historyIndex.addRecord(archive, { sessionId: "s1", scope: "E:/Repo", role: "assistant", turnId: "t3", text: "Redis 缓存缓存缓存", at: 5, id: "a3" }).archive;
  assert.ok(historyIndex.searchArchive(next, "缓存").some(hit => hit.recordId === "a3"));
  next = historyIndex.addRecord(next, { sessionId: "s1", scope: "E:/Repo", role: "assistant", turnId: "t4", text: "使用 Redis 保存缓存", at: 6, id: "a4" }).archive;
  assert.ok(historyIndex.searchArchive(next, "Ｒｅｄｉｓ").some(hit => hit.recordId === "a4"));
});

test("归档遮蔽明显凭据并忽略思考内容", () => {
  const message = { role: "assistant", content: [
    { type: "thinking", thinking: "不应落盘的思考" },
    { type: "text", text: "api_key=super-secret-value Bearer abcdefghijklmnop" },
  ] };
  const text = historyIndex.messageText(message);
  assert.doesNotMatch(text, /不应落盘的思考/);
  assert.doesNotMatch(text, /super-secret-value|abcdefghijklmnop/);
  assert.match(text, /凭据已隐藏/);
});

test("召回明确标记为待核验资料并受字符预算限制", () => {
  const hits = historyIndex.searchArchive(seed(), "缓存索引");
  const rendered = historyIndex.renderRecall(hits, 500);
  assert.match(rendered, /待核验资料/);
  assert.ok(rendered.length <= 500);
});

test("归档总量超过上限时删除最旧记录并重建目录", () => {
  const text = "x".repeat(historyIndex.LIMITS.maxRecordChars);
  const raw = { schemaVersion: 1, updatedAt: 1, sessions: { s1: {
    sessionId: "s1", scope: "E:/Repo", updatedAt: 1, nextTurn: 70, currentTurn: "t70",
    records: Array.from({ length: 70 }, (_, index) => ({ id: `r${index}`, role: "user", turn: `t${index + 1}`, text, at: index + 1 })),
  } } };
  const archive = historyIndex.normalizeArchive(raw);
  const stats = historyIndex.stats(archive);
  assert.ok(stats.textChars <= historyIndex.LIMITS.maxTotalChars);
  assert.ok(stats.records < 70);
  assert.equal(archive.sessions.s1.records[0].id, "r4");
  assert.equal(archive.sessions.s1.directory[0].turn, "t7");
});

test("扩展事件按顺序归档用户、助手和工具结果，并在下一轮注入召回", async () => {
  let archive = historyIndex.emptyArchive();
  const settings = { historyIndexEnabled: true };
  const hooks = createHistoryHooks({
    readSettings: () => settings,
    readArchive: async () => archive,
    writeArchive: async value => { archive = value; },
    now: () => 100,
  });
  const ctx = { cwd: "E:/Repo", sessionManager: { getSessionId: () => "s1" } };
  await hooks.before_agent_start({ prompt: "实现缓存索引", systemPrompt: "base", turnId: "t1" }, ctx, settings);
  await hooks.message_end({ turnId: "t1", message: { id: "a1", role: "assistant", content: "已完成缓存索引" } }, ctx, settings);
  await hooks.tool_result({ turnId: "t1", toolName: "Read", details: { content: "main.cjs" }, toolCallId: "call1" }, ctx, settings);
  const next = await hooks.before_agent_start({ prompt: "继续处理缓存索引", systemPrompt: "base", turnId: "t2" }, ctx, settings);
  assert.ok(historyIndex.stats(archive).records >= 4);
  assert.match(next.systemPrompt, /Context Guard 历史索引召回/);
  assert.match(next.systemPrompt, /待核验资料/);
});

test("索引关闭时不采集也不注入", async () => {
  let writes = 0;
  const hooks = createHistoryHooks({ readSettings: () => ({ historyIndexEnabled: false }), readArchive: async () => historyIndex.emptyArchive(), writeArchive: async () => { writes++; } });
  const ctx = { cwd: "E:/Repo", sessionManager: { getSessionId: () => "s1" } };
  assert.equal(await hooks.before_agent_start({ prompt: "缓存", systemPrompt: "base" }, ctx, { historyIndexEnabled: false }), undefined);
  assert.equal(writes, 0);
});
