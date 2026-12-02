import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { chmodSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { HistoryStore } = require("../history-store.cjs");
const historyIndex = require("../history-index.cjs");
let root;
let store;
let databasePath;

beforeEach(async () => {
  if (!process.env.PI_SCRATCH_DIR) throw new Error("运行测试须设置 PI_SCRATCH_DIR。");
  root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "context-guard-sqlite-"));
  databasePath = join(root, "history-index.sqlite");
});
afterEach(async () => {
  try { store?.close(); } catch { /* 清理测试句柄。 */ }
  store = null;
  if (root) await rm(root, { recursive: true, force: true });
});

function add(storeRef, values = {}) {
  return storeRef.addRecord({ sessionId: "session-a", scope: "E:/Repo", role: "user", turnId: "turn-1", at: 10, id: "record-a", ...values });
}

test("SQLite 持久化倒排词项与 FTS5 检索支持中文双字和长短语", () => {
  store = new HistoryStore(databasePath);
  add(store, { text: "缓存索引支持中文双字，marker_token_742 可通过 FTS5 全文检索。" });
  assert.equal(store.search("缓存", { scope: "E:/repo" })[0]?.recordId, "record-a");
  assert.equal(store.search("marker_token_742", { scope: "E:/repo" })[0]?.recordId, "record-a");
  assert.equal(store.search("缓存", { scope: "E:/Other" }).length, 0);
  const expanded = store.getRecord({ sessionId: "session-a", recordId: "record-a", scope: "E:/Repo" });
  assert.match(expanded.text, /marker_token_742/);
  assert.equal(store.getRecord({ sessionId: "session-a", recordId: "record-a", scope: "E:/Other" }), null);
  assert.equal(store.stats({ scope: "E:/Other" }).records, 0);
  assert.equal(store.stats({ scope: "E:/Other" }).databaseBytes, null);
});

test("首次打开导入旧 JSON 一次并保留原文件", async () => {
  const legacyPath = join(root, "history-index.json");
  let archive = historyIndex.emptyArchive();
  archive = historyIndex.addRecord(archive, { sessionId: "legacy", scope: "E:/Repo", role: "user", turnId: "t1", text: "迁移历史全文索引", id: "legacy-record", at: 123 }).archive;
  historyIndex.addCheckpoint(archive, "legacy", 124);
  const legacyText = JSON.stringify(archive);
  await writeFile(legacyPath, legacyText, "utf8");

  store = new HistoryStore(databasePath, { legacyPath });
  assert.equal(store.search("历史全文", { scope: "E:/Repo" })[0]?.recordId, "legacy-record");
  const imported = store.loadArchive().sessions.legacy;
  assert.equal(imported.checkpoints.length, 1);
  assert.equal(Object.hasOwn(imported.checkpoints[0], "directory"), false);
  assert.deepEqual(imported.checkpoints[0].directoryIds, archive.sessions.legacy.checkpoints[0].directoryIds);
  store.close();
  store = new HistoryStore(databasePath, { legacyPath });
  assert.equal(store.stats({ scope: "E:/Repo" }).records, 1);
  assert.equal(await readFile(legacyPath, "utf8"), legacyText);
});

test("两个数据库连接并发写同一记录时事务去重", () => {
  store = new HistoryStore(databasePath);
  const other = new HistoryStore(databasePath);
  try {
    add(store, { text: "一次持久化写入" });
    add(other, { text: "一次持久化写入" });
    assert.equal(store.stats().records, 1);
    assert.equal(other.search("持久化", { scope: "E:/Repo" }).length, 1);
  } finally { other.close(); }
});

test("检查点只保留目录 ID 且按会话上限裁剪", () => {
  store = new HistoryStore(databasePath);
  add(store, { text: "压缩目录标题和原文关联", role: "user" });
  for (let at = 1; at <= 40; at++) store.addCheckpoint("session-a", at);
  const session = store.loadArchive().sessions["session-a"];
  assert.equal(session.checkpoints.length, historyIndex.LIMITS.maxCheckpointsPerSession);
  assert.ok(session.checkpoints.every(checkpoint => !Object.hasOwn(checkpoint, "directory") && Array.isArray(checkpoint.directoryIds)));
  assert.ok(session.checkpoints.every(checkpoint => checkpoint.directoryIds.length <= 16));
  assert.equal(store.stats({ scope: "E:/Repo" }).checkpoints, historyIndex.LIMITS.maxCheckpointsPerSession);
});

test("项目统计按 scope 隔离且不暴露全库物理大小", () => {
  store = new HistoryStore(databasePath);
  add(store, { text: "当前项目的测试记录" });
  add(store, { sessionId: "session-b", scope: "E:/Other", turnId: "turn-2", id: "record-b", text: "其他项目的测试记录", at: 20 });
  const repoStats = store.stats({ scope: "E:/Repo" });
  const otherStats = store.stats({ scope: "E:/Other" });
  assert.equal(repoStats.records, 1);
  assert.equal(otherStats.records, 1);
  assert.equal(repoStats.databaseBytes, null);
});

test("POSIX 下收紧历史库目录、数据库及 SQLite sidecar 权限", async () => {
  if (process.platform === "win32") return;
  await writeFile(databasePath, "", "utf8");
  chmodSync(root, 0o777);
  chmodSync(databasePath, 0o666);
  store = new HistoryStore(databasePath);
  add(store, { text: "权限测试记录" });
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(databasePath).mode & 0o777, 0o600);
  for (const sidecar of [`${databasePath}-wal`, `${databasePath}-shm`]) {
    if (existsSync(sidecar)) assert.equal(statSync(sidecar).mode & 0o777, 0o600, `${sidecar} should be private`);
  }
});
