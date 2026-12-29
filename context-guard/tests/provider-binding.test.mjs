import test from "node:test";
import assert from "node:assert/strict";
import config from "../config.cjs";
import bindingApi from "../provider-binding.cjs";
import { registerGuard } from "../extension/core.mjs";
import backend from "../system-engine.cjs";
const { bindModel, bindingKey, matchingIssue, createBindingResolver } = bindingApi;
const SERVICE = "11111111-2222-4333-8444-555555555555";
const OTHER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const rawModel = { provider: "custom", id: "gpt-6.1-sol", api: "openai-responses" };
const rule = { ...config.DEFAULTS, enabled: true, sourceProvider: SERVICE, sourceModelId: rawModel.id, threshold: 98 };
function fixture({ count = 97, bindingProvider = SERVICE, useBinding = true } = {}) {
  let clock = 100000;
  let record = useBinding ? { sessionId: "session-a", providerId: bindingProvider, modelId: rawModel.id, observedAt: clock } : null;
  let telemetry = { schemaVersion: 2, sessionId: "session-a", requestSerial: count, checkpointSerial: 0, phase: "notMatched" };
  const hud = []; const requests = [];
  const ctx = { model: rawModel, sessionManager: { getSessionId: () => "session-a", getLeafId: () => null, getBranch: () => [] },
    modelRegistry: { find() {} }, getContextUsage: () => ({ tokens: 539685, contextWindow: 922000, percent: 59 }),
    compact: () => requests.push("pending"), isIdle: () => false, ui: { setStatus: (_id, text) => hud.push(text) } };
  const handlers = registerGuard({ on() {} }, { readSettings: () => rule, readState: () => telemetry,
    readBinding: () => record, publish: async value => { telemetry = value; }, now: () => clock });
  return { handlers, ctx, requests, hud, telemetry: () => telemetry,
    setBinding(value) { record = value; }, advance(ms) { clock += ms; }, now: () => clock };
}

