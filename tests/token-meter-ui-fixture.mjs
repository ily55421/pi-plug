/* 浏览器夹具只含合成元数据，不连接真实宿主。由 Node 回归脚本序列化进 scratch。 */
export function installFixture(config) {
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const key = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const now = Date.now();
  const names = ["anthropic/claude-sonnet-4-20250514-long-model-name", "openai/gpt-4.1", "google/gemini-2.5-pro", "deepseek/deepseek-chat", "qwen/qwen3-coder-plus"];
  const models = (prefix, factor) => [41, 26, 17, 10, 6].map((share, i) => ({ modelId: prefix + names[i], share, tokens: { total: share * factor }, replies: 80 - i * 11, avgSpeed: 48 + i * 12, peakSpeed: 128 + i * 5, cacheHitRate: 72, days: 3 }));
  const days = Array.from({ length: 90 }, (_, i) => {
    const d = new Date(now); d.setDate(d.getDate() - i);
    const total = 100000 + ((i * 7949) % 1000000);
    return { key: key(d), tokens: { total }, replies: 10 + i, avgSpeed: 50 + i, durationMs: 60000 * (i + 2) };
  });
  const months = Array.from({ length: 12 }, (_, i) => { const d = new Date(now); d.setDate(1); d.setMonth(d.getMonth() - i); return { ...days[i], key: key(d).slice(0, 7) }; });
  const years = Array.from({ length: 3 }, (_, i) => ({ ...days[i], key: String(new Date(now).getFullYear() - i) }));
  const pack = (buckets, prefix) => {
    const detailed = buckets.slice(0, 30).map((b, i) => ({ key: b.key, summary: { tokens: b.tokens, replies: b.replies, avgSpeed: b.avgSpeed, durationMs: b.durationMs }, models: models(prefix + i + "/", 1000), isCurrent: i === 0, empty: false }));
    return { ...detailed[0], buckets: detailed, chart: detailed.slice().reverse().map((b) => ({ key: b.key, total: b.summary.tokens.total, replies: b.summary.replies })) };
  };
  const latest = { id: "demo-0", createdMs: now - 240000, outputTokens: 5423, inputTokens: 128460, reasoningTokens: 2380, cacheReadTokens: 101240, totalTokens: 237503, durationMs: 64200, durationSource: "reported", tokensPerSecond: 84, outputEstimated: false, tokensPerSecondEstimated: false };
  const settings = {
    hostAppearance: { base: "light", locale: "zh-CN", pluginTheme: null },
    meterSnapshot: { ok: true, pluginVersion: config.version, generatedAt: now, source: "transcript", latest, session: { shortId: "a1b2c3d4", modelId: names[0], totals: { total: 6492318 }, replies: 68, subagentReplies: 7, avgTokensPerSecond: 72, peakTokensPerSecond: 126, durationMs: 2473000, cacheHitRate: 78 }, recent: Array.from({ length: 12 }, (_, i) => ({ ...latest, id: "demo-" + i, createdMs: now - 240000 - i * 180000, outputTokens: 5423 - i * 271, tokensPerSecond: 84 - i * 3, isSubagent: i === 2, agentName: i === 2 ? "explorer" : null })), diagnostics: { records: 287 } },
    meterHistory: { ok: true, generatedAt: now, days, months, years, periods: { day: pack(days, "day/"), month: pack(months, "month/"), year: pack(years, "year/") }, totals: { replies: 812, tokens: { total: 48649231, dayTotal: 48149231, compaction: 500000 } }, activeDays: 43, currentStreak: 9, streak: 17,
      heatmap: Array.from({ length: 84 }, (_, i) => { const d = new Date(now); d.setDate(d.getDate() - 83 + i); return { key: key(d), tokens: i % 6 === 0 ? 0 : 18000 + i * 13931, replies: i % 20 }; }) },
  };
  const clock = new Map(); let clockId = 0;
  // 隔离自动轮询的时序，由测试显式触发真实生产回调；setTimeout 保留原生。
  window.setInterval = (callback, ms) => { clock.set(++clockId, { callback, ms }); return clockId; };
  window.clearInterval = (id) => clock.delete(id);
  const fixture = window.__fixture = { config, settings, original: clone(settings), mode: "ok", calls: 0, active: 0, maxActive: 0, delay: 0, errors: [], handlers: new Map(), appearance: { base: "dark", locale: "zh-CN", pluginTheme: null }, direct: config.direct !== false };
  fixture.tick = () => { for (const { callback } of [...clock.values()]) callback(); };
  fixture.emit = (appearance) => { fixture.appearance = appearance; for (const callback of fixture.handlers.get("appearance:changed") || []) callback(appearance); };
  fixture.restore = () => { fixture.settings = clone(fixture.original); fixture.mode = "ok"; fixture.delay = 0; };
  window.addEventListener("error", (event) => fixture.errors.push(event.message || "资源加载失败"));
  window.addEventListener("unhandledrejection", (event) => fixture.errors.push(String(event.reason && event.reason.stack || event.reason)));
  if (config.noBridge) return;
  window.pluginBridge = {
    async invoke(channel) {
      if (channel === "app.getAppearance") { if (!fixture.direct) throw new Error("UNSUPPORTED"); return clone(fixture.appearance); }
      if (channel !== "plugin.getSettings") throw new Error("未允许的测试通道 " + channel);
      fixture.calls++; fixture.active++; fixture.maxActive = Math.max(fixture.maxActive, fixture.active);
      try {
        if (fixture.delay) await new Promise((resolve) => setTimeout(resolve, fixture.delay));
        if (fixture.mode === "error") throw new Error("模拟读取失败");
        return clone(fixture.settings);
      } finally { fixture.active--; }
    },
    on(name, callback) { const listeners = fixture.handlers.get(name) || new Set(); listeners.add(callback); fixture.handlers.set(name, listeners); return () => listeners.delete(callback); },
  };
}

