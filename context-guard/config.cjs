"use strict";

const RUNTIME_VERSION = "0.10.0";
// 多主模型列表：每行一项“供应商ID::完整模型ID”，任一匹配即按该主模型触发轮次压缩。
const SOURCE_MODEL_SEPARATOR = "::";
const SOURCE_MODEL_FIELD_MAX = 256;
const SOURCE_MODELS_MAX_ENTRIES = 24;
const SOURCE_MODELS_MAX_LENGTH = 4096;
const DEFAULTS = Object.freeze({
  enabled: false, compressionMode: "system", rescueOnLimit: true, newSessionFallback: true,
  historyIndexEnabled: false,
  sourceProvider: "", sourceModelId: "", sourceApi: "", sourceModels: "", handoffModels: "",
  compressionProvider: "", compressionModelId: "", threshold: 90, contextThreshold: 80,
});
const KEYS = Object.keys(DEFAULTS);
const TEXT_KEYS = ["sourceProvider", "sourceModelId", "sourceApi", "compressionProvider", "compressionModelId"];
// 解析列表文本：忽略空行与畸形行，按“供应商 + 完整模型 ID”去重，条目数有上限。
function modelEntries(value) {
  const entries = [];
  const seen = new Set();
  if (typeof value !== "string" || !value.trim()) return entries;
  for (const line of value.split(/\r?\n/)) {
    const entry = line.trim();
    if (!entry) continue;
    const index = entry.indexOf(SOURCE_MODEL_SEPARATOR);
    if (index <= 0) continue;
    const provider = entry.slice(0, index).trim();
    const modelId = entry.slice(index + SOURCE_MODEL_SEPARATOR.length).trim();
    if (!provider || !modelId || provider.length > SOURCE_MODEL_FIELD_MAX || modelId.length > SOURCE_MODEL_FIELD_MAX) continue;
    const key = JSON.stringify([provider, modelId]);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ provider, modelId });
    if (entries.length >= SOURCE_MODELS_MAX_ENTRIES) break;
  }
  return entries;
}
function formatModelEntries(entries) {
  return entries.slice(0, SOURCE_MODELS_MAX_ENTRIES).map(entry => `${entry.provider}${SOURCE_MODEL_SEPARATOR}${entry.modelId}`).join("\n");
}
// 多主模型列表是权威规则；旧的单一供应商/模型 ID 字段会自动并入，避免两处规则不一致。
function sourceModelEntries(settings) {
  const value = settings && typeof settings === "object" ? settings : {};
  const entries = modelEntries(value.sourceModels);
  const provider = typeof value.sourceProvider === "string" ? value.sourceProvider.trim() : "";
  const modelId = typeof value.sourceModelId === "string" ? value.sourceModelId.trim() : "";
  if (provider && modelId && !entries.some(entry => entry.provider === provider && entry.modelId === modelId)) entries.push({ provider, modelId });
  return entries.slice(0, SOURCE_MODELS_MAX_ENTRIES);
}
function normalize(input = {}) {
  const value = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const base = {
    enabled: value.enabled === true,
    compressionMode: value.compressionMode === "dedicated" ? "dedicated" : "system",
    rescueOnLimit: value.rescueOnLimit !== false,
    newSessionFallback: value.newSessionFallback !== false,
    historyIndexEnabled: value.historyIndexEnabled === true,
    ...Object.fromEntries(TEXT_KEYS.map(key => [key, typeof value[key] === "string" ? value[key].trim().slice(0, 256) : DEFAULTS[key]])),
    sourceModels: typeof value.sourceModels === "string" ? value.sourceModels.trim().slice(0, SOURCE_MODELS_MAX_LENGTH) : DEFAULTS.sourceModels,
    handoffModels: typeof value.handoffModels === "string" ? value.handoffModels.trim().slice(0, SOURCE_MODELS_MAX_LENGTH) : DEFAULTS.handoffModels,
    threshold: Number.isInteger(value.threshold) && value.threshold >= 2 && value.threshold <= 98 ? value.threshold : DEFAULTS.threshold,
    contextThreshold: Number.isInteger(value.contextThreshold) && value.contextThreshold >= 50 && value.contextThreshold <= 98 ? value.contextThreshold : DEFAULTS.contextThreshold,
  };
  return { ...base, sourceModels: formatModelEntries(sourceModelEntries(base)), handoffModels: formatModelEntries(modelEntries(base.handoffModels)) };
}
// 两个模型列表共用同一套条目格式校验：每行“供应商ID::完整模型ID”，条目数与长度有上限。
function validateModelList(value, label) {
  if (value === undefined) return;
  if (typeof value !== "string") throw new Error(`${label}必须是文本。`);
  if (value.trim().length > SOURCE_MODELS_MAX_LENGTH) throw new Error(`${label}过长，请减少条目。`);
  const rows = value.trim().split(/\r?\n/).map(row => row.trim()).filter(Boolean);
  if (rows.length > SOURCE_MODELS_MAX_ENTRIES) throw new Error(`${label}最多配置 ${SOURCE_MODELS_MAX_ENTRIES} 个。`);
  for (const row of rows) {
    const index = row.indexOf(SOURCE_MODEL_SEPARATOR);
    const provider = index > 0 ? row.slice(0, index).trim() : "";
    const modelId = index > 0 ? row.slice(index + SOURCE_MODEL_SEPARATOR.length).trim() : "";
    if (!provider || !modelId) throw new Error(`${label}条目格式无效：“${row.slice(0, 96)}”；每行应为“供应商ID::完整模型ID”。`);
    if (provider.length > SOURCE_MODEL_FIELD_MAX || modelId.length > SOURCE_MODEL_FIELD_MAX) throw new Error(`${label}条目里的供应商 ID 或模型 ID 过长。`);
  }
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
  validateModelList(input.sourceModels, "主模型列表");
  validateModelList(input.handoffModels, "交接模式模型列表");
  if (!Number.isInteger(input.threshold) || input.threshold < 2 || input.threshold > 98 || !Number.isInteger(input.contextThreshold) || input.contextThreshold < 50 || input.contextThreshold > 98) throw new Error("触发阈值须为有效整数：轮次 2–98、上下文占用率 50–98%。");
  const settings = normalize(input);
  const entries = sourceModelEntries(settings);
  if (settings.enabled && settings.compressionMode === "dedicated" && (!entries.length || !settings.compressionProvider || !settings.compressionModelId)) throw new Error("独立摘要模式需要至少一个主模型和完整压缩模型。");
  if (settings.enabled && Boolean(settings.sourceProvider) !== Boolean(settings.sourceModelId)) throw new Error("主模型供应商和完整模型 ID 必须同时填写或同时留空。");
  return settings;
}
// 只按供应商（会话所属服务 UUID）与完整模型 ID 匹配。协议标识由宿主按会话决定，
// 与实际调用适配器可能不同，不能作为拦截条件，否则规则会静默失效。
function matches(model, settings) {
  if (!settings?.enabled || !model) return false;
  const provider = model.configuredProviderId || model.provider;
  return sourceModelEntries(settings).some(entry => entry.provider === provider && entry.modelId === model.id);
}
function systemMatches(model, settings) {
  if (!settings?.enabled || settings.compressionMode !== "system") return false;
  // 只填供应商或只填模型 ID 属于半配置，不能当成“所有主模型”放行。
  if (!sourceModelEntries(settings).length) return !settings.sourceProvider && !settings.sourceModelId;
  return matches(model, settings);
}

