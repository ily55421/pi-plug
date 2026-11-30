/*
 * Token 计量：只读视图。仅轮询 plugin.getSettings，不写设置、不读取数据库。
 * 静态控件只绑定一次；列表按 key 增量更新，避免轮询打断焦点与展开状态。
 */
(function () {
  "use strict";

  const VIEW_VERSION = "0.6.0";
  const POLL_MS = 1500;
  const POLL_HIDDEN_MS = 6000;
  const TABLE_LIMIT = 14;
  const SCOPES = ["day", "month", "year"];
  const VIEWS = ["overview", "trends", "models"];
  const SCOPE_NAMES = { day: "今天", month: "本月", year: "今年" };
  const CHART_TITLES = { day: "每日消耗趋势", month: "每月消耗趋势", year: "每年消耗趋势" };
  const bridge = window.pluginBridge || null;
  const $ = (id) => document.getElementById(id);
  const array = (value) => Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : [];
  const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
  const total = (item) => number(item && item.tokens && item.tokens.total);
  const state = {
    view: "overview", scope: "day", selectedKey: null,
    snapshot: null, history: null, status: "loading", message: "",
    days: window.innerWidth <= 420 ? 14 : 30, daysExplicit: false,
    recentExpanded: false, tableExpanded: { day: false, month: false, year: false },
    pollTimer: null, inflight: null, appearanceController: null,
    overviewKey: null, recentKey: null, boardKey: null, heatmapKey: null, ringKey: null,
    chartEntries: [], bucketMap: new Map(), models: [], lastSessionKey: null, rangeNotice: "",
  };

  function setText(id, value) { setNodeText($(id), value); }
  function setNodeText(node, value) {
    const text = String(value == null ? "" : value);
    if (node && node.textContent !== text) node.textContent = text;
  }
  function attr(node, name, value) {
    const text = String(value);
    if (node.getAttribute(name) !== text) node.setAttribute(name, text);
  }
  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function compact(value) {
    const n = Math.max(0, number(value));
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  }
  function thousands(value) {
    return value == null || !Number.isFinite(Number(value)) ? "—" : Math.round(Number(value)).toLocaleString("en-US");
  }
  function formatDuration(ms) {
    const n = number(ms);
    if (n <= 0) return "—";
    if (n < 1000) return Math.round(n) + "ms";
    if (n < 60000) return (n / 1000).toFixed(1) + "s";
    const seconds = Math.round(n / 1000);
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + "分" + (seconds % 60) + "秒";
    return Math.floor(minutes / 60) + "小时" + (minutes % 60) + "分";
  }
  function speedText(value, unit) {
    const n = number(value);
    return n > 0 ? Math.round(n) + (unit ? " tok/s" : "") : "—";
  }
  function localDay(date) {
    return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
  }
  function today() { return localDay(new Date()); }
  function parseDay(key) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(key))) return null;
    const parts = key.split("-").map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2], 12);
    return localDay(d) === key ? d : null;
  }
  function dayOffset(key, offset) {
    const d = parseDay(key);
    if (!d) return key;
    d.setDate(d.getDate() + offset);
    return localDay(d);
  }
  function currentKey() { return today().slice(0, state.scope === "day" ? 10 : state.scope === "month" ? 7 : 4); }
  function validKey(key) {
    if (typeof key !== "string") return false;
    if (state.scope === "day") return Boolean(parseDay(key));
    return state.scope === "month" ? /^\d{4}-(0[1-9]|1[0-2])$/.test(key) : /^\d{4}$/.test(key);
  }
  function formatStamp(ms, full) {
    const d = new Date(number(ms));
    if (!number(ms) || Number.isNaN(d.getTime())) return "—";
    return (full ? localDay(d) : (d.getMonth() + 1) + "月" + d.getDate() + "日") + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  function relativeTime(ms) {
    const elapsed = Date.now() - number(ms);
    if (!number(ms)) return "时间未知";
    if (elapsed < -60000) return "记录时间 " + formatStamp(ms, true);
    if (elapsed < 60000) return "刚刚";
    if (elapsed < 3600000) return Math.floor(elapsed / 60000) + " 分钟前";
    if (elapsed < 86400000) return Math.floor(elapsed / 3600000) + " 小时前";
    return Math.floor(elapsed / 86400000) + " 天前";
  }
  function announce(text) { setText("selectionNotice", text); }

  /** 已存在的元素不 detach；新增/移除只影响对应 key。 */
  function reconcile(host, items, keyOf, create, update, fallback) {
    const nodes = new Map(Array.from(host.children, (node) => [node.dataset.renderKey, node]));
    const active = document.activeElement;
    let cursor = host.firstElementChild;
    items.forEach((item, index) => {
      const key = String(keyOf(item, index));
      let node = nodes.get(key);
      if (!node) {
        node = create(item, index);
        node.dataset.renderKey = key;
        node.style.setProperty("--enter-delay", Math.min(index, 4) * 24 + "ms");
      }
      nodes.delete(key);
      update(node, item, index);
      if (node !== cursor) host.insertBefore(node, cursor);
      cursor = node.nextElementSibling;
    });
    let lostFocus = false;
    for (const node of nodes.values()) {
      if (node === active || node.contains(active)) lostFocus = true;
      node.remove();
    }
    if (lostFocus) {
      const target = fallback || $("refreshBtn");
      target.focus({ preventScroll: true });
      announce("当前聚焦的记录已不在数据中，焦点已返回操作区。");
    } else if (active && active.isConnected && document.activeElement !== active && active !== document.body) {
      active.focus({ preventScroll: true });
    }
  }

  function shouldReloadForVersion(version) {
    if (!version || version === VIEW_VERSION) return false;
    try {
      const key = "tokenMeter.versionReload";
      if (sessionStorage.getItem(key) === version) return false;
      sessionStorage.setItem(key, version);
      return true;
    } catch { return false; }
  }

  /* 顶层页签只改属性；不随数据重建。 */
  function showView(view, focus) {
    if (!VIEWS.includes(view)) return;
    const changed = view !== state.view;
    state.view = view;
    for (const name of VIEWS) {
      const tab = $(name === "trends" ? "trendsTab" : name + "Tab");
      const selected = name === view;
      attr(tab, "aria-selected", selected);
      tab.tabIndex = selected ? 0 : -1;
      $(name + "Panel").hidden = !selected;
      if (selected && focus) tab.focus();
    }
    $("historyControls").hidden = view === "overview";
    renderState();
    if (view === "models") renderModelRing();
    if (changed) window.scrollTo({ top: 0, behavior: "instant" });
  }
  function renderState() {
    $("stateBox").hidden = state.status === "ok" || (state.view !== "overview" && state.status !== "error");
    if (state.status === "loading") {
      setText("stateTitle", "正在读取本地记录…");
      setText("stateBody", "当前会话尚未发布统计；历史记录可独立查看。");
    } else if (state.status === "empty") {
      setText("stateTitle", "当前会话暂无回复");
      setText("stateBody", state.message || "完成一次模型回复后显示会话用量；已有历史可在趋势和模型中查看。");
    } else if (state.status === "error") {
      setText("stateTitle", "无法读取当前数据");
      setText("stateBody", state.message || "请稍后重试，旧会话指标已清空。");
    }
  }
  function renderHeroTime(latest) {
    setText("heroTime", latest ? relativeTime(latest.createdMs) : state.status === "error" ? "数据不可用" : "等待首次回复");
    $("heroTime").title = latest ? formatStamp(latest.createdMs, true) : "";
    const date = new Date(number(latest && latest.createdMs));
    if (latest && number(latest.createdMs) && !Number.isNaN(date.getTime())) attr($("heroTime"), "datetime", date.toISOString());
    else $("heroTime").removeAttribute("datetime");
  }
  function renderOverview() {
    const snapshot = state.status === "ok" ? state.snapshot : null;
    const latest = snapshot && snapshot.latest;
    const session = snapshot && snapshot.session;
    renderHeroTime(latest);
    const key = JSON.stringify([snapshot, state.status]);
    if (key !== state.overviewKey) {
      state.overviewKey = key;
      const head = session ? [session.modelId || "未知模型", session.shortId].filter(Boolean).join(" · ") : state.status === "error" ? "读取失败" : "暂无当前会话";
      setText("headStatus", head);
      $("headStatus").title = head;
      setText("heroValue", latest ? speedText(latest.tokensPerSecond, false) : "—");
      $("heroApprox").hidden = !(latest && latest.tokensPerSecondEstimated);
      const bits = latest ? [latest.outputEstimated ? "输出为估算" : "", latest.durationSource === "reported" ? "宿主记录用时" : "用时为估算", latest.isSubagent ? "子智能体回复" : ""].filter(Boolean) : [];
      setText("heroSub", bits.join(" · "));
      setText("latestNote", latest ? formatStamp(latest.createdMs, false) : "暂无记录");
      const values = latest ? [(latest.outputEstimated ? "≈" : "") + thousands(latest.outputTokens), thousands(latest.inputTokens), thousands(latest.reasoningTokens), thousands(latest.cacheReadTokens), formatDuration(latest.durationMs), thousands(latest.totalTokens)] : Array(6).fill("—");
      ["valOut", "valIn", "valReasoning", "valCacheRead", "valDuration", "valTotal"].forEach((id, i) => setText(id, values[i]));
      setText("sessionNote", session && session.shortId ? "会话 " + session.shortId : "暂无记录");
      setText("valSessionTotal", session ? compact(session.totals && session.totals.total) + " tok" : "—");
      setText("valReplies", session ? thousands(session.replies) : "—");
      $("valReplies").title = session && number(session.subagentReplies) ? "含子智能体 " + thousands(session.subagentReplies) + " 条回复" : "";
      $("sessionSubagents").hidden = !(session && number(session.subagentReplies));
      setText("sessionSubagents", session && number(session.subagentReplies) ? "含子智能体 " + thousands(session.subagentReplies) + " 条" : "");
      setText("valAvg", session ? speedText(session.avgTokensPerSecond, true) : "—");
      setText("valPeak", session ? speedText(session.peakTokensPerSecond, true) : "—");
      setText("valSessionDuration", session ? formatDuration(session.durationMs) : "—");
      setText("valCacheRate", session && Number.isFinite(session.cacheHitRate) ? session.cacheHitRate + "%" : "—");
      const diag = snapshot && snapshot.diagnostics || {};
      const sqlite = snapshot && snapshot.sqlite || {};
      const foot = ["本地统计", "v" + VIEW_VERSION];
      if (snapshot) {
        foot.push("来源 " + (snapshot.source || "transcript"), "刷新 " + formatStamp(snapshot.generatedAt, false));
        if (sqlite.remainder && sqlite.remainder.turns > 0) foot.push("数据库补入 " + sqlite.remainder.turns + " 轮");
        if (number(diag.records) > 0) foot.push("解析 " + diag.records + " 条");
      }
      setText("foot", foot.join(" · "));
    }
    renderRecent(snapshot);
  }
  function renderRecent(snapshot) {
    const recent = array(snapshot && snapshot.recent);
    const key = JSON.stringify([recent, snapshot && snapshot.latest && snapshot.latest.id, state.recentExpanded]);
    if (key === state.recentKey) return;
    state.recentKey = key;
    const visible = state.recentExpanded ? recent : recent.slice(0, 5);
    setText("recentNote", recent.length ? "共 " + recent.length + " 条" : "暂无记录");
    $("recentMore").hidden = recent.length <= 5;
    attr($("recentMore"), "aria-expanded", state.recentExpanded);
    setText("recentMore", state.recentExpanded ? "收起至最近 5 条" : "展开全部 " + recent.length + " 条回复");
    reconcile($("recentList"), visible.length ? visible : [{ empty: true }], (entry, i) => entry.empty ? "empty" : entry.id != null ? "id:" + entry.id : "time:" + entry.createdMs + ":" + i, (entry) => {
      if (entry.empty) return make("div", "item model-empty");
      const node = make("div", "item");
      node._parts = [make("time", "item-time"), make("span", "item-speed"), make("span", "item-out"), make("span", "item-meta")];
      node.append(...node._parts);
      return node;
    }, (node, entry, index) => {
      if (entry.empty) { setNodeText(node, "暂无记录"); return; }
      const [time, speed, output, meta] = node._parts;
      node.classList.toggle("is-latest", index === 0 && snapshot && snapshot.latest && entry.id === snapshot.latest.id);
      setNodeText(time, formatStamp(entry.createdMs, false));
      time.title = formatStamp(entry.createdMs, true);
      setNodeText(speed, (entry.tokensPerSecondEstimated && number(entry.tokensPerSecond) > 0 ? "≈" : "") + speedText(entry.tokensPerSecond, true));
      setNodeText(output, "输出 " + (entry.outputEstimated ? "≈" : "") + thousands(entry.outputTokens) + " tok");
      const bits = ["用时 " + formatDuration(entry.durationMs), "输入 " + thousands(entry.inputTokens), "推理 " + thousands(entry.reasoningTokens)];
      if (number(entry.cacheReadTokens) > 0) bits.push("缓存读取 " + thousands(entry.cacheReadTokens));
      if (entry.isSubagent) bits.push("子智能体" + (entry.agentName ? " " + entry.agentName : ""));
      setNodeText(meta, bits.join(" · "));
    }, $("recentMore").hidden ? $("refreshBtn") : $("recentMore"));
  }

  /* 范围与统计源统一：绝不把最近一个历史桶标成今天。 */
  function historyOK() { return Boolean(state.history && state.history.ok); }
  function periodData() { return historyOK() && state.history.periods && state.history.periods[state.scope] || null; }
  function rawBuckets() {
    if (!historyOK()) return [];
    const field = state.scope === "day" ? "days" : state.scope === "month" ? "months" : "years";
    return array(state.history[field]).filter((bucket) => validKey(bucket.key));
  }
  function emptyBucket(key) {
    return { key, summary: { tokens: { total: 0 }, replies: 0, avgSpeed: null, durationMs: 0 }, models: [], empty: true, modelsAvailable: true };
  }
  function rebuildBuckets() {
    const map = new Map();
    for (const bucket of rawBuckets()) map.set(bucket.key, { key: bucket.key, summary: bucket.summary || bucket, models: array(bucket.models), modelsAvailable: Array.isArray(bucket.models) });
    const pack = periodData();
    if (pack) {
      for (const bucket of array(pack.buckets)) {
        if (validKey(bucket.key) && bucket.summary) map.set(bucket.key, { ...bucket, models: array(bucket.models), modelsAvailable: Array.isArray(bucket.models) });
      }
      if (pack.key === currentKey() && pack.summary) map.set(pack.key, { ...pack, models: array(pack.models), modelsAvailable: Array.isArray(pack.models) });
    }
    if (!map.has(currentKey())) map.set(currentKey(), emptyBucket(currentKey()));
    state.bucketMap = map;
  }
  function activeBucket() { return state.bucketMap.get(state.selectedKey || currentKey()) || emptyBucket(currentKey()); }
  function chartData() {
    if (!historyOK()) return [];
    const pack = periodData();
    const chart = array(pack && pack.chart || (state.scope === "day" && state.history.chart)).filter((entry) => validKey(entry.key));
    const lookup = new Map(chart.map((entry) => [entry.key, entry]));
    for (const [key, bucket] of state.bucketMap) {
      lookup.set(key, { key, total: total(bucket.summary), replies: number(bucket.summary.replies) });
    }
    if (state.scope === "day") {
      const end = today();
      return Array.from({ length: state.days }, (_, i) => {
        const key = dayOffset(end, i - state.days + 1);
        if (!state.bucketMap.has(key)) state.bucketMap.set(key, emptyBucket(key));
        return lookup.get(key) || { key, total: 0, replies: 0 };
      });
    }
    return [...lookup.values()].sort((a, b) => a.key.localeCompare(b.key)).slice(-30);
  }
  function selectBucket(key) {
    if (!historyOK() || !state.bucketMap.has(key)) return;
    state.rangeNotice = "";
    state.selectedKey = state.selectedKey === key ? null : key;
    renderBoard();
  }
  function setScope(scope) {
    if (!SCOPES.includes(scope) || scope === state.scope) return;
    state.scope = scope;
    state.rangeNotice = "";
    state.selectedKey = null;
    renderBoard();
  }
  function historyMessage() {
    if (!state.history) return state.status === "error" ? "历史数据不可用，请刷新重试。" : "历史统计正在加载，尚未发布数据。";
    return "历史统计读取失败：" + String(state.history.error || state.history.reason || "未知原因") + "。旧历史已清空。";
  }
  function renderBoard() {
    const key = JSON.stringify([state.history, state.scope, state.selectedKey, state.days, state.tableExpanded[state.scope], today(), state.status === "error"]);
    if (key === state.boardKey) return;
    state.boardKey = key;
    const previous = state.bucketMap.get(state.selectedKey);
    rebuildBuckets();
    if (historyOK() && state.selectedKey && !state.bucketMap.has(state.selectedKey)) {
      const inEmptyWindow = previous && previous.empty && state.scope === "day" && state.selectedKey >= dayOffset(today(), 1 - state.days) && state.selectedKey <= today();
      if (!inEmptyWindow) {
        state.selectedKey = null;
        state.rangeNotice = "所选历史周期已不在最新数据中，已返回" + SCOPE_NAMES[state.scope] + "。";
        announce(state.rangeNotice);
      }
    }
    state.chartEntries = chartData();
    for (const button of $("boardSeg").querySelectorAll("[data-scope]")) {
      const selected = button.dataset.scope === state.scope;
      attr(button, "aria-pressed", selected);
      button.classList.toggle("is-active", selected);
    }
    setText("resetPeriod", "返回" + SCOPE_NAMES[state.scope]);
    $("resetPeriod").disabled = !historyOK() || state.selectedKey === null;
    $("chartWindow").hidden = state.scope !== "day";
    for (const button of $("chartWindow").querySelectorAll("[data-days]")) attr(button, "aria-pressed", number(button.dataset.days) === state.days);
    const ok = historyOK();
    const bucket = activeBucket();
    const summary = bucket.summary || {};
    const range = "统计范围 " + (ok ? bucket.key : "—");
    setText("rangeLabel", range);
    setText("modelsRange", range);
    setText("boardNote", !ok ? "不可用" : state.selectedKey ? state.selectedKey === currentKey() ? "已选当前周期" : "已选历史周期" : "当前周期 · " + SCOPE_NAMES[state.scope]);
    $("historyState").hidden = ok && !state.rangeNotice;
    setText("historyState", ok ? state.rangeNotice : historyMessage());
    setText("scopeTotal", ok ? compact(total(summary)) : "—");
    setText("scopeReplies", ok ? thousands(summary.replies) : "—");
    setText("scopeAvg", ok ? speedText(summary.avgSpeed, true) : "—");
    setText("scopeDuration", ok ? formatDuration(summary.durationMs) : "—");
    renderChart();
    renderBoardTable();
    renderModels(ok ? bucket : null);
    renderHeatmap();
    renderAccountingNote();
  }
  function renderChart() {
    const entries = state.chartEntries;
    const max = entries.reduce((best, entry) => Math.max(best, number(entry.total)), 0);
    setText("chartTitle", CHART_TITLES[state.scope]);
    setText("chartMax", "最大 " + compact(max) + " tok");
    setText("chartNote", entries.length ? entries[0].key + " → " + entries[entries.length - 1].key : historyOK() ? "暂无周期数据" : "等待可用历史数据");
    $("chart").style.setProperty("--bar-count", Math.max(1, entries.length));
    $("chart").hidden = !entries.length;
    $("chartAxis").hidden = !entries.length;
    const focusKey = $("chart").contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const rovingKey = focusKey || (entries.some((e) => e.key === state.selectedKey) ? state.selectedKey : currentKey());
    reconcile($("chart"), entries, (entry) => state.scope + ":" + entry.key, () => {
      const button = make("button", "chart-bar");
      button.type = "button";
      button.append(make("span", "chart-fill"));
      return button;
    }, (bar, entry, index) => {
      bar.dataset.key = entry.key;
      const selected = entry.key === state.selectedKey;
      bar.classList.toggle("is-current", entry.key === currentKey());
      bar.classList.toggle("is-selected", selected);
      bar.classList.toggle("is-empty", number(entry.total) <= 0);
      attr(bar, "aria-pressed", selected);
      const label = entry.key + " · " + thousands(entry.total) + " tok · " + thousands(entry.replies) + " 条" + (entry.key === currentKey() ? " · 当前周期" : "") + (selected ? " · 再次点击返回当前周期" : " · 点击选择");
      attr(bar, "aria-label", label);
      bar.title = label;
      bar.tabIndex = entry.key === rovingKey || (!entries.some((e) => e.key === rovingKey) && index === entries.length - 1) ? 0 : -1;
      const ratio = max > 0 ? Math.max(0, Math.min(1, number(entry.total) / max)) : 0;
      const height = Math.round(ratio * 100) + "%";
      if (bar.firstElementChild.style.height !== height) bar.firstElementChild.style.height = height;
    }, $("resetPeriod").disabled ? $("trendsTab") : $("resetPeriod"));
    const label = (entry) => entry ? state.scope === "day" ? entry.key.slice(5) : entry.key : "";
    setText("axisStart", label(entries[0]));
    setText("axisMiddle", entries.length > 2 ? label(entries[Math.floor((entries.length - 1) / 2)]) : "");
    setText("axisEnd", entries.length > 1 ? label(entries[entries.length - 1]) : "");
    const bucket = activeBucket();
    const summary = bucket.summary || {};
    const detail = !historyOK() ? "历史数据不可用。" : (state.selectedKey ? "已选 " : "当前 ") + bucket.key + " · " + compact(total(summary)) + " tok · " + thousands(summary.replies) + " 条" + (state.selectedKey ? "。再次点击同一周期返回" + SCOPE_NAMES[state.scope] + "。" : "。点击柱子或明细日期查看历史；方向键浏览柱子，回车选择。");
    setText("chartDetail", detail);
  }
  function renderBoardTable() {
    const buckets = rawBuckets().sort((a, b) => b.key.localeCompare(a.key));
    const expanded = state.tableExpanded[state.scope];
    const visible = expanded ? buckets : buckets.slice(0, TABLE_LIMIT);
    setText("thPeriod", state.scope === "day" ? "日期" : state.scope === "month" ? "月份" : "年份");
    setText("tableNote", "共 " + buckets.length + " 个周期" + (state.scope === "day" && state.history && state.history.daysTruncated ? " · 已发布窗口" : ""));
    $("tableEmpty").hidden = buckets.length > 0;
    setText("tableEmpty", historyOK() ? "暂无历史记录" : "暂无可用历史数据");
    $("boardMore").hidden = buckets.length <= TABLE_LIMIT;
    attr($("boardMore"), "aria-expanded", expanded);
    setText("boardMore", expanded ? "收起至最近 14 个周期" : "展开全部 " + buckets.length + " 个周期");
    reconcile($("boardBody"), visible, (bucket) => state.scope + ":" + bucket.key, () => {
      const row = make("tr", "is-clickable");
      const period = make("td", "table-period");
      const button = make("button", "period-button");
      button.type = "button";
      period.append(button);
      const cells = [make("td", "num"), make("td", "num"), make("td", "num secondary-col"), make("td", "num secondary-col")];
      row.append(period, ...cells);
      row._parts = [button, ...cells];
      return row;
    }, (row, bucket) => {
      row.dataset.key = bucket.key;
      row.classList.toggle("is-selected", bucket.key === state.selectedKey);
      row.classList.toggle("is-current", bucket.key === currentKey());
      const [button, ...cells] = row._parts;
      button.dataset.key = bucket.key;
      setNodeText(button, bucket.key);
      attr(button, "aria-pressed", bucket.key === state.selectedKey);
      attr(button, "aria-label", "选择统计范围 " + bucket.key + (bucket.key === currentKey() ? "，当前周期" : ""));
      const summary = bucket.summary || bucket;
      const values = [compact(total(summary)), thousands(summary.replies), speedText(summary.avgSpeed, false), formatDuration(summary.durationMs)];
      cells.forEach((cell, index) => setNodeText(cell, values[index]));
      row.title = bucket.key + " · 均速 " + speedText(summary.avgSpeed, true) + " · 用时 " + formatDuration(summary.durationMs);
    }, $("boardMore").hidden ? $("trendsTab") : $("boardMore"));
  }
  function renderModels(bucket) {
    const models = array(bucket && bucket.models).slice().sort((a, b) => number(b.share) - number(a.share) || total(b) - total(a));
    state.models = models;
    setText("modelsNote", models.length ? models.length + " 个模型 · 按占比排序" : "暂无明细");
    const empty = !historyOK() ? "历史统计尚不可用。" : bucket && !bucket.modelsAvailable ? "此历史周期未发布模型明细；范围指标仍可查看。" : "该统计范围暂无模型记录。";
    reconcile($("modelList"), models.length ? models : [{ empty: true }], (model) => model.empty ? "empty" : model.modelId, (model) => {
      if (model.empty) return make("p", "model-empty");
      const row = make("div", "model-row");
      const top = make("div", "model-top");
      const name = make("span", "model-name");
      const share = make("span", "model-share");
      const bar = make("div", "model-bar");
      const fill = make("div", "model-bar-fill");
      const meta = make("div", "model-meta");
      top.append(name, share); bar.append(fill); row.append(top, bar, meta);
      row._parts = [name, share, fill, meta];
      return row;
    }, (row, model) => {
      if (model.empty) { setNodeText(row, empty); return; }
      const [name, share, fill, meta] = row._parts;
      setNodeText(name, model.modelId || "未知模型");
      name.title = String(model.modelId || "未知模型");
      setNodeText(share, compact(total(model)) + " · " + number(model.share) + "%");
      fill.style.width = Math.max(0, Math.min(100, number(model.share))) + "%";
      const bits = [thousands(model.replies) + " 条", "平均 " + speedText(model.avgSpeed, true)];
      if (Number.isFinite(model.peakSpeed)) bits.push("峰值 " + model.peakSpeed);
      if (Number.isFinite(model.cacheHitRate)) bits.push("缓存 " + model.cacheHitRate + "%");
      if (Number.isFinite(model.days)) bits.push(model.days + " 天");
      setNodeText(meta, bits.join(" · "));
    });
    $("modelRingDetails").hidden = !models.length;
    $("modelRingWrap").hidden = !models.length;
    renderModelRing();
  }
  function renderModelRing() {
    if (!$("modelRingDetails").open || state.view !== "models") return;
    const models = state.models;
    const key = JSON.stringify([models, activeBucket().key]);
    if (key === state.ringKey) return;
    state.ringKey = key;
    const svg = $("modelRing");
    const NS = "http://www.w3.org/2000/svg";
    svg.replaceChildren();
    const circumference = 2 * Math.PI * 44;
    let offset = 0;
    const maxShare = Math.max(1, ...models.map((m) => number(m.share)));
    for (const model of models) {
      const share = Math.max(0, Math.min(100, number(model.share)));
      if (!share) continue;
      const arc = document.createElementNS(NS, "circle");
      const length = share / 100 * circumference;
      for (const [name, value] of Object.entries({ cx: 60, cy: 60, r: 44, fill: "none", "stroke-width": 12, "stroke-dasharray": length + " " + Math.max(0, circumference - length), "stroke-dashoffset": -offset, transform: "rotate(-90 60 60)" })) arc.setAttribute(name, value);
      arc.style.stroke = "var(--accent)";
      arc.style.strokeOpacity = String(.35 + .65 * share / maxShare);
      const title = document.createElementNS(NS, "title");
      title.textContent = model.modelId + " · " + share + "%";
      arc.append(title); svg.append(arc); offset += length;
    }
    setText("modelRingCenter", models.length + " 个模型");
    attr(svg, "aria-label", "统计范围 " + activeBucket().key + "；" + models.map((model) => model.modelId + " " + number(model.share) + "%").join("；"));
  }

  /* 热力图独立于范围：固定面积 + 五档强度，按周一补位但不伪造活跃记录。 */
  function renderHeatmap() {
    const history = historyOK() ? state.history : null;
    const cells = array(history && history.heatmap).filter((cell) => parseDay(cell.key)).sort((a, b) => a.key.localeCompare(b.key)).slice(-84);
    const key = JSON.stringify([cells, history && history.activeDays, history && history.currentStreak, history && history.streak, today()]);
    if (key === state.heatmapKey) return;
    state.heatmapKey = key;
    $("activityStrip").hidden = !history;
    setText("actActiveDays", "活跃 " + thousands(history && history.activeDays || 0) + " 天");
    setText("actCurrentStreak", "当前连续 " + thousands(history && history.currentStreak || 0) + " 天");
    setText("actStreak", "最长连续 " + thousands(history && history.streak || 0) + " 天");
    $("heatmapShell").hidden = !cells.length;
    const max = cells.reduce((best, cell) => Math.max(best, number(cell.tokens)), 0);
    const active = cells.filter((cell) => number(cell.tokens) > 0).length;
    setText("heatmapNote", cells.length ? "84 天窗口内 " + active + " 个活跃日 · 最高 " + compact(max) + " tok/日" : history ? "暂无热力图数据" : "等待可用历史数据");
    setText("heatmapStart", cells.length ? cells[0].key : "");
    setText("heatmapEnd", cells.length ? cells[cells.length - 1].key : "");
    const padded = [];
    if (cells.length) {
      const first = parseDay(cells[0].key);
      const leading = (first.getDay() + 6) % 7;
      for (let i = 0; i < leading; i++) padded.push({ padding: true, key: "before-" + i });
      const byKey = new Map(cells.map((cell) => [cell.key, cell]));
      const end = cells[cells.length - 1].key;
      let key = cells[0].key;
      // 缺失日保留占位，不把它当作「已统计且无记录」。
      for (let i = 0; key <= end && i < 84; i++, key = dayOffset(key, 1)) padded.push(byKey.get(key) || { key, missing: true });
      while (padded.length % 7) padded.push({ padding: true, key: "after-" + padded.length });
    }
    reconcile($("heatmap"), padded, (cell) => cell.key, () => make("span", "heatmap-cell"), (box, cell) => {
      const padding = cell.padding || cell.missing;
      box.classList.toggle("is-padding", Boolean(padding));
      box.classList.toggle("is-today", !padding && cell.key === today());
      const ratio = max > 0 ? number(cell.tokens) / max : 0;
      box.dataset.level = number(cell.tokens) <= 0 ? "0" : ratio <= .25 ? "1" : ratio <= .5 ? "2" : ratio <= .75 ? "3" : "4";
      box.title = padding ? "" : cell.key + " · " + thousands(cell.tokens) + " tok · " + thousands(cell.replies) + " 条";
      attr(box, "aria-hidden", true);
    });
    attr($("heatmap"), "aria-label", cells.length ? "全历史的最近 84 天窗口，" + cells[0].key + " 至 " + cells[cells.length - 1].key + "，" + active + " 个活跃日；最高 " + thousands(max) + " token/日。" : "暂无热力图数据");
  }
  function renderAccountingNote() {
    const tokens = historyOK() && state.history.totals && state.history.totals.tokens;
    const prefix = tokens ? "累计 " + compact(tokens.total) + " tok = 日活分布 " + compact(tokens.dayTotal) + " tok + 压缩／特殊 " + compact(tokens.compaction) + " tok。" : "";
    setText("accountingNote", prefix + "压缩／特殊归类不摊入具体日期。日、月、年的范围统计只计算对应日期内的记录。" + (state.history && state.history.daysTruncated ? "日明细仅含宿主已发布的历史窗口，全部已发布周期均可展开查看；月、年累计不受此限制。" : ""));
  }
  function render() { renderState(); renderOverview(); renderBoard(); }

  /* 一个共享的在途请求，轮询、手动刷新与显隐切换不会相互覆盖。 */
  function poll() {
    if (state.inflight) return state.inflight;
    const button = $("refreshBtn");
    button.disabled = true;
    attr(button, "aria-busy", true);
    button.title = "正在读取数据…";
    state.inflight = Promise.resolve().then(async () => {
      if (!bridge || typeof bridge.invoke !== "function") throw new Error("pluginBridge 不可用：请在 PI-Desktop 插件视图中打开。");
      const settings = await bridge.invoke("plugin.getSettings");
      if (state.appearanceController) state.appearanceController.fallback(settings && settings.hostAppearance || null);
      // 缺失/失败绝不沿用上一会话或上一份历史。
      state.history = settings && settings.meterHistory || null;
      const snapshot = settings && settings.meterSnapshot || null;
      if (shouldReloadForVersion(snapshot && snapshot.pluginVersion)) { window.location.reload(); return; }
      state.snapshot = snapshot && snapshot.ok ? snapshot : null;
      state.message = "";
      if (!snapshot) state.status = "loading";
      else if (!snapshot.ok) {
        state.status = snapshot.reason === "NO_ACTIVE_SESSION" || snapshot.reason === "NO_REPLIES" ? "empty" : "error";
        if (state.status === "error") state.message = "会话读取失败：" + String(snapshot.reason || "未知原因") + "。旧会话指标已清空。";
      } else {
        state.status = snapshot.latest || (snapshot.session && number(snapshot.session.replies) > 0) ? "ok" : "empty";
      }
      const session = state.snapshot && state.snapshot.session;
      const sessionKey = session ? session.id || session.sessionId || session.shortId || null : null;
      if (sessionKey !== state.lastSessionKey) { state.lastSessionKey = sessionKey; state.recentExpanded = false; }
      render();
    }).catch((error) => {
      state.snapshot = null; state.history = null; state.status = "error";
      state.message = "读取插件设置失败：" + (error && error.message || String(error)) + "。旧数据已清空。";
      render();
    }).finally(() => {
      state.inflight = null;
      button.disabled = false;
      attr(button, "aria-busy", false);
      button.title = "刷新数据";
    });
    return state.inflight;
  }
  function startPolling() {
    if (state.pollTimer) window.clearInterval(state.pollTimer);
    state.pollTimer = window.setInterval(() => void poll(), document.hidden ? POLL_HIDDEN_MS : POLL_MS);
  }
  function arrowTarget(event, buttons) {
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(event.key)) return null;
    const index = buttons.indexOf(event.target);
    if (index < 0 || !buttons.length) return null;
    event.preventDefault();
    return event.key === "Home" ? buttons[0] : event.key === "End" ? buttons[buttons.length - 1] : buttons[(index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length];
  }
  function bindEvents() {
    $("refreshBtn").addEventListener("click", () => void poll());
    $("viewTabs").addEventListener("click", (event) => {
      const button = event.target.closest("[data-view]");
      if (button) showView(button.dataset.view, false);
    });
    $("viewTabs").addEventListener("keydown", (event) => {
      const next = arrowTarget(event, Array.from($("viewTabs").querySelectorAll("[role=tab]")));
      if (next) showView(next.dataset.view, true);
    });
    $("boardSeg").addEventListener("click", (event) => {
      const button = event.target.closest("[data-scope]");
      if (button) setScope(button.dataset.scope);
    });
    $("boardSeg").addEventListener("keydown", (event) => {
      const next = arrowTarget(event, Array.from($("boardSeg").querySelectorAll("button")));
      if (next) { setScope(next.dataset.scope); next.focus(); }
    });
    $("resetPeriod").addEventListener("click", () => { state.selectedKey = null; state.rangeNotice = ""; renderBoard(); });
    $("chartWindow").addEventListener("click", (event) => {
      const button = event.target.closest("[data-days]");
      if (!button) return;
      state.days = number(button.dataset.days); state.daysExplicit = true; renderBoard();
    });
    $("chart").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-key]");
      if (button) selectBucket(button.dataset.key);
    });
    $("chart").addEventListener("keydown", (event) => {
      const buttons = Array.from($("chart").querySelectorAll("button"));
      const next = arrowTarget(event, buttons);
      if (!next) return;
      for (const button of buttons) button.tabIndex = button === next ? 0 : -1;
      next.focus();
    });
    $("boardBody").addEventListener("click", (event) => {
      const row = event.target.closest("tr[data-key]");
      if (row) selectBucket(row.dataset.key);
    });
    $("boardMore").addEventListener("click", () => { state.tableExpanded[state.scope] = !state.tableExpanded[state.scope]; renderBoard(); });
    $("recentMore").addEventListener("click", () => { state.recentExpanded = !state.recentExpanded; renderRecent(state.snapshot); });
    $("modelRingDetails").addEventListener("toggle", renderModelRing);
    document.addEventListener("visibilitychange", () => { startPolling(); if (!document.hidden) void poll(); });
    window.addEventListener("resize", () => {
      if (state.daysExplicit) return;
      const days = window.innerWidth <= 420 ? 14 : 30;
      if (days !== state.days) { state.days = days; renderBoard(); }
    });
    window.addEventListener("pagehide", () => { if (state.pollTimer) window.clearInterval(state.pollTimer); });
    window.addEventListener("pageshow", (event) => { if (event.persisted) { startPolling(); void poll(); } });
  }
  function boot() {
    // 唯一主题入口：共享控制器负责直连宿主、事件与系统回退。
    const appearanceController = window.TokenMeterAppearance.start(bridge);
    state.appearanceController = appearanceController;
    bindEvents();
    render();
    void poll();
    startPolling();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
})();