test("复现 UUID 配置与 custom 运行标识差异，并由会话绑定精确修正", () => {
  assert.equal(config.matches(rawModel, rule), false);
  const model = bindModel(rawModel, "s", { sessionId: "s", providerId: SERVICE, modelId: rawModel.id, observedAt: 1000 }, 1000);
  assert.equal(config.matches(model, rule), true); assert.equal(model.provider, "custom");
  assert.equal(model.configuredProviderId, SERVICE);
});
test("真实故障形状：97/98 在下一请求同步提交压缩，不要求 custom 等于服务 UUID", async () => {
  const f = fixture();
  const reporting = f.handlers.turn_start({ turnIndex: 1 }, f.ctx);
  assert.equal(f.requests.length, 1); await reporting;
  assert.equal(f.telemetry().count, 98); assert.equal(f.telemetry().queued, true);
  assert.equal(f.telemetry().model.configuredProviderId, SERVICE);
  assert.match(f.hud.at(-1), /已请求压缩/); assert.doesNotMatch(f.hud.at(-1), /监测中/);
});
test("旧版已积累156轮的会话恢复后会请求压缩，不继续显示正常监测", async () => {
  const f = fixture({ count: 156 }); await f.handlers.agent_start({}, f.ctx);
  assert.equal(f.requests.length, 1); assert.equal(f.telemetry().phase, "queued");
  assert.equal(f.telemetry().count, 156);
});
test("session_turn_limit_exceeded 救援使用相同的供应商映射", async () => {
  const f = fixture({ count: 1 });
  await f.handlers.message_end({ message: { stopReason: "error", errorMessage: "session_turn_limit_exceeded" } }, f.ctx);
  assert.equal(f.telemetry().limitExceeded, true); assert.equal(f.requests.length, 1);
});
test("同模型同协议的其他服务不能借 custom 通配触发", async () => {
  const f = fixture({ count: 156, bindingProvider: OTHER });
  await f.handlers.turn_end({}, f.ctx);
  assert.equal(f.requests.length, 0); assert.equal(f.telemetry().phase, "notMatched");
  assert.match(f.hud.at(-1), /未匹配规则.*不会自动压缩/); assert.doesNotMatch(f.hud.at(-1), /监测中/);
});
test("没有身份与身份过期明确显示等待，不能伪装成监测中", async () => {
  for (const expired of [false, true]) {
    const f = fixture({ count: 156, useBinding: expired });
    if (expired) f.advance(15001);
    await f.handlers.turn_end({}, f.ctx);
    assert.equal(f.requests.length, 0); assert.equal(f.telemetry().phase, "waitingIdentity");
    assert.match(f.hud.at(-1), /等待供应商身份/); assert.doesNotMatch(f.hud.at(-1), /监测中/);
  }
});
test("其他会话、其他模型、未来时间和过期身份都被拒绝", () => {
  const valid = { sessionId: "s", providerId: SERVICE, modelId: rawModel.id, observedAt: 100000 };
  for (const patch of [{ sessionId: "other" }, { modelId: "other" }, { observedAt: 0 }, { observedAt: 200000 }]) {
    const model = bindModel(rawModel, "s", { ...valid, ...patch }, 100000);
    assert.equal(model.configuredProviderId, undefined); assert.equal(config.matches(model, rule), false);
  }
  assert.equal(bindModel(rawModel, "s", valid, 100000, 100001).configuredProviderId, undefined);
});
test("不沿用遥测里的旧 configuredProviderId；协议变化不影响匹配", () => {
  assert.equal(bindModel({ ...rawModel, configuredProviderId: SERVICE }, "s", null, 1000).configuredProviderId, undefined);
  const model = bindModel({ ...rawModel, api: "openai-codex-responses" }, "s", { sessionId: "s", providerId: SERVICE, modelId: rawModel.id, observedAt: 1000 }, 1000);
  assert.equal(config.matches(model, rule), true);
  assert.equal(matchingIssue(model, rule), null);
  // 服务供应商不同仍然拒绝，不能让 custom 变成跨供应商通配符。
  const other = bindModel({ ...rawModel, api: "openai-codex-responses" }, "s", { sessionId: "s", providerId: OTHER, modelId: rawModel.id, observedAt: 1000 }, 1000);
  assert.equal(config.matches(other, rule), false);
  assert.equal(matchingIssue(other, rule).phase, "notMatched");
});
test("模型切换后拒绝切换之前的身份采样，等待新绑定", async () => {
  const f = fixture({ count: 156 }); f.advance(1);
  await f.handlers.model_select({}, f.ctx); await f.handlers.turn_end({}, f.ctx);
  assert.equal(f.requests.length, 0); assert.equal(f.telemetry().phase, "waitingIdentity");
  f.setBinding({ sessionId: "session-a", providerId: SERVICE, modelId: rawModel.id, observedAt: f.now() });
  await f.handlers.turn_end({}, f.ctx); assert.equal(f.requests.length, 1);
});

test("宿主绑定解析只用 session/list 摘要，发布时丢弃标题、正文等额外字段", async () => {
  let written;
  const resolver = createBindingResolver({ getSettings: () => rule, now: () => 1000,
    invoke: async (operation, args) => { assert.equal(operation, "session/list"); assert.deepEqual(args, []);
      return { sessions: [{ id: "s", providerId: SERVICE, modelId: rawModel.id, title: "不应保存的标题", messages: ["不应保存的正文"] }] }; },
    writeBindings: async value => { written = value; } });
  await resolver.refresh();
  assert.equal(resolver.get("s").providerId, SERVICE);
  assert.equal(written.records[bindingKey("s")].providerId, SERVICE);
  assert.doesNotMatch(JSON.stringify(written), /标题|正文|messages/);
});
test("并发身份查询合并，并按4秒刷新，查询失败不能永久复用旧身份", async () => {
  let clock = 1000; let calls = 0; let fail = false;
  const resolver = createBindingResolver({ getSettings: () => rule, now: () => clock,
    invoke: async () => { calls++; if (fail) throw new Error("offline"); return { sessions: [{ id: "s", providerId: SERVICE, modelId: rawModel.id }] }; },
    writeBindings: async () => {} });
  await Promise.all([resolver.refresh(), resolver.refresh(), resolver.refresh()]);
  assert.equal(calls, 1); await resolver.refresh(); assert.equal(calls, 1);
  clock += 4001; await resolver.refresh(); assert.equal(calls, 2);
  fail = true; clock += 16000; await resolver.refresh();
  assert.equal(bindModel(rawModel, "s", resolver.get("s"), clock).configuredProviderId, undefined);
});
test("相同会话身份冲突时不任选一个服务，也不发布不可靠身份", async () => {
  let written;
  const resolver = createBindingResolver({ getSettings: () => rule, now: () => 1000,
    invoke: async () => ({ sessions: [{ id: "s", providerId: SERVICE, modelId: rawModel.id }, { id: "s", providerId: OTHER, modelId: rawModel.id }] }),
    writeBindings: async value => { written = value; } });
  await resolver.refresh(); assert.equal(resolver.get("s"), null);
  assert.equal(written.records[bindingKey("s")], undefined);
});
test("所有模型模式不需要供应商索引，查询不可用也不影响该模式", async () => {
  let calls = 0;
  const resolver = createBindingResolver({ getSettings: () => ({ ...config.DEFAULTS, enabled: true }),
    invoke: async () => { calls++; }, writeBindings: async () => { assert.fail("不应发布"); } });
  await resolver.refresh(); assert.equal(calls, 0); assert.equal(config.systemMatches(rawModel, { ...config.DEFAULTS, enabled: true }), true);
});
test("忙碌会话的后端状态也必须先反映不匹配或身份未知", async () => {
  for (const providerId of [OTHER, null]) {
    const model = bindModel(rawModel, "s", providerId ? { sessionId: "s", providerId, modelId: rawModel.id, observedAt: 1000 } : null, 1000);
    const engine = backend.createSystemEngine({ getSettings: async () => rule,
      readTelemetry: async () => ({ schemaVersion: 2, runtimeVersion: config.RUNTIME_VERSION, compressionMode: "system", sessionId: "s", model, requestSerial: 156, checkpointSerial: 0 }),
      readControl: async () => ({}), writeControl: async () => {}, getCapabilities: async () => ({ available: true }),
      invoke: async () => ({ status: { isRunning: true } }), now: () => 1000 });
    const status = await engine.snapshot("s");
    assert.equal(status.phase, providerId ? "notMatched" : "waitingIdentity"); assert.equal(status.running, true);
  }
});

