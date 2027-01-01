import test from "node:test";
import assert from "node:assert/strict";
import { createHandoffRunner, handoffText } from "../fallback.cjs";
import { mkdtemp, writeFile, readFile, rm, link } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { preparationText } from "../handoff-file.cjs";

const SUMMARY = { id: "src", title: "修复插件", mode: "agent", projectPath: "E:\\work\\repo", providerId: "svc-uuid", modelId: "gpt-6.1-sol" };

function fixture(behavior = {}) {
  let telemetry = { sessionId: "src", limitExceeded: true, limitAt: 5000 };
  let control = {};
  const calls = [];
  const runner = createHandoffRunner({
    now: () => 9000,
    readTelemetry: async () => telemetry,
    readControl: async () => control,
    writeControl: async (_id, value) => { control = value; },
    invoke: async (operation, args) => {
      calls.push({ operation, args });
      if (operation === "session/list") {
        if (behavior.listFails) throw new Error("offline");
        return { sessions: behavior.sessions ?? [SUMMARY] };
      }
      if (operation === "session/create") {
        if (behavior.createFails) throw Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" });
        return behavior.create ?? { session: { id: "dst" } };
      }
      if (operation === "session/open") {
        if (behavior.openFails) throw new Error("open failed");
        return { ok: true };
      }
      if (operation === "agent/prompt") return behavior.prompt ?? { accepted: true };
      throw new Error(`unexpected ${operation}`);
    },
  });
  return { runner, calls, control: () => control, operations: () => calls.map(call => call.operation), setTelemetry: value => { telemetry = value; } };
}

test("上限错误：新建会话、切过去并发送可核查的交接指令", async () => {
  const f = fixture();
  const result = await f.runner.run("src", { reason: "limit" });
  assert.equal(result.ok, true); assert.equal(result.sessionId, "dst"); assert.equal(result.opened, true);
  assert.deepEqual(f.operations(), ["session/list", "session/create", "session/open", "agent/prompt"]);
  const create = f.calls[1].args[0];
  assert.equal(create.projectPath, "E:\\work\\repo");
  assert.equal(create.providerId, "svc-uuid"); assert.equal(create.modelId, "gpt-6.1-sol");
  assert.match(create.title, /（继续）$/);
  // 主进程没有 in-flight 工具，继承权限会被宿主拒绝，不能传这个字段。
  assert.equal("inheritPermissionFromSessionId" in create, false);
  const prompt = f.calls[3].args[0];
  assert.equal(prompt.sessionId, "dst");
  assert.match(prompt.content, /src/);
  assert.match(prompt.content, /git status/);
  assert.doesNotMatch(prompt.content, /已完成全部/);
  assert.equal(f.control().handoff.sessionId, "dst");
  assert.equal(f.control().handoff.delivered, true);
  assert.equal(f.control().handoffLimitAt, 5000);
});

test("同一个上限错误只交接一次，新上限才允许再次兜底", async () => {
  const f = fixture();
  await f.runner.run("src", { reason: "limit" });
  const before = f.calls.length;
  const repeat = await f.runner.run("src", { reason: "limit" });
  assert.equal(repeat.code, "ALREADY_HANDED_OFF"); assert.equal(f.calls.length, before);
  f.setTelemetry({ sessionId: "src", limitExceeded: true, limitAt: 8000 });
  const next = await f.runner.run("src", { reason: "limit" });
  assert.equal(next.ok, true);
});

test("会话摘要不可用时什么都不创建，避免无项目上下文的新会话", async () => {
  const f = fixture({ listFails: true });
  const result = await f.runner.run("src");
  assert.equal(result.ok, false); assert.equal(result.code, "SESSION_SUMMARY_UNAVAILABLE");
  assert.deepEqual(f.operations(), ["session/list"]);
});

test("宿主未确认新会话时不发送交接指令", async () => {
  for (const create of [{}, { session: {} }, { session: { id: "" } }]) {
    const f = fixture({ create });
    const result = await f.runner.run("src");
    assert.equal(result.ok, false); assert.equal(result.code, "SESSION_CREATE_UNCONFIRMED");
    assert.equal(f.operations().includes("agent/prompt"), false);
  }
});

test("新建失败时不宣称成功，也不写交接记录", async () => {
  const f = fixture({ createFails: true });
  const result = await f.runner.run("src");
  assert.equal(result.ok, false); assert.equal(result.code, "PERMISSION_DENIED");
  assert.equal(f.control().handoff, undefined);
});

test("切换失败仍提交交接，因为新会话已在列表里", async () => {
  const f = fixture({ openFails: true });
  const result = await f.runner.run("src");
  assert.equal(result.ok, true); assert.equal(result.opened, false);
  assert.equal(f.control().handoff.opened, false);
});

test("宿主拒收交接指令时明确要求用户手动继续", async () => {
  const f = fixture({ prompt: { accepted: false } });
  const result = await f.runner.run("src");
  assert.equal(result.ok, false); assert.equal(result.code, "HANDOFF_PROMPT_REFUSED");
  assert.equal(f.control().handoff.delivered, false);
});

