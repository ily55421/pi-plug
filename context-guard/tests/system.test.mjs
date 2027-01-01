import test from "node:test";
import assert from "node:assert/strict";
import config from "../config.cjs";
import backend from "../system-engine.cjs";
import { registerGuard } from "../extension/core.mjs";
import { limitError, apiCallLimitError } from "../extension/system.mjs";
const { createSystemEngine, countOf } = backend;
function fixture(patch = {}) {
  let settings = { ...config.DEFAULTS, enabled: true, threshold: 2, ...patch };
  let telemetry = {}; let control = {}; let context = null; let clock = 1000;
  const calls = []; const queued = []; const hud = []; const reports = [];
  const behavior = { busy: false, fail: null, accepted: true, beforeStore: null, gate: null, capabilities: true };
  const model = { provider: "source", id: "exact", api: "openai-responses" };
  const ctx = { model, sessionManager: { getSessionId: () => "s", getBranch: () => [], getLeafId: () => null }, modelRegistry: { find() {} },
    compact: (...args) => { queued.push(args); }, getContextUsage: () => context, ui: { setStatus: (...args) => hud.push(args) }, isIdle: () => false, hasPendingMessages: () => false };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => telemetry, readControl: () => control,
    publish: async value => { telemetry = value; reports.push(value); }, now: () => ++clock });
  const engine = createSystemEngine({ getSettings: async () => settings, readTelemetry: async () => telemetry, readControl: async () => control,
    writeControl: async (_id, value) => { control = value; behavior.beforeStore?.(value); },
    getCapabilities: async () => ({ available: behavior.capabilities }), delay: async () => {}, now: () => ++clock,
    invoke: async (operation, args) => {
      calls.push({ operation, args });
      if (operation === "agent/getStatus") return { status: { isRunning: behavior.busy } };
      assert.equal(operation, "agent/compact"); assert.deepEqual(args, [{ sessionId: "s" }]);
      if (behavior.fail) throw behavior.fail;
      if (behavior.gate) return behavior.gate();
      return { accepted: behavior.accepted };
    },
  });
  return { handlers, engine, ctx, calls, queued, hud, reports, behavior,
    settings: () => settings, change: patch => { settings = { ...settings, ...patch }; },
    telemetry: () => telemetry, setTelemetry: value => { telemetry = value; }, setContextUsage: value => { context = value; }, control: () => control, advance: ms => { clock += ms; },
    turn: async index => handlers.turn_start({ turnIndex: index, timestamp: index }, ctx),
    ended: (id, reason = "completed") => engine.onTurnEnded({ sessionId: "s", turnId: id, reason }),
  };
}
const compacts = f => f.calls.filter(call => call.operation === "agent/compact");

test("普通桌面系统模式可运行，不再显示宿主不支持", async () => {
  const f = fixture(); await f.handlers.session_start({}, f.ctx);
  assert.equal(f.reports.at(-1).capability, "system"); assert.equal(f.reports.at(-1).phase, "ready");
  assert.equal(f.hud.some(args => args[1]?.includes("宿主不支持")), false);
  assert.equal((await f.engine.snapshot("s")).systemAvailable, true);
});
test("普通桌面达到阈值先请求模型边界压缩，空闲后官方 probe 可补执行", async () => {
  const f = fixture(); await f.turn(1); await f.turn(2);
  assert.equal(f.queued.length, 1);
  assert.equal(f.telemetry().requestSerial, 2);
  const result = await f.engine.probe("s");
  assert.equal(result.ok, true); assert.equal(compacts(f).length, 1);
  await f.handlers.session_compact({}, f.ctx);
  assert.equal(f.telemetry().count, 0); assert.equal(f.telemetry().countExact, true);
  await f.turn(3); assert.equal(f.telemetry().count, 1);
});
test("宿主上下文占用率达到阈值时，主动巡检触发官方压缩", async () => {
  const f = fixture({ threshold: 98, contextThreshold: 80 });
  f.setContextUsage({ tokens: 800, contextWindow: 1000, percent: 80 });
  await f.turn(1); await f.handlers.turn_end({ turnIndex: 1 }, f.ctx);
  assert.equal(f.telemetry().contextUsage.percent, 80);
  const result = await f.engine.probe("s");
  assert.equal(result.ok, true); assert.equal(compacts(f).length, 1);
});