test("多主模型规则会发布列表中每个模型的身份，列表外的模型不参与", async () => {
  let written;
  const rule = { ...config.DEFAULTS, enabled: true, sourceModels: `${SERVICE}::${rawModel.id}\n${OTHER}::other-model` };
  const resolver = createBindingResolver({ getSettings: () => rule, now: () => 1000,
    invoke: async () => ({ sessions: [
      { id: "s1", providerId: SERVICE, modelId: rawModel.id },
      { id: "s2", providerId: OTHER, modelId: "other-model" },
      { id: "s3", providerId: SERVICE, modelId: "unrelated" }] }),
    writeBindings: async value => { written = value; } });
  await resolver.refresh();
  assert.equal(written.records[bindingKey("s1")].providerId, SERVICE);
  assert.equal(written.records[bindingKey("s2")].providerId, OTHER);
  assert.equal(written.records[bindingKey("s3")], undefined);
  assert.equal(config.matches(bindModel(rawModel, "s1", resolver.get("s1"), 1000), rule), true);
  const other = { provider: "custom", id: "other-model", api: "openai-responses" };
  assert.equal(config.matches(bindModel(other, "s2", resolver.get("s2"), 1000), rule), true);
  // 列表里没有的模型 ID 仍然明确报未匹配，而不是“所有模型”。
  assert.equal(matchingIssue({ provider: "custom", id: "unrelated" }, rule).phase, "notMatched");
  assert.equal(matchingIssue(bindModel(rawModel, "s1", resolver.get("s1"), 1000), rule), null);
});
test("只配置交接模式模型时也会发布身份，用来区分 handoff 与其他服务同名模型", async () => {
  let written;
  const rule = { ...config.DEFAULTS, enabled: true, handoffModels: `${SERVICE}::${rawModel.id}` };
  const resolver = createBindingResolver({ getSettings: () => rule, now: () => 1000,
    invoke: async () => ({ sessions: [
      { id: "s1", providerId: SERVICE, modelId: rawModel.id },
      { id: "s2", providerId: OTHER, modelId: rawModel.id }] }),
    writeBindings: async value => { written = value; } });
  await resolver.refresh();
  assert.equal(written.records[bindingKey("s1")].providerId, SERVICE);
  assert.equal(written.records[bindingKey("s2")].providerId, OTHER);
  assert.equal(config.handoffMode(bindModel(rawModel, "s1", resolver.get("s1"), 1000), rule), "handoff");
  assert.equal(config.handoffMode(bindModel(rawModel, "s2", resolver.get("s2"), 1000), rule), "none");
});
