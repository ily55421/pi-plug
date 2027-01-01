import test from "node:test";
import assert from "node:assert/strict";
import { planRollover, createRolloverStrategy, STRATEGY_ID, STRATEGY_QUALIFIED_ID } from "../extension/context-strategy.mjs";

// 按 PI-Desktop 0.25.2 coordinator 的校验规则回放计划，确保生成的 operations 能通过宿主校验。
function validatePlan(entries, plan, { manual = false } = {}) {
  assert.ok(plan && typeof plan === "object");
  assert.deepEqual(Object.keys(plan).filter(key => key !== "operations"), []);
  assert.ok(Array.isArray(plan.operations));
  assert.ok(plan.operations.length <= entries.length);
  const index = new Map(entries.map((entry, i) => [entry.id, i]));
  const replaced = new Map();
  let cursor = -1;
  let summary = "";
  let textBytes = 0;
  for (const op of plan.operations) {
    assert.ok(op && typeof op === "object" && Array.isArray(op.ids) && op.ids.length > 0 && op.ids.length <= entries.length);
    assert.ok(op.kind === "omit" || op.kind === "summarize");
    for (const key of Object.keys(op)) assert.ok(["kind", "ids", "text"].includes(key), `意外字段 ${key}`);
    const start = index.get(op.ids[0]);
    assert.ok(start !== undefined && start > cursor, "操作起点必须在上一个操作结束之后");
    cursor = start - 1;
    for (const id of op.ids) {
      const at = index.get(id);
      assert.ok(at !== undefined && entries[at].removable === true && at > cursor, "只能省略可移除条目");
      assert.ok(manual || at === cursor + 1, "自动计划的每个操作必须是连续条目段");
      replaced.set(at, []);
      cursor = at;
    }
    if (op.kind === "summarize") {
      assert.ok(typeof op.text === "string" && op.text.trim().length > 0);
      textBytes += Buffer.byteLength(op.text, "utf8");
      assert.ok(textBytes <= 256 * 1024);
      summary = op.text;
      replaced.set(start, ["note"]);
    }
  }
  if (manual) {
    assert.equal(plan.operations.length, 1, "手动计划必须恰好一个操作");
    assert.ok(summary, "手动计划必须给出摘要文本");
    assert.ok(entries.every((entry, i) => replaced.has(i) || !entry.nonSystem), "手动计划要覆盖所有非系统条目");
  }
  return { replaced, summary };
}

function makeEntries(specs) {
  return specs.map((spec, index) => ({ id: `e${index + 1}`, kind: "user", removable: true, ...spec }));
}
const estimate = () => 100;
const base = { hardLimit: 1000, tokens: 900 };
const settings = { contextThreshold: 80 };

test("策略标识与宿主限定名一致：plugin:<pluginId>/<strategyId>", () => {
  assert.equal(STRATEGY_ID, "rollover");
  assert.equal(STRATEGY_QUALIFIED_ID, "plugin:local.context-guard/rollover");
});

test("未达触发线时原样放行：返回空计划", () => {
  const entries = makeEntries([{ text: "a" }, { text: "b" }]);
  assert.deepEqual(planRollover({ reason: "request", entries, budget: { hardLimit: 1000, tokens: 500 }, settings, estimate }), { operations: [] });
  assert.deepEqual(planRollover({ reason: "request", entries, budget: { hardLimit: 0, tokens: 500 }, settings, estimate }), { operations: [] });
});

test("达到占用率阈值：最旧优先裁出连续可移除段并附说明，计划满足宿主校验", () => {
  const specs = Array.from({ length: 12 }, (_, index) => ({ text: `消息 ${index + 1}`, kind: index % 2 ? "assistant" : "user" }));
  const entries = makeEntries(specs);
  const plan = planRollover({ reason: "request", entries, budget: base, settings, estimate });
  const { replaced } = validatePlan(entries, plan);
  // 790/1000 触发；目标 550；每条 108 估算 → 至少需要 4 条（432）才能降到 550 以下……3 条 324 → 676 > 550，仍需第 4 条。
  assert.equal(plan.operations.length, 1);
  assert.equal(plan.operations[0].kind, "summarize");
  assert.deepEqual(plan.operations[0].ids, ["e1", "e2", "e3", "e4"]);
  assert.match(plan.operations[0].text, /续航滚动窗口/);
  assert.ok(replaced.has(0) && !replaced.has(4), "只移除最旧的连续段");
});

test("不可移除条目会阻断连续段：允许跨障碍使用多个操作继续裁剪，绝不包含受保护条目", () => {
  const entries = makeEntries([
    { text: "最旧" }, { text: "次旧" },
    { text: "", kind: "protected", removable: false },
    { text: "第三" }, { text: "第四" }, { text: "第五" },
    { text: "在途", kind: "assistant", removable: false },
  ]);
  const plan = planRollover({ reason: "request", entries, budget: base, settings, estimate });
  validatePlan(entries, plan);
  const all = plan.operations.flatMap(op => op.ids);
  assert.ok(all.includes("e1") && all.includes("e2"));
  assert.equal(all.includes("e3"), false, "受保护条目不可被省略");
  assert.ok(all.includes("e4"), "首段不够时应跨过障碍继续裁剪后续可移除段");
  assert.equal(plan.operations[0].kind, "summarize");
  assert.ok(plan.operations.slice(1).every(op => op.kind === "omit"));
  assert.equal(all.includes("e7"), false, "在途条目不可移除");
});