test("上下文占用阈值跨模型自动触发，轮次条件仍可按指定模型限制", async () => {
  const f = fixture({ threshold: 98, contextThreshold: 80, sourceProvider: "selected", sourceModelId: "selected/model" });
  f.setContextUsage({ tokens: 850, contextWindow: 1000, percent: 85 });
  await f.turn(1);
  assert.equal(f.queued.length, 1, "扩展请求边界应无视所选主模型过滤器应用占用率规则");
  assert.equal(f.telemetry().phase, "queued");
  const result = await f.engine.probe("s");
  assert.equal(result.ok, true, "桌面空闲补偿也应对当前其他模型压缩");
  assert.equal(compacts(f).length, 1);
});
test("单轮任务无下一模型轮次时，由官方 agent/compact 补执行并重建基线", async () => {
  const f = fixture(); await f.turn(1); await f.turn(2);
  const result = await f.ended("t1"); assert.equal(result.ok, true);
  assert.equal(compacts(f).length, 1); assert.equal(countOf(f.telemetry(), f.control()), 0);
  await f.ended("t1"); await f.ended("t2"); assert.equal(compacts(f).length, 1);
  assert.ok(!f.calls.some(call => /abort|prompt|configure/.test(call.operation)));
  assert.equal(f.ctx.model.id, "exact");
});
test("先在工具循环完成了系统压缩时，不再于宿主结束事件重复执行", async () => {
  const f = fixture(); await f.turn(1); await f.turn(2); await f.handlers.session_compact({}, f.ctx);
  await f.ended("done"); assert.equal(compacts(f).length, 0);
});
test("100轮上限明确识别，任意服务错误或普通文本不会误触发", async () => {
  const f = fixture(); await f.turn(1);
  const error = { stopReason: "error", errorMessage: 'custom API error (400): {"code":"session_turn_limit_exceeded","message":"This conversation has reached 100 model turns."}' };
  assert.equal(limitError(error), true); assert.equal(limitError({ stopReason: "stop", content: [{ type: "text", text: error.errorMessage }] }), false);
  assert.equal(limitError({ stopReason: "error", errorMessage: "HTTP 503" }), false);
  await f.handlers.message_end({ message: error }, f.ctx);
  assert.equal(f.telemetry().limitExceeded, true); assert.equal("errorMessage" in f.telemetry(), false);
  const result = await f.ended("limit", "error"); assert.equal(result.ok, true); assert.equal(compacts(f).length, 1);
  const unrelated = fixture(); await unrelated.turn(1); await unrelated.turn(2);
  await unrelated.ended("503", "error"); assert.equal(compacts(unrelated).length, 0);
});
test("上限恢复开关关闭或用户取消时不自动压缩", async () => {
  for (const patch of [{ rescueOnLimit: false }, { enabled: false }]) {
    const f = fixture(patch); await f.turn(1);
    await f.handlers.message_end({ message: { stopReason: "error", errorMessage: "session_turn_limit_exceeded" } }, f.ctx);
    await f.ended("error", "error"); assert.equal(compacts(f).length, 0);
  }
  const f = fixture(); await f.turn(1); await f.turn(2); await f.ended("cancel", "aborted"); assert.equal(compacts(f).length, 0);
});
test("主动巡检发现配置已关闭或切换模式时不调用压缩", async () => {
  for (const patch of [{ enabled: false }, { compressionMode: "dedicated" }]) {
    const f = fixture(); await f.turn(1); await f.turn(2); f.change(patch);
    assert.equal(await f.engine.probe("s"), undefined);
    await f.ended("off"); assert.equal(compacts(f).length, 0);
  }
});
test("自动调度落盘期间关闭开关，官方命令不被调用", async () => {
  const f = fixture(); await f.turn(1); await f.turn(2);
  f.behavior.beforeStore = state => { if (state.phase === "compacting") f.change({ enabled: false }); };
  const result = await f.ended("race"); assert.equal(result.code, "CANCELLED"); assert.equal(compacts(f).length, 0);
});
test("忙碌时不终止任务，下一次空闲结束可重试", async () => {
  const f = fixture(); await f.turn(1); await f.turn(2); f.behavior.busy = true;
  assert.equal((await f.ended("busy")).code, "AGENT_BUSY"); assert.equal(compacts(f).length, 0);
  f.behavior.busy = false; assert.equal((await f.ended("idle")).ok, true); assert.equal(compacts(f).length, 1);
});
test("系统失败不清零、不循环重试；用户显式手动重试可恢复", async () => {
  const f = fixture(); await f.turn(1); await f.turn(2);
  f.behavior.fail = new Error("包含私密信息的供应商错误");
  assert.equal((await f.ended("fail")).ok, false); assert.equal(countOf(f.telemetry(), f.control()), 2);
  await f.ended("again"); assert.equal(compacts(f).length, 1);
  assert.equal(JSON.stringify(f.control()).includes("私密信息"), false);
  f.behavior.fail = null; assert.equal((await f.engine.compact("s", { manual: true })).ok, true);
  assert.equal(countOf(f.telemetry(), f.control()), 0);
});
test("关闭自动规则仍可手动压缩，结果未确认不能宣称成功", async () => {
  const f = fixture({ enabled: false });
  assert.equal((await f.engine.compact("s", { manual: true })).ok, true);
  const unconfirmed = fixture(); await unconfirmed.turn(1); unconfirmed.behavior.accepted = false;
  const result = await unconfirmed.engine.compact("s", { manual: true });
  assert.equal(result.ok, false); assert.equal(unconfirmed.control().lastCompactAt, undefined);
});
test("同一会话并发点击只发送一次系统命令", async () => {
  const f = fixture(); let release;
  f.behavior.gate = () => new Promise(resolve => { release = resolve; });
  const first = f.engine.compact("s", { manual: true });
  for (let i = 0; i < 10 && !release; i++) await new Promise(setImmediate);
  assert.equal(typeof release, "function");
  assert.equal((await f.engine.compact("s", { manual: true })).code, "AGENT_BUSY");
  release({ accepted: true }); assert.equal((await first).ok, true); assert.equal(compacts(f).length, 1);
});
test("旧版或过时遥测不再被当作当前 ready/success", async () => {
  const f = fixture({ enabled: false });
  f.setTelemetry({ sessionId: "s", phase: "ready", updatedAt: 1, count: 80 });
  const status = await f.engine.snapshot("s"); assert.equal(status.phase, "disabled"); assert.equal(status.count, null);
});
test("从磁盘恢复观察序号时不宣称覆盖了离线期间的请求", async () => {
  const reports = [];
  const handlers = registerGuard({ on() {} }, { readSettings: () => ({ ...config.DEFAULTS }),
    readState: () => ({ schemaVersion: 2, sessionId: "reload", requestSerial: 20, checkpointSerial: 10, countExact: true }),
    publish: async value => reports.push(value) });
  await handlers.session_start({}, { model: {}, sessionManager: { getSessionId: () => "reload" }, ui: {} });
  assert.equal(reports.at(-1).count, 10); assert.equal(reports.at(-1).countExact, false);
});

