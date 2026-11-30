/* 最近一次完成回复的轻量浮窗；不消费指针事件，不把读数伪装成实时速度。 */
(function () {
  "use strict";
  const bridge = window.pluginBridge || null;
  const VIEW_VERSION = "0.6.0";
  const $ = (id) => document.getElementById(id);
  let timer = null;
  let pending = false;
  let stopped = false;
  let appearance = null;

  function text(id, value) {
    const el = $(id);
    if (el.textContent !== value) el.textContent = value;
    el.title = value;
  }
  function compact(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "0";
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  }
  function duration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (n < 1000) return Math.round(n) + "ms";
    if (n < 60000) return (n / 1000).toFixed(1) + "s";
    const seconds = Math.round(n / 1000);
    return Math.floor(seconds / 60) + "分" + (seconds % 60) + "秒";
  }
  function age(stamp) {
    if (!(Number(stamp) > 0)) return "时间未知";
    const seconds = Math.max(0, Math.floor((Date.now() - stamp) / 1000));
    if (seconds < 60) return "刚刚";
    if (seconds < 3600) return Math.floor(seconds / 60) + " 分钟前";
    if (seconds < 86400) return Math.floor(seconds / 3600) + " 小时前";
    return Math.floor(seconds / 86400) + " 天前";
  }
  function reset(message) {
    text("value", "—");
    $("approx").hidden = true;
    text("stamp", "最近一次 · 非实时");
    text("detail", message);
    text("total", "");
  }
  function shouldReloadForVersion(version) {
    if (!version || version === VIEW_VERSION) return false;
    try {
      const key = "tokenMeter.widget.versionReload";
      if (sessionStorage.getItem(key) === version) return false;
      sessionStorage.setItem(key, version);
      return true;
    } catch { return false; }
  }
  function render(snapshot) {
    const latest = snapshot && snapshot.ok && snapshot.latest;
    if (!latest) {
      const failed = snapshot && !snapshot.ok && !["NO_ACTIVE_SESSION", "NO_REPLIES"].includes(snapshot.reason);
      reset(failed ? "读取失败，等待重试" : "等待首次回复");
      return;
    }
    const speed = Number(latest.tokensPerSecond);
    text("value", Number.isFinite(speed) && speed > 0 ? String(Math.round(speed)) : "—");
    $("approx").hidden = !latest.tokensPerSecondEstimated;
    text("stamp", "最近一次 · " + age(latest.createdMs));
    const elapsed = duration(latest.durationMs);
    text("detail", "输出 " + (latest.outputEstimated ? "≈" : "") + compact(latest.outputTokens) + " tok" + (elapsed ? " · " + elapsed : ""));
    const session = snapshot.session;
    text("total", session ? "会话 " + compact(session.replies) + " 条 · " + compact(session.totals && session.totals.total) + " tok" : "");
  }
  async function poll() {
    if (pending || stopped) return;
    if (!bridge || typeof bridge.invoke !== "function") { reset("pluginBridge 不可用"); return; }
    pending = true;
    try {
      const settings = await bridge.invoke("plugin.getSettings");
      if (stopped) return;
      appearance.fallback(settings && settings.hostAppearance);
      const snapshot = settings && settings.meterSnapshot;
      if (shouldReloadForVersion(snapshot && snapshot.pluginVersion)) { window.location.reload(); return; }
      render(snapshot);
    } catch {
      if (!stopped) reset("读取失败，等待重试");
    } finally { pending = false; }
  }
  function start() {
    if (timer) clearInterval(timer);
    if (!stopped) timer = setInterval(() => void poll(), document.hidden ? 5000 : 1000);
  }
  function boot() {
    appearance = window.TokenMeterAppearance.start(bridge);
    document.addEventListener("visibilitychange", () => { start(); if (!document.hidden) void poll(); });
    window.addEventListener("pagehide", () => { stopped = true; clearInterval(timer); }, { once: true });
    void poll();
    start();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