function systemTriggerMatches(model, settings, contextThresholdDue = false) {
  return systemMatches(model, settings) || Boolean(settings.enabled && settings.compressionMode === "system" && contextThresholdDue);
}
function signature(settings) { return JSON.stringify(normalize(settings)); }
// 交接模式模型：提供方会拒绝无工具摘要请求（宿主压缩必然失败），因此只做阈值交接、从不摘要压缩。
function handoffModelEntries(settings) {
  return modelEntries(settings && typeof settings === "object" ? settings.handoffModels : "");
}
// none：普通模型；handoff：明确匹配交接模型；pending：模型 ID 命中但会话供应商身份尚未核对（同样不能冒险压缩）。
function handoffMode(model, settings) {
  const entries = handoffModelEntries(settings);
  if (!entries.length || !model || typeof model.id !== "string" || !model.id) return "none";
  const provider = model.configuredProviderId || model.provider;
  if (entries.some(entry => entry.provider === provider && entry.modelId === model.id)) return "handoff";
  if (!model.configuredProviderId && model.provider === "custom" && entries.some(entry => entry.modelId === model.id)) return "pending";
  return "none";
}
module.exports = { RUNTIME_VERSION, DEFAULTS, KEYS, TEXT_KEYS, SOURCE_MODEL_SEPARATOR, SOURCE_MODELS_MAX_ENTRIES, SOURCE_MODELS_MAX_LENGTH,
  normalize, validate, modelEntries, formatModelEntries, sourceModelEntries, handoffModelEntries, handoffMode,
  matches, systemMatches, systemTriggerMatches, signature };