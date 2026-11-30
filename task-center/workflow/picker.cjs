"use strict";

const { randomUUID } = require("node:crypto");
const { fail, record } = require("./core.cjs");
const PREFIX = "taskCenter.workflow.picker.";
// 宿主 Composer 转换预算为 110 秒；提前结束，避免宿主先超时而插件仍持有挂起选择。
const DEFAULT_TIMEOUT_MS = 100000;

// 一次只保留一个挂起选择：面板只能回传令牌与快捷消息 id，正文始终取自插件侧快照。
function createPicker({ ui, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  let current = null;
  function settle(entry, value, error) {
    if (!entry || entry.done) return false;
    entry.done = true;
    clearTimeout(entry.timer);
    if (current === entry) current = null;
    error ? entry.reject(error) : entry.resolve(value);
    return true;
  }
  async function closePanel() {
    try { await ui()?.closePanel?.(); } catch { /* 面板可能已被用户关闭。 */ }
  }
  async function pick(snippets, { title } = {}) {
    // 新请求取代旧请求：旧转换按取消处理，草稿保持原样。
    settle(current, null);
    const entry = { token: randomUUID(), snippets: snippets.map(({ id, title: name, text }) => ({ id, title: name, text })), done: false };
    entry.expiresAt = Date.now() + timeoutMs;
    const result = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
    entry.timer = setTimeout(() => {
      if (settle(entry, null, Object.assign(new Error("快捷消息选择超时，草稿未修改；请重新选择。"), { code: "WORKFLOW_PICKER_TIMEOUT" }))) void closePanel();
    }, timeoutMs);
    entry.timer.unref?.();
    current = entry;
    try {
      const host = ui();
      if (typeof host?.openPanel !== "function") fail("WORKFLOW_PICKER_UNAVAILABLE", "宿主不支持快捷消息选择面板，草稿未修改。");
      await host.openPanel(title ? { title } : undefined);
    } catch (error) {
      const failure = error?.code === "WORKFLOW_PICKER_UNAVAILABLE" ? error
        : Object.assign(new Error("无法打开快捷消息选择面板，草稿未修改。"), { code: "WORKFLOW_PICKER_UNAVAILABLE" });
      settle(entry, null, failure);
    }
    return result;
  }
  function tokenOf(payload) {
    if (!record(payload) || typeof payload.token !== "string" || !payload.token || payload.token.length > 64) fail("WORKFLOW_INVALID_ARGUMENT", "选择面板参数无效。");
    return payload.token;
  }
  async function invoke(channel, payload) {
    if (channel === PREFIX + "pending") {
      if (payload !== undefined && (!record(payload) || Object.keys(payload).length)) fail("WORKFLOW_INVALID_ARGUMENT", "读取待选请求不接受其他参数。");
      if (!current) return { ok: true, pending: false };
      return { ok: true, pending: true, token: current.token, snippets: current.snippets.map((item) => ({ ...item })), expiresAt: current.expiresAt };
    }
    if (channel === PREFIX + "choose") {
      const token = tokenOf(payload);
      if (Object.keys(payload).some((key) => !["token", "id"].includes(key)) || typeof payload.id !== "string") fail("WORKFLOW_INVALID_ARGUMENT", "选择面板参数无效。");
      if (!current || current.token !== token) fail("WORKFLOW_PICKER_STALE", "该选择请求已结束，请重新从输入框打开快捷消息。");
      if (!current.snippets.some((item) => item.id === payload.id)) fail("WORKFLOW_INVALID_SNIPPET", "未找到选择的快捷消息，草稿未修改。");
      settle(current, payload.id);
      void closePanel();
      return { ok: true };
    }
    if (channel === PREFIX + "cancel") {
      const token = tokenOf(payload);
      if (Object.keys(payload).some((key) => key !== "token")) fail("WORKFLOW_INVALID_ARGUMENT", "选择面板参数无效。");
      // 已结束的令牌按幂等处理：面板关闭时的兜底取消不会影响新请求。
      const cancelled = !!current && current.token === token && settle(current, null);
      return { ok: true, cancelled };
    }
    fail("UNKNOWN_CHANNEL", "不支持的选择面板接口。");
  }
  function dispose() {
    if (settle(current, null)) void closePanel();
  }
  return { pick, invoke, dispose, get pending() { return !!current; } };
}
module.exports = { createPicker, PREFIX, DEFAULT_TIMEOUT_MS };
