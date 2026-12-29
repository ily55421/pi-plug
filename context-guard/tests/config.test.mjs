import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { DEFAULTS, normalize, validate, matches, systemMatches, systemTriggerMatches, signature, sourceModelEntries, handoffModelEntries, handoffMode } = require("../config.cjs");

test("占用率阈值触发跨模型，轮次匹配仍保留模型范围", () => {
  const selected = { ...DEFAULTS, enabled: true, sourceProvider: "source", sourceModelId: "GPT/exact" };
  const otherModel = { provider: "other", id: "other/model" };
  assert.equal(systemMatches(otherModel, selected), false);
  assert.equal(systemTriggerMatches(otherModel, selected, false), false);
  assert.equal(systemTriggerMatches(otherModel, selected, true), true);
  assert.equal(systemTriggerMatches(otherModel, { ...selected, enabled: false }, true), false);
  assert.equal(systemTriggerMatches(otherModel, { ...selected, compressionMode: "dedicated" }, true), false);
});
const configured = { ...DEFAULTS, compressionMode: "dedicated", enabled: true, sourceProvider: "source", sourceModelId: "GPT/exact", sourceApi: "openai-responses", compressionProvider: "summary", compressionModelId: "small" };

test("默认关闭，空配置和畸形设置不触发", () => {
  assert.equal(DEFAULTS.enabled, false);
  for (const input of [undefined, null, [], "enabled", { enabled: "true" }]) assert.equal(matches({ provider: "source", id: "GPT/exact", api: "openai-responses" }, normalize(input)), false);
});
test("供应商与完整模型 ID 精确匹配，协议标识不参与拦截", () => {
  const model = { provider: "source", id: "GPT/exact", api: "openai-responses" };
  assert.equal(matches(model, configured), true);
  // 宿主按会话决定协议适配器，可能与配置里保存的名字不同；不能因此让规则静默失效。
  assert.equal(matches({ ...model, api: "openai-codex-responses" }, configured), true);
  assert.equal(matches({ ...model, api: undefined }, configured), true);
  for (const patch of [{ provider: "other" }, { id: "GPT" }, { id: "gpt/exact" }]) assert.equal(matches({ ...model, ...patch }, configured), false);
  assert.equal(matches(model, { ...configured, enabled: false }), false);
});
test("启用前必须填满供应商、模型与压缩目标，协议可留空", () => {
  assert.deepEqual(validate(configured), { ...configured, sourceModels: "source::GPT/exact" });
  for (const key of ["sourceProvider", "sourceModelId", "compressionProvider", "compressionModelId"]) assert.throws(() => validate({ ...configured, [key]: "  " }));
  assert.doesNotThrow(() => validate({ ...configured, sourceApi: "" }));
  assert.doesNotThrow(() => validate({ ...DEFAULTS }));
});
test("拒绝隐式类型、超限轮次和额外设置", () => {
  for (const threshold of [0, 1, 99, 100, 5.5, "90", NaN]) assert.throws(() => validate({ ...configured, threshold }));
  for (const threshold of [2, 90, 98]) assert.equal(validate({ ...configured, threshold }).threshold, threshold);
  assert.throws(() => validate({ ...configured, injected: true }));
  assert.throws(() => validate({ ...configured, sourceProvider: "a".repeat(257) }));
});
test("系统模式无需摘要模型，可对所有主模型启用", () => {
  assert.equal(DEFAULTS.compressionMode, "system");
  assert.equal(validate({ ...DEFAULTS, enabled: true }).enabled, true);
  assert.throws(() => validate({ ...DEFAULTS, enabled: true, sourceProvider: "half" }));
  assert.throws(() => validate({ ...DEFAULTS, compressionMode: "unknown" }));
  assert.throws(() => validate({ ...DEFAULTS, rescueOnLimit: "true" }));
});
test("上下文占用率阈值校验 50–98 且默认 80", () => {
  assert.equal(configured.contextThreshold, 80);
  for (const value of [49, 99, 80.5, "80", NaN]) assert.throws(() => validate({ ...configured, contextThreshold: value }));
  for (const value of [50, 80, 98]) assert.equal(validate({ ...configured, contextThreshold: value }).contextThreshold, value);
});

