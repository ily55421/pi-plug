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
  assert.ok(stats.logicalBytes <= historyIndex.LIMITS.maxTotalBytes);
  assert.ok(stats.records < 70);
  assert.equal(archive.sessions.s1.records[0].id, "r4");
  assert.equal(archive.sessions.s1.directory[0].turn, "t7");
});

test("压缩检查点只存目录引用而不复制目录正文", () => {
  const archive = seed();
  const checkpoint = historyIndex.addCheckpoint(archive, "s1", 10);
  assert.ok(Array.isArray(checkpoint.directoryIds));
  assert.ok(checkpoint.directoryIds.length <= 16);
  assert.equal(Object.hasOwn(checkpoint, "directory"), false);
});

test("扩展事件归档用户、助手和工具结果，不把旧正文注入 systemPrompt", async () => {
  let archive = historyIndex.emptyArchive();
  const settings = { historyIndexEnabled: true };
  const hooks = createHistoryHooks({
    readSettings: () => settings,
    readArchive: async () => archive,
    writeArchive: async value => { archive = value; },
    now: () => 100,
  });
  const ctx = { cwd: "E:/Repo", sessionManager: { getSessionId: () => "s1" } };
  assert.equal(await hooks.before_agent_start({ prompt: "实现缓存索引", systemPrompt: "base", turnId: "t1" }, ctx, settings), undefined);
  await hooks.message_end({ turnId: "t1", message: { id: "a1", role: "assistant", content: "已完成缓存索引" } }, ctx, settings);
  await hooks.tool_result({ turnId: "t1", toolName: "Read", details: { content: "main.cjs" }, toolCallId: "call1" }, ctx, settings);
  assert.equal(await hooks.before_agent_start({ prompt: "继续处理缓存索引", systemPrompt: "base", turnId: "t2" }, ctx, settings), undefined);
  assert.ok(historyIndex.stats(archive).records >= 4);
  assert.ok(historyIndex.searchArchive(archive, "main.cjs", { scope: "E:/Repo" }).some(hit => hit.role === "tool"));
});

test("工具结果提取支持空 details 回退、文本块数组和结构化字段", async () => {
  let archive = historyIndex.emptyArchive();
  const settings = { historyIndexEnabled: true };
  const hooks = createHistoryHooks({ readSettings: () => settings, readArchive: async () => archive,
    writeArchive: async value => { archive = value; }, now: () => 200 });
  const ctx = { cwd: "E:/Repo", sessionManager: { getSessionId: () => "s-tools" } };
  await hooks.before_agent_start({ prompt: "读取文件", turnId: "t1" }, ctx, settings);
  await hooks.tool_result({ turnId: "t1", toolName: "Read", details: {},
    content: [{ type: "text", text: "用户可见的文件内容" }], toolCallId: "call1" }, ctx, settings);
  await hooks.tool_result({ turnId: "t1", toolName: "Bash", result: { stdout: "tests passed", stderr: "" }, toolCallId: "call2" }, ctx, settings);
  assert.equal(historyIndex.searchArchive(archive, "文件内容", { scope: "E:/Repo" }).length > 0, true);
  assert.equal(historyIndex.searchArchive(archive, "tests passed", { scope: "E:/Repo" }).some(hit => hit.role === "tool"), true);
});

test("索引关闭时不采集也不注入", async () => {
  let writes = 0;
  const hooks = createHistoryHooks({ readSettings: () => ({ historyIndexEnabled: false }), readArchive: async () => historyIndex.emptyArchive(), writeArchive: async () => { writes++; } });
  const ctx = { cwd: "E:/Repo", sessionManager: { getSessionId: () => "s1" } };
  assert.equal(await hooks.before_agent_start({ prompt: "缓存", systemPrompt: "base" }, ctx, { historyIndexEnabled: false }), undefined);
  assert.equal(writes, 0);
});