test("长工具循环保持 busy 时已请求压缩，不等待整轮 agent_settled", async () => {
  const f = fixture(); f.behavior.busy = true;
  await f.handlers.agent_start({}, f.ctx); await f.turn(0); await f.turn(1);
  assert.equal(f.queued.length, 1); assert.equal(f.telemetry().queued, true);
  assert.equal((await f.engine.snapshot("s")).phase, "queued");
  assert.equal((await f.engine.probe("s")).code, "AGENT_BUSY");
  assert.equal(compacts(f).length, 0);
  await f.handlers.session_compact({}, f.ctx);
  assert.equal(f.telemetry().count, 0); assert.equal(f.telemetry().queued, false);
  f.behavior.busy = false; await f.ended("finished");
  assert.equal(compacts(f).length, 0);
});
test("每个用户任务的 turnIndex 重新从0开始仍累计，任务内重复事件去重", async () => {
  const f = fixture({ threshold: 98 });
  for (let i = 0; i < 3; i++) {
    await f.handlers.agent_start({}, f.ctx); await f.turn(0); await f.turn(0);
    await f.handlers.agent_settled({}, f.ctx);
  }
  assert.equal(f.telemetry().count, 3);
});
test("大型工具结果达到上下文阈值即排队，且排队请求不重复", async () => {
  const f = fixture({ threshold: 98 });
  await f.turn(0); f.setContextUsage({ tokens: 850, contextWindow: 1000 });
  await f.handlers.tool_result({}, f.ctx); await f.handlers.turn_end({}, f.ctx);
  await f.handlers.message_end({ message: { role: "toolResult" } }, f.ctx);
  assert.equal(f.queued.length, 1); assert.equal(f.telemetry().contextUsage.percent, 85);
});
test("压缩确认后不把旧高占用再次发布；下一模型请求采样新值", async () => {
  const f = fixture({ threshold: 98 });
  f.setContextUsage({ tokens: 900, contextWindow: 1000 }); await f.turn(0);
  await f.handlers.session_compact({}, f.ctx); await f.handlers.agent_end({}, f.ctx);
  await f.handlers.agent_settled({}, f.ctx);
  assert.equal(f.telemetry().contextUsage, null); assert.equal(f.queued.length, 1);
  assert.equal(await f.engine.probe("s"), undefined);
  f.setContextUsage({ tokens: 200, contextWindow: 1000 }); await f.turn(1);
  assert.equal(f.telemetry().contextUsage.percent, 20); assert.equal(f.queued.length, 1);
});
test("状态文件重新发布不应让压缩前的占用读数变新", async () => {
  const f = fixture({ threshold: 98 });
  f.setTelemetry({ schemaVersion: 2, sessionId: "s", requestSerial: 0, checkpointSerial: 0,
    contextUsage: { percent: 90 }, contextObservedAt: 10, updatedAt: 100, lastCompactAt: 50 });
  assert.equal(await f.engine.probe("s"), undefined); assert.equal(compacts(f).length, 0);
});
test("旧扩展仍在写 unsupported 时明确提示重启，不宣称监测已生效", async () => {
  const f = fixture();
  f.setTelemetry({ schemaVersion: 2, sessionId: "s", capability: "unsupported", phase: "unsupported" });
  const result = await f.engine.snapshot("s");
  assert.equal(result.phase, "reloadRequired"); assert.equal(result.extensionCurrent, false);
  assert.match(result.message, /重启/); assert.equal(result.systemAvailable, true);
});
test("扩展压缩失败冷却后有限重试，连续失败三次后停止", async () => {
  const f = fixture(); await f.turn(0); await f.turn(1);
  for (let failure = 1; failure <= 3; failure++) {
    await f.handlers.session_compact_failed({}, f.ctx);
    await f.handlers.turn_end({}, f.ctx); assert.equal(f.queued.length, failure);
    f.advance(60000); await f.handlers.turn_end({}, f.ctx);
    assert.equal(f.queued.length, failure < 3 ? failure + 1 : 3);
  }
  assert.equal(f.telemetry().count, 2);
});
test("明确网络错误的系统兜底压缩冷却后恢复，结果未知不自动重试", async () => {
  const f = fixture(); await f.turn(0); await f.turn(1);
  f.behavior.fail = Object.assign(new Error("network unavailable"), { code: "ECONNRESET" });
  assert.equal((await f.engine.probe("s")).code, "TRANSIENT_FAILURE");
  assert.equal((await f.engine.probe("s")).code, "COOLDOWN");
  f.advance(20000); f.behavior.fail = null;
  assert.equal((await f.engine.probe("s")).ok, true);
  const unknown = fixture(); await unknown.turn(0); await unknown.turn(1);
  unknown.behavior.fail = Object.assign(new Error("timeout"), { code: "TIMEOUT" });
  assert.equal((await unknown.engine.probe("s")).code, "RESULT_UNKNOWN");
  unknown.advance(3600000); assert.equal((await unknown.engine.probe("s")).code, "COOLDOWN");
  assert.equal(compacts(unknown).length, 1);
});
test("上下文超长错误与轮次上限都可识别，普通500错误不误判", () => {
  for (const errorMessage of ["context_length_exceeded", "context_window_exceeded", "maximum context length is 1000", "prompt is too long"]) {
    assert.equal(limitError({ stopReason: "error", errorMessage }), true);
  }
  assert.equal(limitError({ stopReason: "error", errorMessage: "HTTP 500" }), false);
});

test("desktop.control 不可用时保留扩展边界监测，不误判整插件不支持", async () => {
  const f = fixture(); f.behavior.capabilities = false;
  await f.turn(0); await f.turn(1);
  const status = await f.engine.snapshot("s");
  assert.equal(status.systemAvailable, false); assert.equal(status.capability, "boundary");
  assert.equal(status.phase, "queued"); assert.equal(f.queued.length, 1);
});
test("Native SDK 即使没有专用摘要 complete 方法，忙碌时也不启动 compact", async () => {
  const f = fixture(); f.ctx.sessionManager.getSessionFile = () => "native-session.jsonl";
  await f.turn(0); await f.turn(1); assert.equal(f.queued.length, 0);
  f.ctx.isIdle = () => true; f.ctx.hasPendingMessages = () => true;
  await f.handlers.agent_settled({}, f.ctx); assert.equal(f.queued.length, 0);
  f.ctx.hasPendingMessages = () => false;
  await f.handlers.agent_settled({}, f.ctx); assert.equal(f.queued.length, 1);
});

test("宿主不等待 turn_end 时，必须在异步状态落盘前同步提交 compact", async () => {
  let release; let requested = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 2 };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings,
    readState: () => ({ schemaVersion: 2, sessionId: "sync", requestSerial: 2, checkpointSerial: 0 }), publish: () => gate });
  const ctx = { model: {}, sessionManager: { getSessionId: () => "sync", getBranch: () => [], getLeafId: () => null },
    compact: () => { requested++; }, getContextUsage: () => null, isIdle: () => false };
  const reporting = handlers.turn_end({}, ctx);
  assert.equal(requested, 1); release(); await reporting;
});