test("并发调用合并为一次交接", async () => {
  const f = fixture();
  const [a, b] = await Promise.all([f.runner.run("src"), f.runner.run("src")]);
  assert.equal(a, b);
  assert.equal(f.operations().filter(name => name === "session/create").length, 1);
});

test("交接文本按上限类型区分原因，且不含凭据或正文", () => {
  const limit = handoffText("s1", "limit");
  const context = handoffText("s1", "context");
  assert.match(limit, /轮次上限/); assert.match(context, /上下文超出/);
  for (const text of [limit, context]) {
    assert.match(text, /不要假设上一轮的结果/);
    assert.match(text, /已完成且验证过的部分不要重做/);
    assert.equal(/api[_ -]?key|bearer|token=/i.test(text), false);
  }
});
test("交接模式的新会话必须读回本次文件，不再盲目自查", () => {
  const text = handoffText("s1", "handoff", "fixture-id");
  assert.match(text, /不要在原会话里继续堆积上下文/);
  assert.match(text, /必须使用读取工具打开 HANDOFF\.md/);
  assert.match(text, /context-guard:fixture-id/);
  assert.doesNotMatch(text, /git status|如果项目根目录已有/);
  assert.match(handoffText("s1", "limit"), /HANDOFF\.md/);
  assert.equal(/api[_ -]?key|bearer|token=/i.test(text), false);
});

async function staged(t, behavior = {}) {
  const projectPath = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "context-guard-handoff-"));
  const file = join(projectPath, "HANDOFF.md");
  const calls = [];
  const row = { ...SUMMARY, projectPath };
  let control = {};
  let started;
  const preparing = new Promise(resolve => { started = resolve; });
  const complete = (turnId = "prep", reason = "completed", sessionId = "src") => runner.receiveTurnEnded({ sessionId, turnId, reason });
  const runner = createHandoffRunner({
    preparationTimeoutMs: behavior.timeout ?? 2000,
    readTelemetry: async () => ({}), readControl: async () => control,
    writeControl: async (_id, value) => { control = value; },
    invoke: async (operation, args) => {
      calls.push([operation, args[0]]);
      if (operation === "session/list") return { sessions: [row, { ...row, id: "other" }] };
      if (operation === "agent/getStatus") return { status: { isRunning: behavior.busy ?? false } };
      if (operation === "agent/prompt" && args[0].sessionId === "src") {
        started(args[0].content);
        if (behavior.early) {
          await writeFile(file, fixtureDocument(args[0].content));
          complete();
        }
        if (behavior.noAck) return new Promise(() => {});
        return behavior.ack ?? { accepted: true, turnId: "prep" };
      }
      if (operation === "session/create") {
        assert.match(await readFile(file, "utf8"), /下一步立刻执行/);
        return { session: { id: "dst" } };
      }
      if (operation === "agent/prompt" && args[0].sessionId === "dst") return { accepted: true };
      if (operation === "session/open") return {};
      assert.fail(`unexpected ${operation}`);
    },
  });
  t.after(async () => { runner.dispose(); await rm(projectPath, { recursive: true, force: true }); });
  return { runner, calls, complete, preparing, file, row, control: () => control,
    begin: options => runner.run("src", { reason: "handoff", ...options }), created: () => calls.filter(([name]) => name === "session/create") };
}

function fixtureDocument(prompt, { stale = false, partial = false } = {}) {
  const marker = stale ? "<!-- context-guard:old -->" : prompt.match(/^<!-- context-guard:.+ -->$/m)[0];
  const headings = preparationText("fixture").split("\n").filter(line => line.startsWith("## "));
  return [marker, "# 任务交接单", ...headings.map((line, i) => `${line}\n${partial && i === 3 ? "" : "- 继续验证本次修改"}\n`)].join("\r\n");
}

test("文件写入后仍等待对应的成功终态，再按同项目同模型启动续接", async t => {
  const f = await staged(t);
  const work = f.begin();
  const prompt = await f.preparing;
  assert.match(prompt, /使用写文件工具/);
  await writeFile(f.file, fixtureDocument(prompt));
  assert.equal(f.begin(), work, "同一原会话只运行一条交接链路");
  assert.equal((await f.runner.run("other", { reason: "handoff" })).code, "HANDOFF_FILE_BUSY");
  f.complete("other-turn"); f.complete("prep", "completed", "other");
  await setImmediate();
  assert.equal(f.created().length, 0);
  f.complete();
  assert.equal((await work).ok, true);
  assert.deepEqual(f.created()[0][1], { title: "修复插件（继续）", mode: "agent", projectPath: f.row.projectPath, providerId: f.row.providerId, modelId: f.row.modelId });
  const destination = f.calls.find(([name, arg]) => name === "agent/prompt" && arg.sessionId === "dst")[1];
  assert.ok(destination.content.includes(prompt.match(/^<!-- context-guard:.+ -->$/m)[0]));
  assert.equal(f.control().handoff.file, "HANDOFF.md");
});

