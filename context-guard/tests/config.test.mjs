import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { DEFAULTS, normalize, validate, matches, systemMatches, systemTriggerMatches } = require("../config.cjs");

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
  assert.deepEqual(validate(configured), configured);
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
