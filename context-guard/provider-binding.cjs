"use strict";
const { createHash } = require("node:crypto");
const { normalize, systemTriggerMatches, sourceModelEntries, handoffModelEntries } = require("./config.cjs");
const MAX_BINDING_AGE_MS = 15000;
const bindingKey = id => createHash("sha256").update(id).digest("hex").slice(0, 24);
function text(value, max = 512) { return typeof value === "string" && value.length > 0 && value.length <= max; }
function bindModel(model, sessionId, binding, now = Date.now(), notBefore = 0) {
  if (!model) return null;
  // 不沿用遥测中缓存的身份；每次重新核对会话、模型和采样时间。
  const result = { provider: model.provider, id: model.id, api: model.api };
  if (binding?.sessionId === sessionId && binding.modelId === model.id && text(binding.providerId, 256)
    && Number.isFinite(binding.observedAt) && binding.observedAt >= notBefore
    && binding.observedAt <= now + 1000 && now - binding.observedAt <= MAX_BINDING_AGE_MS) {
    result.configuredProviderId = binding.providerId;
    result.identityObservedAt = binding.observedAt;
  }
  return result;
}
function matchingIssue(model, settings, contextThresholdDue = false) {
  if (systemTriggerMatches(model, settings, contextThresholdDue)) return null;
  // 只按供应商与完整模型 ID 判断；协议由宿主按会话决定，可能随适配器变化。
  const entries = sourceModelEntries(settings);
  const modelMatches = Boolean(model?.id) && entries.some(entry => entry.modelId === model.id);
  if (modelMatches && !model.configuredProviderId && model.provider === "custom" && !entries.some(entry => entry.provider === "custom")) {
    return { phase: "waitingIdentity", message: "正在核对宿主会话的供应商身份；确认前不会自动压缩。" };
  }
  if (modelMatches) return { phase: "notMatched", message: "当前会话的服务供应商未匹配已配置的主模型，不会自动压缩；手动系统压缩仍可使用。" };
  return { phase: "notMatched", message: "当前会话的模型 ID 未匹配已配置的主模型，不会自动压缩；手动系统压缩仍可使用。" };
}
function createBindingResolver({ getSettings, invoke, writeBindings, now = Date.now }) {
  let records = Object.create(null);
  let attemptedAt = -Infinity;
  let lastRule = null;
  let flight = null;
  let disposed = false;
  async function perform(force) {
    const settings = normalize(await getSettings());
    // 交接模式模型也要解析会话的供应商身份：插件要先核对“是否命中交接列表”，才不会误压缩或误放行。
    const entries = [...sourceModelEntries(settings), ...handoffModelEntries(settings)]
      .filter((entry, index, all) => all.findIndex(other => other.provider === entry.provider && other.modelId === entry.modelId) === index);
    if (disposed || settings.compressionMode !== "system" || !entries.length) return;
    const rule = JSON.stringify(entries.map(entry => [entry.provider, entry.modelId]));
    if (!force && rule === lastRule && now() - attemptedAt < 4000) return;
    lastRule = rule; attemptedAt = now();
    try {
      // 官方摘要接口，无消息正文；不能用 runtime 的通用 custom 标识替代服务 UUID。
      const result = await invoke("session/list", []);
      const rows = Array.isArray(result?.sessions) ? result.sessions : null;
      if (!rows) throw new Error("SESSION_IDENTITIES_UNAVAILABLE");
      const next = Object.create(null);
      const ambiguous = new Set();
      const observedAt = now();
      for (const row of rows) {
        const id = row?.id || row?.sessionId;
        if (!text(id) || !text(row.providerId, 256) || !text(row.modelId, 256)) continue;
        const key = bindingKey(id);
        if (ambiguous.has(key)) continue;
        const prior = next[key];
        if (prior && (prior.providerId !== row.providerId || prior.modelId !== row.modelId)) {
          delete next[key]; ambiguous.add(key); continue;
        }
        next[key] = { sessionId: id, providerId: row.providerId, modelId: row.modelId, observedAt };
      }
      if (disposed) return;
      // 内存保存完整身份索引；跨进程只发布当前规则相关的有界记录。
      const modelIds = new Set(entries.map(entry => entry.modelId));
      const published = Object.create(null);
      for (const [key, value] of Object.entries(next)) {
        if (!modelIds.has(value.modelId)) continue;
        published[key] = value;
        if (JSON.stringify(published).length > 29000) { delete published[key]; break; }
      }
      await writeBindings({ schemaVersion: 1, observedAt, records: published });
      if (!disposed) records = next;
    } catch {
      // 上次成功结果只在短暂有效期内可用，bindModel 会拒绝过期身份。
    }
  }
  function refresh(force = false) {
    if (disposed) return Promise.resolve();
    if (flight) return flight;
    flight = Promise.resolve().then(() => perform(force)).finally(() => { flight = null; });
    return flight;
  }
  return { refresh, get(id) { return records[bindingKey(id)] || null; }, dispose() { disposed = true; records = Object.create(null); } };
}
module.exports = { MAX_BINDING_AGE_MS, bindingKey, bindModel, matchingIssue, createBindingResolver };