export function runBrowserChecks() {
  const f = window.__fixture;
  const checks = []; const metrics = {};
  const $ = (id) => document.getElementById(id);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
  const assert = (name, condition, detail = "") => { if (!condition) throw new Error(name + (detail ? "：" + detail : "")); checks.push(name); };
  const eq = (name, actual, expected) => assert(name, actual === expected, JSON.stringify({ actual, expected }));
  const refresh = async () => { f.tick(); await pause(f.delay + 20); };
  const keyboard = (node, key) => node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  const bounds = (id) => { const b = $(id).getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), height: Math.round(b.height) }; };
  const fits = (id) => { const e = $(id); return e.scrollWidth <= e.clientWidth + 1; };
  const compact = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : String(n);
  const contrast = (foreground, background) => {
    const lum = (rgb) => { const v = rgb.match(/[\d.]+/g).slice(0, 3).map((value) => { const n = Number(value) / 255; return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4; }); return .2126 * v[0] + .7152 * v[1] + .0722 * v[2]; };
    const a = lum(foreground), b = lum(background); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  };
  const custom = { base: "dark", locale: "zh-CN", pluginTheme: { id: "plugin:test:palette", base: "dark", css: ':root { --ds-bg-primary: #102030; --ds-bg-secondary: #182b3c; --ds-text-primary: #eeeeee; --ds-accent: #aabbcc; --forbidden: red; } :root[data-theme="light"] { --ds-accent: #ff0000; } body { display: none; --ds-bg-primary: #ff0000; }', variablesCss: ':root { --ds-accent: #bbccdd; --ds-text-muted: url("https://invalid.test/x"); }' } };
  const checkThemes = async () => {
    eq("初始主题优先级", document.documentElement.dataset.base, f.direct ? "dark" : "light");
    f.emit(custom); await pause();
    eq("自定义主题根变量", document.documentElement.style.getPropertyValue("--ds-bg-primary"), "#102030");
    eq("主题变量层优先", document.documentElement.style.getPropertyValue("--ds-accent"), "#bbccdd");
    eq("非白名单变量丢弃", document.documentElement.style.getPropertyValue("--forbidden"), "");
    eq("资源型颜色丢弃", document.documentElement.style.getPropertyValue("--ds-text-muted"), "");
    assert("不注入宿主选择器", getComputedStyle(document.body).display !== "none");
    f.emit({ base: "dark", locale: "zh-CN", pluginTheme: { base: "dark", css: ':root[data-theme="dark"] { --ds-bg-primary: #000000; --ds-accent: #000000; } :root { --ds-bg-primary: #ffffff; --ds-accent: #123456 !important; } :root { --ds-accent: #ffffff; }', variablesCss: ':root { --ds-bg-primary: #ffffff; --ds-accent: #ffffff; }' } });
    eq("主题选择器优先级", document.documentElement.style.getPropertyValue("--ds-bg-primary"), "#000000");
    eq("主题important优先级", document.documentElement.style.getPropertyValue("--ds-accent"), "#123456");
    f.emit(custom);
    await refresh(); eq("旧设置不覆盖主题事件", document.documentElement.dataset.base, "dark");
    f.emit({ base: "light", locale: "zh-CN", pluginTheme: null }); await pause();
    eq("移除主题清理变量", document.documentElement.style.getPropertyValue("--ds-accent"), "");
    eq("移除主题回到浅色", document.documentElement.dataset.base, "light");
  };
  async function panel() {
    eq("默认总览页", $("overviewTab").getAttribute("aria-selected"), "true");
    eq("默认最近速度", $("heroValue").textContent, "84");
    eq("正常状态不占高度", bounds("stateBox").height, 0);
    assert("非活动页真正隐藏", bounds("trendsPanel").height === 0 && bounds("modelsPanel").height === 0 && bounds("historyControls").height === 0);
    metrics.session = bounds("sessionCard"); metrics.latest = bounds("latestCard");
    assert("首屏包含本会话摘要", metrics.session.bottom <= innerHeight, JSON.stringify(metrics.session));
    eq("最近回复默认五条", $("recentList").children.length, 5);
    $("recentMore").click(); eq("展开全部最近回复", $("recentList").children.length, 12);
    await refresh(); eq("刷新保留展开", $("recentList").children.length, 12);
    $("recentMore").click(); eq("收起最近回复", $("recentList").children.length, 5);
    $("overviewTab").focus(); keyboard($("overviewTab"), "ArrowRight");
    eq("页签方向键切换", $("trendsTab").getAttribute("aria-selected"), "true");
    eq("页签方向键焦点", document.activeElement.id, "trendsTab");
    keyboard($("trendsTab"), "End"); eq("页签End", document.activeElement.id, "modelsTab");
    keyboard($("modelsTab"), "Home"); eq("页签Home", document.activeElement.id, "overviewTab");
    $("trendsTab").click();
    eq("日图默认窗口", all(".chart-bar").length, innerWidth <= 420 ? 14 : 30);
    document.querySelector('[data-days="30"]').click(); eq("切换30日", all(".chart-bar").length, 30);
    assert("30日柱状图无横向溢出", fits("chart"));
    assert("图表日期轴可见", $("axisStart").textContent && $("axisEnd").textContent);
    const bar = all(".chart-bar").at(-2); const chosenKey = bar.dataset.key;
    const bucket = f.settings.meterHistory.periods.day.buckets.find((b) => b.key === chosenKey);
    bar.focus(); bar.click();
    eq("历史日期明确", $("rangeLabel").textContent, "统计范围 " + chosenKey);
    eq("历史用量联动", $("scopeTotal").textContent, compact(bucket.summary.tokens.total));
    eq("历史回复条数联动", $("scopeReplies").textContent, String(bucket.summary.replies));
    eq("历史选中语义", bar.getAttribute("aria-pressed"), "true");
    const before = bar; await refresh();
    assert("轮询保留选中DOM和焦点", before.isConnected && document.activeElement === before && before.getAttribute("aria-pressed") === "true");
    $("modelsTab").click();
    eq("模型页共享历史日期", $("modelsRange").textContent, "统计范围 " + chosenKey);
    eq("模型随历史联动", document.querySelector(".model-name").textContent, bucket.models[0].modelId);
    eq("长模型名称可查看", document.querySelector(".model-name").title, bucket.models[0].modelId);
    assert("模型占比环默认折叠", !$("modelRingDetails").open);
    $("modelRingDetails").open = true; await pause(30);
    eq("模型弧段数量", all("#modelRing circle").length, 5);
    eq("不再绘制密集刻度", all("#modelRing line").length, 0);
    $("trendsTab").click(); $("resetPeriod").click();
    eq("返回今天", $("rangeLabel").textContent, "统计范围 " + f.settings.meterHistory.periods.day.key);
    document.querySelector('[data-scope="month"]').click();
    eq("月图粒度", $("chartTitle").textContent, "每月消耗趋势");
    eq("月度用量", $("scopeTotal").textContent, compact(f.settings.meterHistory.periods.month.summary.tokens.total));
    $("modelsTab").click(); assert("月度模型来源", document.querySelector(".model-name").textContent.startsWith("month/"));
    document.querySelector('[data-scope="year"]').click(); assert("年度模型来源", document.querySelector(".model-name").textContent.startsWith("year/"));
    $("trendsTab").click(); document.querySelector('[data-scope="day"]').click();
    eq("明细默认14行", all("#boardBody tr").length, 14);
    $("boardMore").click(); eq("明细可展开全部", all("#boardBody tr").length, 90);
    assert("窄表不横向溢出", fits("boardTable"));
    window.scrollTo(0, document.documentElement.scrollHeight);
    assert("长明细页签保持可见", $("viewTabs").getBoundingClientRect().top >= 0);
    $("modelsTab").click(); eq("切换视图回到顶部", window.scrollY, 0);
    $("trendsTab").click();
    const old = all(".period-button").at(-1); old.focus(); old.click();
    eq("历史明细可键盘聚焦", document.activeElement, old);
    eq("旧周期四指标可查看", $("rangeLabel").textContent, "统计范围 " + old.dataset.key);
    $("modelsTab").click(); assert("旧周期无模型明确说明", $("modelList").textContent.includes("未发布模型明细"));
    $("trendsTab").click(); $("resetPeriod").click();
    const cells = all(".heatmap-cell:not(.is-padding)");
    eq("热力图84个真实日格", cells.length, 84);
    assert("热力图固定面积", cells.every((e) => e.getBoundingClientRect().width === 12 && e.getBoundingClientRect().height === 12));
    assert("热力图无横向溢出", fits("heatmap"));
    const originalDays = f.settings.meterHistory.days;
    const removed = originalDays[89].key; document.querySelector('.period-button[data-key="' + removed + '"]').click();
    f.settings.meterHistory.days = originalDays.slice(0, 89); await refresh();
    assert("失效选择明确重置", $("historyState").textContent.includes("已返回"));
    f.restore(); f.settings.meterSnapshot = { ok: false, reason: "NO_ACTIVE_SESSION" }; await refresh();
    eq("空会话不保留旧速度", $("heroValue").textContent, "—");
    assert("空会话仍能查看历史", all("#boardBody tr").length > 0 && !$("historyControls").hidden);
    f.settings.meterHistory = { ok: false, error: "模拟历史错误" }; await refresh();
    eq("历史错误清空图表", all(".chart-bar").length, 0);
    eq("历史错误清空表格", all("#boardBody tr").length, 0);
    eq("历史错误清空模型", all(".model-row").length, 0);
    f.restore(); await refresh(); f.mode = "error"; await refresh();
    eq("读取失败清空会话", $("valSessionTotal").textContent, "—");
    eq("读取失败清空历史", all(".chart-bar").length, 0);
    f.restore(); await refresh(); eq("失败恢复", $("heroValue").textContent, "84");
    f.delay = 120; const calls = f.calls; f.tick(); f.tick(); f.tick();
    await pause(20); assert("请求期间禁用刷新", $("refreshBtn").disabled);
    await pause(150); eq("请求去重", f.calls - calls, 1); eq("无并发重复请求", f.maxActive, 1);
    assert("finally恢复按钮", !$("refreshBtn").disabled && $("refreshBtn").getAttribute("aria-busy") === "false");
    f.delay = 0; await checkThemes();
    $("overviewTab").click();
    const light = contrast(getComputedStyle($("heroSub")).color, getComputedStyle($("hero")).backgroundColor);
    assert("浅色辅助文字对比度", light >= 4.5, String(light)); metrics.lightContrast = Number(light.toFixed(2));
    f.emit({ base: "dark", locale: "zh-CN", pluginTheme: null });
    const dark = contrast(getComputedStyle($("heroSub")).color, getComputedStyle($("hero")).backgroundColor);
    assert("深色辅助文字对比度", dark >= 4.5, String(dark)); metrics.darkContrast = Number(dark.toFixed(2));
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) eq("减少动画偏好", getComputedStyle(document.querySelector(".item")).animationName, "none");
    assert("页面无横向溢出", document.documentElement.scrollWidth <= innerWidth + 1);
    metrics.viewport = { width: innerWidth, height: innerHeight };
    const view = new URLSearchParams(parent.location.search).get("view");
    if (view === "trends" || view === "models") $(view + "Tab").click();
    if (new URLSearchParams(parent.location.search).get("light") === "1") f.emit({ base: "light", locale: "zh-CN", pluginTheme: null });
  }
  async function widget() {
    eq("浮窗最近一次速度", $("value").textContent, "84");
    assert("浮窗显示读数年龄", $("stamp").textContent.includes("分钟前"));
    eq("非估算不显示约号", getComputedStyle($("approx")).display, "none");
    assert("保留整窗拖动约定", getComputedStyle(document.body).pointerEvents === "none");
    eq("页面底保持透明", getComputedStyle(document.body).backgroundColor, "rgba(0, 0, 0, 0)");
    assert("浮窗排版不超高度", $("total").getBoundingClientRect().bottom <= innerHeight);
    f.settings.meterSnapshot.latest = { ...f.settings.meterSnapshot.latest, id: "large", outputTokens: 125423, tokensPerSecond: 999, durationMs: 642000, tokensPerSecondEstimated: true, outputEstimated: true };
    await refresh(); eq("大读数更新", $("value").textContent, "999");
    assert("估算约号可见", !$("approx").hidden); assert("长数字摘要无溢出", fits("detail") && fits("total"));
    f.mode = "error"; await refresh(); eq("读取失败清除旧读数", $("value").textContent, "—");
    eq("读取失败清除会话", $("total").textContent, "");
    f.restore(); await refresh(); eq("恢复读取", $("value").textContent, "84");
    f.settings.meterSnapshot = { ok: false, reason: "SCAN_FAILED" }; await refresh();
    eq("失败快照明确错误", $("detail").textContent, "读取失败，等待重试");
    eq("失败快照清除旧速度", $("value").textContent, "—");
    f.restore(); await refresh();
    f.delay = 120; const calls = f.calls; f.tick(); f.tick(); f.tick(); await pause(150);
    eq("浮窗请求去重", f.calls - calls, 1); eq("浮窗无并发读取", f.maxActive, 1); f.delay = 0;
    await checkThemes(); f.emit({ base: "dark", locale: "zh-CN", pluginTheme: null });
    metrics.viewport = { width: innerWidth, height: innerHeight };
  }
  async function run() {
    try {
      await pause(50);
      eq("真实目标视口宽度", innerWidth, f.config.width);
      if (f.config.noBridge) {
        eq("无桥接不残留速度", $("heroValue").textContent, "—");
        assert("无桥接显示明确错误", $("stateBody").textContent.includes("pluginBridge"));
      } else if (f.config.widget) await widget();
      else await panel();
      eq("无运行时异常", f.errors.length, 0);
      parent.document.getElementById("result").textContent = JSON.stringify({ ok: true, checks, metrics });
    } catch (error) {
      parent.document.getElementById("result").textContent = JSON.stringify({ ok: false, checks, metrics, error: String(error.stack || error), runtimeErrors: f.errors });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run, { once: true });
  else void run();
}
