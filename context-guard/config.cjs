"use strict";

const RUNTIME_VERSION = "0.8.3";
const DEFAULTS = Object.freeze({
  enabled: false, compressionMode: "system", rescueOnLimit: true, newSessionFallback: true,
  historyIndexEnabled: false,
  sourceProvider: "", sourceModelId: "", sourceApi: "",
  compressionProvider: "", compressionModelId: "", threshold: 90, contextThreshold: 80,
});
const KEYS = Object.keys(DEFAULTS);
const TEXT_KEYS = ["sourceProvider", "sourceModelId", "sourceApi", "compressionProvider", "compressionModelId"];
function normalize(input = {}) {
  const value = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return {
    enabled: value.enabled === true,
    compressionMode: value.compressionMode === "dedicated" ? "dedicated" : "system",
    rescueOnLimit: value.rescueOnLimit !== false,
    newSessionFallback: value.newSessionFallback !== false,
    historyIndexEnabled: value.historyIndexEnabled === true,
    ...Object.fromEntries(TEXT_KEYS.map(key => [key, typeof value[key] === "string" ? value[key].trim().slice(0, 256) : DEFAULTS[key]])),
    threshold: Number.isInteger(value.threshold) && value.threshold >= 2 && value.threshold <= 98 ? value.threshold : DEFAULTS.threshold,
    contextThreshold: Number.isInteger(value.contextThreshold) && value.contextThreshold >= 50 && value.contextThreshold <= 98 ? value.contextThreshold : DEFAULTS.contextThreshold,
  };
}
function validate(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("配置必须是对象。");
  for (const key of Object.keys(input)) if (!KEYS.includes(key)) throw new Error(`不支持的配置项：${key}`);
  if (typeof input.enabled !== "boolean") throw new Error("启用状态必须是布尔值。");
  if (input.compressionMode !== undefined && !["system", "dedicated"].includes(input.compressionMode)) throw new Error("请选择系统压缩或独立摘要模型。");
  if (input.rescueOnLimit !== undefined && typeof input.rescueOnLimit !== "boolean") throw new Error("上限恢复开关必须是布尔值。");
  if (input.newSessionFallback !== undefined && typeof input.newSessionFallback !== "boolean") throw new Error("新建会话兜底开关必须是布尔值。");
  for (const key of TEXT_KEYS) if (typeof input[key] !== "string" || input[key].trim().length > 256) throw new Error(`配置项 ${key} 无效。`);
  if (input.historyIndexEnabled !== undefined && typeof input.historyIndexEnabled !== "boolean") throw new Error("历史索引开关必须是布尔值。");
  if (!Number.isInteger(input.threshold) || input.threshold < 2 || input.threshold > 98 || !Number.isInteger(input.contextThreshold) || input.contextThreshold < 50 || input.contextThreshold > 98) throw new Error("触发阈值须为有效整数：轮次 2–98、上下文占用率 50–98%。");
  const settings = normalize(input);
  if (settings.enabled && settings.compressionMode === "dedicated" && ![settings.sourceProvider, settings.sourceModelId, settings.compressionProvider, settings.compressionModelId].every(Boolean)) throw new Error("独立摘要模式需要完整选择主模型和压缩模型。");
  if (settings.enabled && Boolean(settings.sourceProvider) !== Boolean(settings.sourceModelId)) throw new Error("主模型供应商和完整模型 ID 必须同时填写或同时留空。");
  return settings;
}
// 只按供应商（会话所属服务 UUID）与完整模型 ID 匹配。协议标识由宿主按会话决定，
// 与实际调用适配器可能不同，不能作为拦截条件，否则规则会静默失效。
function matches(model, settings) {
  return Boolean(settings.enabled && model && settings.sourceProvider && settings.sourceModelId
    && (model.configuredProviderId || model.provider) === settings.sourceProvider && model.id === settings.sourceModelId);
}
function systemMatches(model, settings) {
  return settings.enabled && settings.compressionMode === "system" && (!settings.sourceProvider && !settings.sourceModelId || matches(model, settings));
}

function systemTriggerMatches(model, settings, contextThresholdDue = false) {
  return systemMatches(model, settings) || Boolean(settings.enabled && settings.compressionMode === "system" && contextThresholdDue);
}
function signature(settings) { return JSON.stringify(normalize(settings)); }
module.exports = { RUNTIME_VERSION, DEFAULTS, KEYS, normalize, validate, matches, systemMatches, systemTriggerMatches, signature };