test("requested（模型或手动触发）即使低于阈值也必须给出非空计划；无任何可移除条目时安全返回空计划", () => {
  const entries = makeEntries([{ text: "旧" }, { text: "新" }]);
  const plan = planRollover({ reason: "requested", entries, budget: { hardLimit: 1000, tokens: 300 }, settings, estimate });
  validatePlan(entries, plan);
  assert.ok(plan.operations.length >= 1);
  assert.equal(plan.operations[0].kind, "summarize");
  const none = planRollover({ reason: "requested", entries: makeEntries([{ text: "", kind: "protected", removable: false }]), budget: { hardLimit: 1000, tokens: 300 }, settings, estimate });
  assert.deepEqual(none, { operations: [] });
});

test("manual（宿主检查点）：单个 summarize 覆盖全部可移除条目并保留最近用户要求", () => {
  const entries = makeEntries([
    { text: "先做一个表格" }, { text: "已完成表格", kind: "assistant" }, { text: "再修一个 bug" }, { text: "已完成修复", kind: "assistant" },
    { text: "", kind: "protected", removable: false, nonSystem: false },
  ]);
  const plan = planRollover({ reason: "manual", entries, budget: base, settings, estimate });
  const { summary } = validatePlan(entries, plan, { manual: true });
  assert.match(summary, /先做一个表格|再修一个 bug/);
  assert.match(summary, /续航滚动窗口/);
  assert.equal(plan.operations[0].ids.includes("e5"), false);
});

const HANDOFF_SETTINGS = { contextThreshold: 60, handoffModels: "provider-a::gpt-6.3-astra" };
test("createRolloverStrategy：交接模型按阈值滚动，普通模型只在超出硬上限时应急裁剪", async () => {
  const state = { active: false, model: { provider: "custom", configuredProviderId: "provider-a", id: "gpt-6.3-astra" } };
  const definition = createRolloverStrategy({ readSettings: () => HANDOFF_SETTINGS, state, now: () => 42 });
  assert.equal(definition.id, "rollover");
  definition.activate({ setPrompt() { assert.fail("不应向每个请求注入固定引导语"); } });
  assert.equal(state.active, true); assert.equal(state.activatedAt, 42);
  const entries = makeEntries([{ text: "甲" }, { text: "乙" }, { text: "丙" }]);
  const plan = await definition.project({ reason: "request", entries, budget: { hardLimit: 1000, tokens: 700 } }, { estimate });
  assert.equal(plan.operations.length, 1, "交接模型在 60% 阈值下 700/1000 应触发裁剪");
  validatePlan(entries, plan);
  assert.equal(state.modelMode, "handoff");
  // 身份待核对（只有模型 ID 匹配）同样按交接模型保护。
  state.model = { provider: "custom", id: "gpt-6.3-astra" };
  const pendingPlan = await definition.project({ reason: "request", entries, budget: { hardLimit: 1000, tokens: 700 } }, { estimate });
  assert.equal(pendingPlan.operations.length, 1);
  assert.equal(state.modelMode, "pending");
  // 普通模型：低于硬上限（即使超过 contextThreshold）不裁剪。
  state.model = { provider: "custom", id: "gpt-6.1-sol" };
  const quiet = await definition.project({ reason: "request", entries, budget: { hardLimit: 1000, tokens: 900 } }, { estimate });
  assert.deepEqual(quiet, { operations: [] });
  assert.equal(state.modelMode, "none");
  // 普通模型：超出窗口硬上限时应急裁剪到 85%，保证宿主校验通过。
  const emergency = await definition.project({ reason: "request", entries, budget: { hardLimit: 1000, tokens: 1100 } }, { estimate });
  validatePlan(entries, emergency);
  assert.ok(emergency.operations.length >= 1);
  assert.deepEqual(definition.retain(), []);
  definition.deactivate();
  assert.equal(state.active, false);
});
test("createRolloverStrategy：设置读取失败或意外数据都不抛错，退回空计划", async () => {
  const entries = makeEntries([{ text: "甲" }, { text: "乙" }, { text: "丙" }]);
  const broken = createRolloverStrategy({ readSettings: () => { throw new Error("no file"); }, state: { model: { provider: "custom", configuredProviderId: "provider-a", id: "gpt-6.3-astra" } }, estimate });
  // 设置读不到时无法确认交接列表，按普通模型处理：只在超出硬上限时应急裁剪。
  const safe = await broken.project({ reason: "request", entries, budget: { hardLimit: 1000, tokens: 1100 } }, { estimate });
  validatePlan(entries, safe);
  assert.ok(safe.operations.length >= 1, "设置读取失败时按普通模型应急策略裁剪");
  // 任何意外数据都不能让 project 抛错（宿主会因此判策略不可用）：退回空计划。
  const hostile = new Proxy([{ id: "e1" }], { get(target, property) { if (property === "length") throw new Error("boom"); return Reflect.get(target, property); } });
  const fallback = await broken.project({ reason: "request", entries: hostile, budget: { hardLimit: 1000, tokens: 900 } }, { estimate });
  assert.deepEqual(fallback, { operations: [] });
});