test("已接收提示不等于已交接：文件缺失、旧标记和空章节都不会建会话", async t => {
  for (const testCase of ["missing", "stale", "partial"]) {
    const f = await staged(t);
    const work = f.begin();
    const prompt = await f.preparing;
    if (testCase !== "missing") await writeFile(f.file, fixtureDocument(prompt, { [testCase]: true }));
    f.complete();
    assert.equal((await work).code, "HANDOFF_FILE_UNVERIFIED", testCase);
    assert.equal(f.created().length, 0);
  }
});

test("拒绝、失败、超时、取消或规则改变均不创建新会话", async t => {
  for (const [behavior, end, expected] of [
    [{ ack: { accepted: false } }, null, "HANDOFF_PREPARATION_UNCONFIRMED"],
    [{}, "error", "HANDOFF_PREPARATION_FAILED"],
    [{}, "aborted", "HANDOFF_PREPARATION_FAILED"],
    [{ timeout: 30 }, null, "HANDOFF_PREPARATION_TIMEOUT"],
    [{ timeout: 30, noAck: true }, null, "HANDOFF_PREPARATION_TIMEOUT"],
    [{}, "disabled", "CANCELLED"],
    [{}, "disposed", "CANCELLED"],
  ]) {
    const f = await staged(t, behavior);
    let enabled = true;
    const work = f.begin({ canContinue: async () => enabled });
    await f.preparing;
    if (end === "disposed") f.runner.dispose();
    else if (end === "disabled") { enabled = false; f.complete(); }
    else if (end) f.complete("prep", end);
    assert.equal((await work).code, expected);
    f.complete();
    assert.equal(f.created().length, 0);
  }
});

test("先收到终态再收到提示回执也能正确交接", async t => {
  const f = await staged(t, { early: true });
  assert.equal((await f.begin()).ok, true);
  assert.equal(f.created().length, 1);
});

test("项目根目录未确认或 HANDOFF.md 指向多重硬链接时不发送准备提示", async t => {
  const f = await staged(t);
  const root = f.row.projectPath;
  f.row.projectPath = "relative";
  assert.equal((await f.begin()).code, "HANDOFF_PATH_UNAVAILABLE");
  f.row.projectPath = root;
  const other = join(root, "other.md");
  await writeFile(other, "保留", "utf8");
  await link(other, f.file);
  assert.equal((await f.begin()).code, "HANDOFF_PATH_UNAVAILABLE");
  assert.equal(await readFile(other, "utf8"), "保留");
  assert.equal(f.calls.some(([name]) => name === "agent/prompt" || name === "session/create"), false);
});
test("提供方会话 API 调用上限：写降级自查 HANDOFF.md 再续接，不再向原会话发准备回合", async t => {
  const projectPath = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "context-guard-degraded-"));
  const file = join(projectPath, "HANDOFF.md");
  const calls = []; let control = {};
  const row = { ...SUMMARY, projectPath };
  const runner = createHandoffRunner({
    now: () => 9000,
    readTelemetry: async () => ({ sessionId: "src", providerCallsExhausted: true, limitAt: 5000 }),
    readControl: async () => control, writeControl: async (_id, value) => { control = value; },
    invoke: async (operation, args) => {
      calls.push([operation, args[0]]);
      if (operation === "session/list") return { sessions: [row] };
      if (operation === "agent/getStatus") return { status: { isRunning: false } };
      if (operation === "session/create") return { session: { id: "dst" } };
      if (operation === "agent/prompt" && args[0].sessionId === "dst") return { accepted: true };
      if (operation === "session/open") return {};
      assert.fail(`unexpected ${operation}`);
    },
  });
  t.after(async () => { runner.dispose(); await rm(projectPath, { recursive: true, force: true }); });
  const result = await runner.run("src", { reason: "handoff" });
  assert.equal(result.ok, true); assert.equal(result.sessionId, "dst");
  assert.equal(calls.some(([name, arg]) => name === "agent/prompt" && arg.sessionId === "src"), false, "不再向耗尽额度的原会话发准备回合");
  const text = await readFile(file, "utf8");
  assert.match(text, /插件降级自查版/);
  assert.match(text, /## 1\. 任务目标与验收口径/);
  assert.match(text, /## 5\. 关键约束与已排雷事项/);
  assert.match(text, /src/);
  const marker = text.split(/\r?\n/, 1)[0];
  const prompt = calls.find(([name, arg]) => name === "agent/prompt" && arg.sessionId === "dst")[1];
  assert.ok(prompt.content.includes(marker));
  assert.match(prompt.content, /降级自查版/);
  assert.match(prompt.content, /调用次数上限/);
  assert.equal(control.handoff.file, "HANDOFF.md"); assert.equal(control.handoff.degraded, true);
  assert.match(result.message, /降级/);
});
test("交接文本的降级版说明未由原模型生成并仍要求先读 HANDOFF.md", () => {
  const text = handoffText("s1", "handoff", "fixture-id", { degraded: true });
  assert.match(text, /调用次数上限/); assert.match(text, /降级自查版/); assert.match(text, /必须使用读取工具打开 HANDOFF\.md/);
  assert.match(text, /context-guard:fixture-id/);
  assert.doesNotMatch(text, /插件已确认原会话完成交接准备/);
});