test("达到上限且压缩失败才新建继续会话，压缩成功、忙碌或关闭开关都不兜底", async () => {
  const run = async ({ accepted, busy = false, fallback = true }) => {
    const handoffs = [];
    let control = {};
    const telemetry = { schemaVersion: 2, runtimeVersion: config.RUNTIME_VERSION, compressionMode: "system", sessionId: "s",
      model: { provider: "source", id: "exact", api: "openai-responses" }, requestSerial: 5, checkpointSerial: 0,
      limitExceeded: true, limitAt: 100 };
    const engine = createSystemEngine({
      getSettings: async () => ({ ...config.DEFAULTS, enabled: true, threshold: 90, newSessionFallback: fallback }),
      readTelemetry: async () => telemetry, readControl: async () => control,
      writeControl: async (_id, value) => { control = value; },
      getCapabilities: async () => ({ available: true }), delay: async () => {}, now: () => 1000,
      handoff: { run: async (id, options) => { handoffs.push([id, options]); return { ok: true, sessionId: "dst", message: "已新建继续会话。" }; } },
      invoke: async operation => {
        if (operation === "agent/getStatus") return { status: { isRunning: busy } };
        if (!accepted) throw Object.assign(new Error("failed"), { code: "COMPACTION_FAILED" });
        return { accepted: true };
      },
    });
    const result = await engine.onTurnEnded({ sessionId: "s", turnId: `t${Math.random()}`, reason: "error" });
    return { result, handoffs };
  };
  const failed = await run({ accepted: false });
  assert.equal(failed.handoffs.length, 1); assert.equal(failed.result.code, "HANDOFF_STARTED");
  const succeeded = await run({ accepted: true });
  assert.equal(succeeded.handoffs.length, 0);
  const busy = await run({ accepted: false, busy: true });
  assert.equal(busy.handoffs.length, 0); assert.equal(busy.result.code, "AGENT_BUSY");
  const disabled = await run({ accepted: false, fallback: false });
  assert.equal(disabled.handoffs.length, 0);
});

test("协议标识与配置不同仍然触发压缩，复现本轮真实故障", async () => {
  const requests = [];
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 90,
    sourceProvider: "71b15feb-c546-4206-8844-e5b38c7ee3ce", sourceModelId: "gpt-6.1-sol", sourceApi: "openai-codex-responses" };
  const handlers = registerGuard({ on() {} }, {
    readSettings: () => settings,
    readState: () => ({ schemaVersion: 2, sessionId: "real", requestSerial: 103, checkpointSerial: 0 }),
    readBinding: () => ({ sessionId: "real", providerId: "71b15feb-c546-4206-8844-e5b38c7ee3ce", modelId: "gpt-6.1-sol", observedAt: Date.now() }),
    publish: async () => {},
  });
  const ctx = { model: { provider: "custom", id: "gpt-6.1-sol", api: "openai-responses" },
    sessionManager: { getSessionId: () => "real", getBranch: () => [], getLeafId: () => null },
    modelRegistry: { find() {} }, getContextUsage: () => ({ percent: 22 }),
    compact: () => requests.push("compact"), isIdle: () => false, ui: { setStatus() {} } };
  await handlers.turn_start({ turnIndex: 0 }, ctx);
  assert.equal(requests.length, 1);
  await handlers.turn_start({ turnIndex: 1 }, ctx);
  assert.equal(requests.length, 1, "排队后不应重复请求压缩");
});

