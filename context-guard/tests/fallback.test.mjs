import test from "node:test";
import assert from "node:assert/strict";
import { createHandoffRunner, handoffText } from "../fallback.cjs";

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
test("交接模式文本说明提供方拒绝无工具请求、别在原会话继续，并提示先读 HANDOFF.md", () => {
  const text = handoffText("s1", "handoff");
  assert.match(text, /拒绝无工具请求/);
  assert.match(text, /不要继续在原会话里发新任务/);
  assert.match(text, /HANDOFF\.md/);
  assert.match(handoffText("s1", "limit"), /HANDOFF\.md/);
  assert.equal(/api[_ -]?key|bearer|token=/i.test(text), false);
});