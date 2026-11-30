"use strict";

// 这些是插件自身的保守预算，不代表宿主的实际容量上限。
const LIMITS = Object.freeze({
  MAX_RECORDS: 200,
  MAX_HISTORY: 100,
  MAX_TEXT: 2000,
  MAX_EVIDENCE: 600,
  MAX_SEMANTIC_KEY: 128,
  MAX_QUERY: 512,
  MAX_RECALL: 5,
  RECALL_BUDGET: 4500,
  MAX_STATE_BYTES: 1024 * 1024,
  MAX_SCOPE_BYTES: 512 * 1024,
  MAX_RECORD_BYTES: 64 * 1024,
  REVOCATION_RESERVE_BYTES: 128 * 1024,
  MAX_INDEX_SCOPES: 4,
});
const CATEGORIES = Object.freeze(["preference", "personal", "goal", "task", "project", "temporary"]);
const STATUSES = Object.freeze(["confirmed", "candidate", "rejected", "revoked"]);
const LONG_TERM = new Set(["preference", "personal", "goal"]);
const KEY_STATE = "memoryState";
const normalize = (value) => String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const owns = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const memoryError = (code, message) => Object.assign(new Error(message), { code });
const ok = (value) => ({ ok: true, ...value });
const fail = (code, message) => ({ ok: false, code, message });
const jsonBytes = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const newId = () => "m_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
function classify(category) {
  const cat = CATEGORIES.includes(category) ? category : "project";
  return { category: cat, layer: LONG_TERM.has(cat) ? "L3" : "L2" };
}
function readText(value) {
  if (typeof value !== "string" || !value.trim()) throw memoryError("MEMORY_TEXT_REQUIRED", "text 必须是非空字符串。");
  const text = value.trim();
  if (text.length > LIMITS.MAX_TEXT) throw memoryError("MEMORY_TEXT_TOO_LONG", `text 超过 ${LIMITS.MAX_TEXT} 字符。`);
  return text;
}
function readQuery(value, optional = false) {
  if (optional && value === undefined) return "";
  if (typeof value !== "string" || !value.trim()) throw memoryError("MEMORY_QUERY_REQUIRED", "query 必须是非空字符串。");
  if (value.length > LIMITS.MAX_QUERY) throw memoryError("MEMORY_QUERY_TOO_LONG", `query 超过 ${LIMITS.MAX_QUERY} 字符。`);
  return value.normalize("NFKC").trim();
}
function readSemanticKey(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw memoryError("MEMORY_SEMANTIC_KEY_INVALID", "semanticKey 必须是非空字符串。");
  const key = normalize(value);
  if (value.length > LIMITS.MAX_SEMANTIC_KEY || key.length > LIMITS.MAX_SEMANTIC_KEY) {
    throw memoryError("MEMORY_SEMANTIC_KEY_TOO_LONG", `semanticKey 超过 ${LIMITS.MAX_SEMANTIC_KEY} 字符；请使用简短稳定的主题键。`);
  }
  return key;
}
function readId(value) {
  if (typeof value !== "string" || !value.trim()) throw memoryError("MEMORY_ID_REQUIRED", "缺少有效的 id。");
  if (value.length > 200) throw memoryError("MEMORY_ARGUMENT_INVALID", "id 过长。");
  return value;
}
function readRevision(value) {
  if (!Number.isInteger(value) || value < 1) throw memoryError("MEMORY_REVISION_REQUIRED", "expectedRevision 必须是正整数。");
  return value;
}
function readOffset(value) {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) throw memoryError("MEMORY_ARGUMENT_INVALID", "分页偏移必须是非负安全整数。");
  return value;
}
// manifest 是工具契约的唯一来源；这里补上假宿主和旧宿主也必须遵守的运行期边界。
function validateArgs(args, schema) {
  if (!isObject(args)) throw memoryError("MEMORY_ARGUMENT_INVALID", "工具参数必须是对象。");
  for (const key of Object.keys(args)) {
    if (!owns(schema.properties, key)) throw memoryError("MEMORY_ARGUMENT_INVALID", `未知参数：${key}。`);
    const property = schema.properties[key];
    if (property.enum && !property.enum.includes(args[key])) {
      const code = key === "status" ? "MEMORY_STATUS_INVALID" : "MEMORY_ARGUMENT_INVALID";
      throw memoryError(code, `${key} 不在允许范围内。`);
    }
    if (property.type === "string" && typeof args[key] !== "string") {
      throw memoryError("MEMORY_ARGUMENT_INVALID", `${key} 必须是字符串。`);
    }
    if (property.type === "integer" && (!Number.isSafeInteger(args[key]) ||
      (property.minimum !== undefined && args[key] < property.minimum) ||
      (property.maximum !== undefined && args[key] > property.maximum))) {
      throw memoryError(key === "expectedRevision" ? "MEMORY_REVISION_REQUIRED" : "MEMORY_ARGUMENT_INVALID", `${key} 必须是允许范围内的整数。`);
    }
  }
}
module.exports = { ...LIMITS, LIMITS, CATEGORIES, STATUSES, KEY_STATE, normalize, isObject, owns, memoryError, ok, fail, jsonBytes, newId, classify, readText, readQuery, readSemanticKey, readId, readRevision, readOffset, validateArgs };