test("多主模型列表：任意一项匹配即生效，未列出的模型仍可由占用率触发", () => {
  const multi = { ...DEFAULTS, enabled: true, sourceModels: "svc-a::gpt-6.1-sol\nsvc-b::claude-sonnet-4\n\nsvc-a::gpt-6.1-sol" };
  const settings = validate(multi);
  assert.equal(settings.sourceModels, "svc-a::gpt-6.1-sol\nsvc-b::claude-sonnet-4");
  assert.deepEqual(sourceModelEntries(settings), [{ provider: "svc-a", modelId: "gpt-6.1-sol" }, { provider: "svc-b", modelId: "claude-sonnet-4" }]);
  assert.equal(matches({ provider: "svc-a", id: "gpt-6.1-sol" }, settings), true);
  assert.equal(matches({ provider: "svc-b", id: "claude-sonnet-4" }, settings), true);
  // 同模型换服务供应商、同供应商换模型都不能借列表放行。
  assert.equal(matches({ provider: "svc-c", id: "claude-sonnet-4" }, settings), false);
  assert.equal(matches({ provider: "svc-b", id: "claude-opus-4" }, settings), false);
  const other = { provider: "svc-c", id: "other" };
  assert.equal(systemMatches(other, settings), false);
  assert.equal(systemTriggerMatches(other, settings, true), true);
  assert.equal(systemMatches(other, { ...settings, sourceModels: "" }), true);
  // 空行与重复项不会改变规则签名；调整顺序被视为规则变更，需要重新确认。
  assert.equal(signature(settings), signature({ ...settings, sourceModels: "svc-a::gpt-6.1-sol\n\nsvc-b::claude-sonnet-4\nsvc-a::gpt-6.1-sol" }));
  assert.notEqual(signature(settings), signature({ ...settings, sourceModels: "svc-b::claude-sonnet-4\nsvc-a::gpt-6.1-sol" }));
});
test("多主模型条目格式与数量受限，旧的单模型字段自动并入列表", () => {
  for (const value of ["missing-separator", "::only-model", "only-provider::", `${"a".repeat(300)}::model`]) assert.throws(() => validate({ ...DEFAULTS, enabled: true, sourceModels: value }));
  assert.throws(() => validate({ ...DEFAULTS, enabled: true, sourceModels: Array.from({ length: 25 }, (_, index) => `p${index}::m${index}`).join("\n") }));
  assert.throws(() => validate({ ...DEFAULTS, enabled: true, sourceModels: 42 }));
  const merged = validate({ ...DEFAULTS, enabled: true, sourceProvider: "legacy", sourceModelId: "m", sourceModels: "p1::m1" });
  assert.equal(merged.sourceModels, "p1::m1\nlegacy::m");
  assert.equal(matches({ provider: "legacy", id: "m" }, merged), true);
  assert.equal(matches({ provider: "p1", id: "m1" }, merged), true);
  // 只填供应商或只填模型 ID 的半配置不能被当成“所有主模型”。
  assert.equal(systemMatches({ provider: "any", id: "any" }, { ...DEFAULTS, enabled: true, sourceProvider: "half" }), false);
});
test("交接模式模型列表：解析去重、格式校验，身份匹配区分 handoff/pending/none", () => {
  const service = "20e9aa9c-b9d1-4988-a1ac-96131b0eed13";
  const settings = validate({ ...DEFAULTS, enabled: true,
    handoffModels: `${service}::gpt-6.3-astra\n\n${service}::gpt-6.2-sol\n${service}::gpt-6.3-astra` });
  assert.equal(settings.handoffModels, `${service}::gpt-6.3-astra\n${service}::gpt-6.2-sol`);
  assert.deepEqual(handoffModelEntries(settings), [{ provider: service, modelId: "gpt-6.3-astra" }, { provider: service, modelId: "gpt-6.2-sol" }]);
  assert.equal(handoffMode({ provider: "custom", id: "gpt-6.3-astra", configuredProviderId: service }, settings), "handoff");
  assert.equal(handoffMode({ provider: "custom", id: "gpt-6.2-sol", configuredProviderId: service }, settings), "handoff");
  // 模型 ID 命中但供应商身份尚未核对：既不能当普通模型压缩，也不能当成已匹配交接。
  assert.equal(handoffMode({ provider: "custom", id: "gpt-6.3-astra" }, settings), "pending");
  assert.equal(handoffMode({ provider: "custom", id: "gpt-6.3-astra", configuredProviderId: "other-service" }, settings), "none");
  assert.equal(handoffMode({ provider: "custom", id: "gpt-6.1-sol", configuredProviderId: service }, settings), "none");
  assert.equal(handoffMode({ provider: "custom", id: "gpt-6.3-astra" }, DEFAULTS), "none");
  for (const value of ["missing-separator", "::only-model", "only-provider::", 42]) assert.throws(() => validate({ ...DEFAULTS, enabled: true, handoffModels: value }));
  assert.throws(() => validate({ ...DEFAULTS, enabled: true, handoffModels: Array.from({ length: 25 }, (_, index) => `p${index}::m${index}`).join("\n") }));
  // 交接列表也进入规则签名：修改后冷却与基线需要重新确认。
  assert.notEqual(signature(settings), signature({ ...settings, handoffModels: "" }));
});