// ---- 交接模式：提供方拒绝无工具摘要请求（如 pirten 的 gpt-6.3-astra / gpt-6.2-sol），禁止摘要压缩只做阈值交接 ----
const HANDOFF_SERVICE = "20e9aa9c-b9d1-4988-a1ac-96131b0eed13";
const HANDOFF_MODEL = "gpt-6.3-astra";
const HANDOFF_RULE = `${HANDOFF_SERVICE}::${HANDOFF_MODEL}`;
function handoffModel(patch = {}) {
  return { provider: "custom", id: HANDOFF_MODEL, api: "openai-responses", configuredProviderId: HANDOFF_SERVICE, ...patch };
}
function handoffFixture(patch = {}) {
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 2, sourceModels: HANDOFF_RULE, handoffModels: HANDOFF_RULE, ...patch };
  let telemetry = { schemaVersion: 2, runtimeVersion: config.RUNTIME_VERSION, compressionMode: "system", sessionId: "hs",
    model: handoffModel(), requestSerial: 0, checkpointSerial: 0, contextUsage: null, contextObservedAt: 0 };
  let control = {}; let clock = 1000;
  const calls = []; const handoffs = []; const compacts = [];
  const behavior = { busy: false, outcome: { ok: true, sessionId: "dst", opened: true, message: "已新建继续会话并发送交接指令；原会话保留，可随时查看。" } };
  const engine = createSystemEngine({
    getSettings: async () => settings,
    readTelemetry: async () => telemetry,
    readControl: async () => control,
    writeControl: async (_id, value) => { control = value; },
    getCapabilities: async () => ({ available: true }), delay: async () => {}, now: () => ++clock,
    handoff: { run: async (id, options) => { handoffs.push([id, options]); return behavior.outcome; } },
    invoke: async (operation, args) => {
      calls.push({ operation, args });
      if (operation === "agent/getStatus") return { status: { isRunning: behavior.busy } };
      if (operation === "agent/compact") { compacts.push(args); return { accepted: true }; }
      throw new Error(`unexpected ${operation}`);
    },
  });
  return { engine, calls, handoffs, compacts, behavior, settings: () => settings,
    setTelemetry: value => { telemetry = { ...telemetry, ...value }; }, telemetry: () => telemetry, control: () => control,
    advance: ms => { clock += ms; } };
}
test("交接模式达轮次阈值：不调用宿主压缩，空闲后只交接一次并重建基线", async () => {
  const f = handoffFixture();
  f.setTelemetry({ requestSerial: 2 });
  const result = await f.engine.probe("hs");
  assert.equal(result.code, "HANDOFF_STARTED"); assert.equal(result.ok, true);
  assert.equal(f.compacts.length, 0, "交接模式绝不调用 agent/compact");
  assert.equal(f.calls.some(call => call.operation === "agent/compact"), false);
  assert.equal(f.handoffs.length, 1); assert.equal(f.handoffs[0][1].reason, "handoff");
  assert.equal(await f.handoffs[0][1].canContinue({ providerId: HANDOFF_SERVICE, modelId: HANDOFF_MODEL }), true);
  assert.equal(await f.handoffs[0][1].canContinue({ providerId: "other", modelId: HANDOFF_MODEL }), false);
  assert.equal(countOf(f.telemetry(), f.control()), 0); assert.equal(f.control().baseSerial, 2);
  assert.ok(Number.isFinite(f.control().handoffAt));
  const status = await f.engine.snapshot("hs");
  assert.equal(status.handoffMode, true); assert.equal(status.phase, "handedOff");
  assert.match(status.message, /dst/);
  // 原会话继续发布事件（计数未涨、占用率采样没更新）不会重复新建会话。
  assert.equal(await f.engine.probe("hs"), undefined);
  await f.engine.onTurnEnded({ sessionId: "hs", turnId: "after", reason: "completed" });
  assert.equal(f.handoffs.length, 1);
});
test("交接模式上下文占用率触发与滞回：交接后需再涨 5% 才再次交接到期", async () => {
  const f = handoffFixture({ threshold: 98 });
  f.setTelemetry({ requestSerial: 1, contextUsage: { tokens: 82, contextWindow: 100, percent: 82 }, contextObservedAt: 10 ** 9 });
  const first = await f.engine.probe("hs");
  assert.equal(first.code, "HANDOFF_STARTED"); assert.equal(f.compacts.length, 0);
  assert.equal(f.control().handoffPercent, 82);
  f.setTelemetry({ contextUsage: { tokens: 84, contextWindow: 100, percent: 84 }, contextObservedAt: 10 ** 9 + 10 });
  assert.equal(await f.engine.probe("hs"), undefined, "只涨 2% 不应重复交接");
  f.setTelemetry({ contextUsage: { tokens: 88, contextWindow: 100, percent: 88 }, contextObservedAt: 10 ** 9 + 20 });
  assert.equal((await f.engine.probe("hs")).code, "HANDOFF_STARTED");
  assert.equal(f.handoffs.length, 2);
});
test("交接模式忙碌延后、手动压缩拒绝、兜底关闭不新建", async () => {
  const busy = handoffFixture(); busy.setTelemetry({ requestSerial: 2 }); busy.behavior.busy = true;
  assert.equal((await busy.engine.probe("hs")).code, "AGENT_BUSY");
  assert.equal(busy.handoffs.length, 0); assert.equal(busy.compacts.length, 0);
  busy.behavior.busy = false; assert.equal((await busy.engine.probe("hs")).code, "HANDOFF_STARTED");
  const manual = handoffFixture(); manual.setTelemetry({ requestSerial: 2 });
  const refused = await manual.engine.compact("hs", { manual: true });
  assert.equal(refused.code, "HANDOFF_ONLY"); assert.equal(manual.handoffs.length, 0); assert.equal(manual.compacts.length, 0);
  const disabled = handoffFixture({ newSessionFallback: false }); disabled.setTelemetry({ requestSerial: 2 });
  assert.equal((await disabled.engine.probe("hs")).code, "HANDOFF_DISABLED");
  assert.equal(disabled.handoffs.length, 0); assert.equal(disabled.compacts.length, 0);
  const status = await disabled.engine.snapshot("hs");
  assert.equal(status.phase, "handoffBlocked"); assert.equal(status.handoffAvailable, false);
});
test("交接失败进入冷却并有限重试，身份待核对时既不压缩也不误判普通模型", async () => {
  const failing = handoffFixture(); failing.setTelemetry({ requestSerial: 2 });
  failing.behavior.outcome = { ok: false, code: "SESSION_SUMMARY_UNAVAILABLE", message: "无法读取会话摘要，未新建会话。" };
  assert.equal((await failing.engine.probe("hs")).code, "SESSION_SUMMARY_UNAVAILABLE");
  assert.equal((await failing.engine.snapshot("hs")).phase, "cooldown");
  assert.equal((await failing.engine.probe("hs")).code, "COOLDOWN");
  failing.behavior.outcome = { ok: true, sessionId: "dst", message: "已新建继续会话。" };
  failing.advance(20000);
  assert.equal((await failing.engine.probe("hs")).code, "HANDOFF_STARTED");
  assert.equal(failing.compacts.length, 0);
  // 供应商身份尚未绑定时，达到阈值也不能压缩或交接。
  const pending = handoffFixture({ threshold: 98 });
  pending.setTelemetry({ requestSerial: 1, contextUsage: { percent: 30 }, contextObservedAt: 10 ** 9, model: { provider: "custom", id: HANDOFF_MODEL, api: "openai-responses" } });
  assert.equal(await pending.engine.probe("hs"), undefined);
  const waiting = await pending.engine.snapshot("hs");
  assert.equal(waiting.phase, "waitingIdentity"); assert.equal(waiting.handoffMode, true);
  pending.setTelemetry({ contextUsage: { tokens: 85, contextWindow: 100, percent: 85 }, contextObservedAt: 10 ** 9 + 10 });
  assert.equal((await pending.engine.probe("hs")).code, "MODEL_UNCONFIRMED");
  assert.equal(pending.compacts.length, 0); assert.equal(pending.handoffs.length, 0);
});
test("交接模型仅因硬上限触发时也必须走文件准备，不走普通兜底", async () => {
  const f = handoffFixture({ threshold: 98 });
  f.setTelemetry({ limitExceeded: true, limitAt: 5000 });
  assert.equal((await f.engine.probe("hs")).code, "HANDOFF_STARTED");
  assert.equal(f.handoffs[0][1].reason, "handoff");
  assert.equal(f.compacts.length, 0);
});
test("交接模式扩展：绝不请求 ctx.compact，宿主自行发起的摘要被取消，交接后重建计数", async () => {
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 2, handoffModels: HANDOFF_RULE };
  let telemetry = {}; let control = {}; let clock = 1000; const compacts = []; const statuses = [];
  const ctx = { model: { provider: "custom", id: HANDOFF_MODEL, api: "openai-responses" },
    sessionManager: { getSessionId: () => "handoff-s", getBranch: () => [], getLeafId: () => null },
    modelRegistry: { find() {} }, getContextUsage: () => ({ percent: 10 }), compact: () => compacts.push("compact"),
    isIdle: () => false, hasPendingMessages: () => false, ui: { setStatus: (_id, text) => statuses.push(text) } };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => telemetry, readControl: () => control,
    readBinding: () => ({ sessionId: "handoff-s", providerId: HANDOFF_SERVICE, modelId: HANDOFF_MODEL, observedAt: 1000 }),
    publish: async value => { telemetry = value; }, now: () => ++clock });
  await handlers.turn_start({ turnIndex: 0 }, ctx); await handlers.turn_start({ turnIndex: 1 }, ctx);
  assert.equal(compacts.length, 0, "交接模式绝不请求 ctx.compact()");
  assert.equal(telemetry.phase, "handoffDue"); assert.equal(telemetry.handoffMode, true); assert.equal(telemetry.count, 2);
  const decision = await handlers.session_before_compact({}, ctx);
  assert.deepEqual(decision, { cancel: true }, "取消宿主自行发起的无工具摘要请求");
  assert.equal(compacts.length, 0);
  assert.equal(telemetry.phase, "handoffReady");
  control = { handoffAt: 5000, baseSerial: 2, handoff: { sessionId: "dst", delivered: true, reason: "handoff" } };
  await handlers.turn_end({}, ctx);
  assert.equal(telemetry.count, 0); assert.equal(telemetry.phase, "handoffReady");
});
test("交接模式扩展：供应商身份未核对时不压缩也不显示监测中", async () => {
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 2, handoffModels: HANDOFF_RULE };
  let telemetry = {}; const compacts = [];
  const ctx = { model: { provider: "custom", id: HANDOFF_MODEL, api: "openai-responses" },
    sessionManager: { getSessionId: () => "handoff-pending", getBranch: () => [], getLeafId: () => null },
    modelRegistry: { find() {} }, getContextUsage: () => ({ percent: 10 }), compact: () => compacts.push("compact"),
    isIdle: () => false, hasPendingMessages: () => false, ui: { setStatus() {} } };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => telemetry, readControl: () => ({}),
    readBinding: () => null, publish: async value => { telemetry = value; }, now: () => 12345 });
  await handlers.turn_start({ turnIndex: 0 }, ctx); await handlers.turn_start({ turnIndex: 1 }, ctx);
  assert.equal(compacts.length, 0);
  assert.equal(telemetry.phase, "waitingIdentity"); assert.equal(telemetry.handoffPending, true);
  assert.deepEqual(await handlers.session_before_compact({}, ctx), { cancel: true });
});

