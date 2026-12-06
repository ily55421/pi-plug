import assert from "node:assert/strict";
import test from "node:test";
import codeIntel from "../extension/index.mjs";
import { fixture, context, until, running } from "./helpers.mjs";

const hover = { action: "hover", path: "a.ts", line: 1, utf16Column: 7 };
function shutdownHandler(manager) {
  const handlers = new Map();
  codeIntel({ registerTool: () => {}, on: (name, handler) => handlers.set(name, handler) }, manager);
  return handlers.get("session_shutdown");
}
function clientForSession(manager, id) {
  return manager.workspaces.get(manager.retainedSessions.get(id))?.clients.get("fake")?.client;
}

test("普通释放保留热实例，最终 quit 等待服务器及后代退出", async (t) => {
  const f = await fixture(t, { mode: "tree", limits: { idleShutdownMs: 10000 } });
  const shutdown = shutdownHandler(f.manager);
  assert.equal((await f.run(hover)).details.ok, true);
  const client = clientForSession(f.manager, "test");
  const { pid, descendant } = await client.request("request-child-pid", {});
  assert.ok(descendant);

  await shutdown({ type: "session_shutdown" }, f.ctx);
  assert.equal(f.manager.retainedSessions.size, 0);
  assert.equal(client.state, "ready");
  assert.equal(await running(pid), true);

  // quit 可能发生在普通 session_shutdown 之后，此时会话引用已经释放。
  await shutdown({ type: "session_shutdown", reason: "quit" }, f.ctx);
  assert.equal(client.state, "stopped");
  assert.equal(await running(pid), false);
  assert.equal(await running(descendant), false);
  assert.equal(f.manager.workspaces.size, 0);
  assert.equal(f.manager.idleTimers.size, 0);
});

test("quit 保护同根共享会话，只关闭无引用的根并保留其他活动工作区", async (t) => {
  const f = await fixture(t, { limits: { idleShutdownMs: 10000 } });
  const other = await fixture(t);
  const shutdown = shutdownHandler(f.manager);
  assert.equal((await f.run(hover)).details.ok, true);
  assert.equal((await f.run(hover, { sessionId: "shared" })).details.ok, true);
  assert.equal((await f.run(hover, { cwd: other.root, sessionId: "other-root" })).details.ok, true);
  const shared = clientForSession(f.manager, "shared");
  const unrelated = clientForSession(f.manager, "other-root");
  const sharedPid = shared.child.pid;
  const unrelatedPid = unrelated.child.pid;

  await shutdown({ reason: "quit" }, f.ctx);
  assert.equal(shared.child.pid, sharedPid);
  assert.equal((await f.run(hover, { sessionId: "shared" })).details.ok, true);

  await shutdown({ reason: "quit" }, context(f.root, "shared"));
  assert.equal(shared.state, "stopped");
  assert.equal(await running(sharedPid), false);
  assert.equal(unrelated.state, "ready");
  assert.equal((await f.run(hover, { cwd: other.root, sessionId: "other-root" })).details.ok, true);

  await shutdown({ reason: "quit" }, context(other.root, "other-root"));
  assert.equal(await running(unrelatedPid), false);
  assert.equal(f.manager.workspaces.size, 0);
});

test("共享初始化期间释放两个末会话，初始化结束后空闲池应收敛至一个", async (t) => {
  const f = await fixture(t, { mode: "slow-init", limits: { idleShutdownMs: 10000, maxIdleWorkspaces: 1 } });
  const other = await fixture(t);
  const firstQuery = f.run(hover);
  await until(() => f.manager.retainedSessions.has("test")
    && Boolean(clientForSession(f.manager, "test")?.startPromise));
  const secondQuery = f.run(hover, { cwd: other.root, sessionId: "other-root" });
  await until(() => f.manager.retainedSessions.has("other-root")
    && Boolean(clientForSession(f.manager, "other-root")?.startPromise));
  const clients = [clientForSession(f.manager, "test"), clientForSession(f.manager, "other-root")];
  const starts = clients.map((client) => client.startPromise);

  await Promise.all([
    f.manager.releaseSession(f.ctx),
    f.manager.releaseSession(context(other.root, "other-root")),
  ]);
  const results = await Promise.all([firstQuery, secondQuery]);
  assert.ok(results.every((result) => result.details.code === "TOOL_ABORTED"));
  await Promise.all(starts);
  assert.equal(f.manager.retainedSessions.size, 0);
  assert.ok(clients.every((client) => client.pending.size === 0));
  await until(() => f.manager.workspaces.size === 1);
  await until(() => clients.filter((client) => client.state === "ready").length === 1
    && clients.filter((client) => client.state === "stopped").length === 1);
  assert.equal(f.manager.idleTimers.size, 1);
});