// ---- 0.11.0 宿主上下文策略（续航滚动窗口）生效后的降档行为 ----
test("滚动策略生效：交接模型不再请求 ctx.compact，宿主压缩钩子不取消，只用轮次阈值", async () => {
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 2, handoffModels: HANDOFF_RULE };
  let telemetry = {}; const compacts = []; let clock = 1000;
  const strategyState = { active: true, model: null, sessionId: null };
  const ctx = { model: { provider: "custom", id: HANDOFF_MODEL, api: "openai-responses" },
    sessionManager: { getSessionId: () => "strategy-s", getBranch: () => [], getLeafId: () => null },
    modelRegistry: { find() {} }, getContextUsage: () => ({ percent: 88 }), compact: () => compacts.push("compact"),
    isIdle: () => false, hasPendingMessages: () => false, ui: { setStatus() {} } };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => telemetry, readControl: () => ({}),
    readBinding: () => ({ sessionId: "strategy-s", providerId: HANDOFF_SERVICE, modelId: HANDOFF_MODEL, observedAt: 1000 }),
    publish: async value => { telemetry = value; }, now: () => ++clock, strategyState });
  await handlers.turn_start({ turnIndex: 0 }, ctx);
  assert.equal(compacts.length, 0, "滚动策略生效时绝不请求 ctx.compact()");
  assert.equal(telemetry.contextStrategy, true); assert.equal(telemetry.phase, "handoffReady");
  assert.equal(strategyState.model.configuredProviderId, HANDOFF_SERVICE);
  await handlers.turn_start({ turnIndex: 1 }, ctx);
  assert.equal(compacts.length, 0);
  assert.equal(telemetry.phase, "handoffDue", "策略模式仍按轮次阈值交接");
  assert.equal(await handlers.session_before_compact({}, ctx), undefined, "策略生效后由 project() 接管，不取消手动检查点");
});
test("滚动策略生效：普通模型既不请求压缩也不报未匹配，阶段显示 strategy", async () => {
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 2, sourceModels: "" };
  let telemetry = {}; const compacts = [];
  const strategyState = { active: true, model: null, sessionId: null };
  const ctx = { model: { provider: "custom", id: "gpt-6.1-sol", api: "openai-responses" },
    sessionManager: { getSessionId: () => "strategy-plain", getBranch: () => [], getLeafId: () => null },
    modelRegistry: { find() {} }, getContextUsage: () => ({ percent: 85 }), compact: () => compacts.push("compact"),
    isIdle: () => false, hasPendingMessages: () => false, ui: { setStatus() {} } };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => telemetry, readControl: () => ({}),
    readBinding: () => null, publish: async value => { telemetry = value; }, now: () => 12345, strategyState });
  await handlers.turn_start({ turnIndex: 0 }, ctx); await handlers.turn_start({ turnIndex: 1 }, ctx);
  assert.equal(compacts.length, 0);
  assert.equal(telemetry.phase, "strategy"); assert.equal(telemetry.contextStrategy, true);
});
test("引擎：滚动策略生效后不再按占用率交接，轮次阈值仍交接，普通模型不压缩", async () => {
  const f = handoffFixture({ threshold: 2 });
  f.setTelemetry({ contextStrategy: true, requestSerial: 1, contextUsage: { tokens: 85, contextWindow: 100, percent: 85 }, contextObservedAt: 10 ** 9 });
  assert.equal(await f.engine.probe("hs"), undefined, "策略模式下占用率不再触发交接");
  const ready = await f.engine.snapshot("hs");
  assert.equal(ready.strategyActive, true); assert.equal(ready.contextDue, false); assert.equal(ready.phase, "handoffReady");
  f.setTelemetry({ requestSerial: 2 });
  assert.equal((await f.engine.probe("hs")).code, "HANDOFF_STARTED", "轮次阈值仍交接");
  assert.equal(f.compacts.length, 0);
  // 普通模型：策略接管上下文，不调用 agent/compact，手动压缩也被拒绝。
  const plain = handoffFixture({ threshold: 2, sourceModels: "", handoffModels: "" });
  plain.setTelemetry({ contextStrategy: true, requestSerial: 50, contextUsage: { tokens: 90, contextWindow: 100, percent: 90 }, contextObservedAt: 10 ** 9,
    model: { provider: "custom", id: "gpt-6.1-sol", api: "openai-responses" } });
  assert.equal(await plain.engine.probe("hs"), undefined);
  const status = await plain.engine.snapshot("hs");
  assert.equal(status.phase, "strategy"); assert.equal(status.strategyActive, true);
  const manual = await plain.engine.compact("hs", { manual: true });
  assert.equal(manual.code, "STRATEGY_ACTIVE"); assert.equal(plain.compacts.length, 0); assert.equal(plain.calls.length, 0);
});
test("滚动策略生效：context 钩子在宿主 project 前裁掉活跃轮次的旧工具结果", async () => {
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 98, contextThreshold: 80, handoffModels: HANDOFF_RULE };
  const strategyState = { active: true, model: null, sessionId: null };
  const messages = [
    { role: "user", content: "长任务" },
    ...["t1", "t2", "t3"].map(id => ({ role: "toolResult", toolCallId: id, content: "x".repeat(100000) })),
    { role: "assistant", content: [{ type: "toolCall", id: "t4", name: "Read", arguments: {} }] },
    { role: "toolResult", toolCallId: "t4", content: "short" },
  ];
  const ctx = { model: { provider: "custom", id: "gpt-6.3-astra", api: "openai-responses" },
    sessionManager: { getSessionId: () => "inflight", getBranch: () => [], getLeafId: () => null },
    getContextUsage: () => ({ tokens: 170000, contextWindow: 190000, percent: 89 }),
    compact() {}, isIdle: () => false, hasPendingMessages: () => false, ui: { setStatus() {} } };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => ({}), readControl: () => ({}),
    readBinding: () => null, publish: async () => {}, now: () => 12345, strategyState });
  const result = await handlers.context({ type: "context", messages }, ctx);
  assert.ok(result && Array.isArray(result.messages));
  const textOf = content => typeof content === "string" ? content : content.map(block => block.text || "").join("\n");
  assert.ok(textOf(result.messages[1].content).includes("[续航滚动窗口]"), "最旧工具结果换成裁剪说明");
  assert.ok(textOf(result.messages[3].content).includes("已截断"), "较近的超长结果被截断");
  assert.equal(result.messages.at(-1).content, "short", "最近工具结果保持完整");
  assert.equal(messages[1].content.length, 100000, "不修改宿主传入的原始消息");
  strategyState.active = false;
  assert.equal(await handlers.context({ type: "context", messages }, ctx), undefined, "策略未激活时不干预上下文");
});
test("new_context 工具调用在滚动策略与交接模式下被拦截，普通模型放行", async () => {
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 2, handoffModels: HANDOFF_RULE };
  const strategyState = { active: true, model: null, sessionId: null };
  const ctx = { model: { provider: "custom", id: HANDOFF_MODEL, api: "openai-responses" },
    sessionManager: { getSessionId: () => "handoff-s", getBranch: () => [], getLeafId: () => null }, ui: {} };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => ({}), readControl: () => ({}),
    readBinding: () => ({ sessionId: "handoff-s", providerId: HANDOFF_SERVICE, modelId: HANDOFF_MODEL, observedAt: 12345 }),
    publish: async () => {}, now: () => 12345, strategyState });
  const blockedStrategy = await handlers.tool_call({ toolName: "new_context", toolCallId: "c1" }, ctx);
  assert.equal(blockedStrategy?.block, true, "滚动策略生效时拦截 new_context");
  assert.match(blockedStrategy.reason, /续接滚动窗口/);
  strategyState.active = false;
  const blockedHandoff = await handlers.tool_call({ toolName: "new_context", toolCallId: "c2" }, ctx);
  assert.equal(blockedHandoff?.block, true, "交接模式同样拦截 new_context");
  assert.equal(await handlers.tool_call({ toolName: "Bash", toolCallId: "c3" }, ctx), undefined, "其他工具不受影响");
  const plain = registerGuard({ on() {} }, { readSettings: () => ({ ...config.DEFAULTS, enabled: true, sourceModels: "" }),
    readState: () => ({}), readControl: () => ({}), readBinding: () => null, publish: async () => {}, now: () => 12345 });
  const plainCtx = { model: { provider: "custom", id: "gpt-6.1-sol", api: "openai-responses" },
    sessionManager: { getSessionId: () => "plain", getBranch: () => [], getLeafId: () => null }, ui: {} };
  assert.equal(await plain.tool_call({ toolName: "new_context", toolCallId: "c4" }, plainCtx), undefined, "经典模式普通模型放行");
});
test("滚动策略生效：普通模型不在阈值处裁剪，只在超出窗口硬上限时应急裁剪", async () => {
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 98, contextThreshold: 80, handoffModels: HANDOFF_RULE };
  const strategyState = { active: true, model: null, sessionId: null };
  const messages = [
    { role: "user", content: "普通模型任务" },
    { role: "toolResult", toolCallId: "t1", content: "x".repeat(100000) },
  ];
  let usage = { tokens: 170000, contextWindow: 190000, percent: 89 };
  const ctx = { model: { provider: "custom", id: "gpt-6.1-sol", api: "openai-responses" },
    sessionManager: { getSessionId: () => "normal-strategy", getBranch: () => [], getLeafId: () => null },
    getContextUsage: () => usage, compact() {}, isIdle: () => false, hasPendingMessages: () => false, ui: { setStatus() {} } };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => ({}), readControl: () => ({}),
    readBinding: () => null, publish: async () => {}, now: () => 12345, strategyState });
  assert.equal(await handlers.context({ type: "context", messages }, ctx), undefined, "89% 的普通模型不主动裁剪");
  const blocked = await handlers.tool_call({ toolName: "new_context", toolCallId: "n1" }, ctx);
  assert.equal(blocked?.block, true); assert.match(blocked.reason, /应急裁剪/);
  usage = { tokens: 200000, contextWindow: 190000, percent: 105 };
  const emergency = await handlers.context({ type: "context", messages }, ctx);
  assert.ok(emergency && Array.isArray(emergency.messages), "超出窗口硬上限时应急裁剪");
  const trimmedText = typeof emergency.messages[1].content === "string" ? emergency.messages[1].content : emergency.messages[1].content.map(block => block.text || "").join("\n");
  assert.ok(trimmedText.includes("已截断") || trimmedText.includes("[续航滚动窗口]"), "应急裁剪生效");
  assert.equal(messages[1].content.length, 100000, "不修改原始消息");
});
test("提供方会话 API 调用上限：识别为上限错误，驱动降级交接并绕过冷却", async () => {
  const limitMessage = { stopReason: "error", errorMessage: 'custom API error (400): {"code":"invalid_request_error","message":"GPT This session has reached its limit of 100 API calls. Calls carry over across days and retries may count. Start a new session to continue.","type":"invalid_request_error"}' };
  assert.equal(apiCallLimitError(limitMessage), true);
  assert.equal(limitError(limitMessage), true);
  assert.equal(apiCallLimitError({ stopReason: "error", errorMessage: "HTTP 503" }), false);
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 3, handoffModels: HANDOFF_RULE };
  let telemetry = {}; let clock = 1000;
  const strategyState = { active: true, model: null, sessionId: null };
  const ctx = { model: { provider: "custom", id: HANDOFF_MODEL, api: "openai-responses" },
    sessionManager: { getSessionId: () => "exhausted", getBranch: () => [], getLeafId: () => null },
    modelRegistry: { find() {} }, getContextUsage: () => ({ percent: 10 }), compact() {}, isIdle: () => false, hasPendingMessages: () => false, ui: { setStatus() {} } };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => telemetry, readControl: () => ({}),
    readBinding: () => ({ sessionId: "exhausted", providerId: HANDOFF_SERVICE, modelId: HANDOFF_MODEL, observedAt: 1000 }),
    publish: async value => { telemetry = value; }, now: () => ++clock, strategyState });
  await handlers.turn_start({ turnIndex: 0 }, ctx);
  await handlers.message_end({ message: limitMessage }, ctx);
  assert.equal(telemetry.limitExceeded, true); assert.equal(telemetry.providerCallsExhausted, true);
  // 即使 rescueOnLimit 关闭，提供方会话调用上限耗尽也应触发交接。
  const f = handoffFixture({ threshold: 98, rescueOnLimit: false });
  f.setTelemetry({ requestSerial: 1, providerCallsExhausted: true, limitAt: 5000 });
  assert.equal((await f.engine.probe("hs")).code, "HANDOFF_STARTED");
  // 之前准备失败造成 blocked/无重试冷却时，提供方上限标志应绕过冷却走降级交接。
  const cooldown = handoffFixture({ threshold: 2 });
  cooldown.behavior.outcome = { ok: false, code: "SESSION_SUMMARY_UNAVAILABLE", message: "无法读取会话摘要，未新建会话。" };
  cooldown.setTelemetry({ requestSerial: 2 });
  assert.equal((await cooldown.engine.probe("hs")).code, "SESSION_SUMMARY_UNAVAILABLE");
  cooldown.behavior.outcome = { ok: true, sessionId: "dst", message: "已新建继续会话。" };
  cooldown.setTelemetry({ providerCallsExhausted: true, limitAt: 10 ** 9 });
  assert.equal((await cooldown.engine.probe("hs")).code, "HANDOFF_STARTED");
});
test("交接模型达到轮次阈值即停用工具循环（准备回合除外），给提供方调用上限留余量", async () => {
  const settings = { ...config.DEFAULTS, enabled: true, threshold: 3, handoffModels: HANDOFF_RULE };
  let telemetry = {}; let clock = 5000; const strategyState = { active: true, model: null, sessionId: null };
  const ctx = { model: { provider: "custom", id: HANDOFF_MODEL, api: "openai-responses" },
    sessionManager: { getSessionId: () => "stop-gate", getBranch: () => [], getLeafId: () => null },
    modelRegistry: { find() {} }, getContextUsage: () => ({ percent: 20 }), compact() {}, isIdle: () => false, hasPendingMessages: () => false, ui: { setStatus() {} } };
  const handlers = registerGuard({ on() {} }, { readSettings: () => settings, readState: () => telemetry, readControl: () => ({}),
    readBinding: () => ({ sessionId: "stop-gate", providerId: HANDOFF_SERVICE, modelId: HANDOFF_MODEL, observedAt: 5000 }),
    publish: async value => { telemetry = value; }, now: () => ++clock, strategyState });
  await handlers.turn_start({ turnIndex: 0 }, ctx);
  assert.equal(await handlers.tool_call({ toolName: "Bash", toolCallId: "b1" }, ctx), undefined, "阈值前工具正常");
  await handlers.turn_start({ turnIndex: 1 }, ctx); await handlers.turn_start({ turnIndex: 2 }, ctx);
  const blocked = await handlers.tool_call({ toolName: "Bash", toolCallId: "b2" }, ctx);
  assert.equal(blocked?.block, true, "达到阈值后停用工具循环");
  assert.match(blocked.reason, /交接阈值/);
  // 插件自己的交接准备回合放行工具（需要写/读 HANDOFF.md）
  await handlers.before_agent_start({ prompt: "这是续航插件在原会话发起的交接准备回合。不要继续开发" }, ctx);
  assert.equal(await handlers.tool_call({ toolName: "Write", toolCallId: "w1" }, ctx), undefined, "准备回合允许使用工具");
  // 普通用户新提示退出准备状态；普通模型不受停止阈值限制
  await handlers.before_agent_start({ prompt: "普通用户新任务" }, ctx);
  const normalCtx = { ...ctx, model: { provider: "custom", id: "gpt-6.1-sol", api: "openai-responses" },
    sessionManager: { ...ctx.sessionManager, getSessionId: () => "normal-stop" } };
  await handlers.turn_start({ turnIndex: 0 }, normalCtx);
  await handlers.turn_start({ turnIndex: 1 }, normalCtx);
  await handlers.turn_start({ turnIndex: 2 }, normalCtx);
  assert.equal(await handlers.tool_call({ toolName: "Bash", toolCallId: "n1" }, normalCtx), undefined, "普通模型不限制工具");
});
