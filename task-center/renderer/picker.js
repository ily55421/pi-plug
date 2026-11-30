/* 快捷消息选择面板：只回传令牌与消息 id，正文由插件进程按快照插入，不读写草稿或剪贴板。 */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const bridge = window.pluginBridge;
  const available = !!bridge && typeof bridge.invoke === "function";
  const PREFIX = "taskCenter.workflow.picker.";
  const REFRESH_TICKS = 3;
  const words = {
    zh: {
      title: "插入快捷消息", hint: "选择后插入到当前输入框草稿，不会发送消息；宿主可撤销。",
      filter: "筛选标题或正文", cancel: "取消", insert: "插入", loading: "正在加载…",
      ready: "↑↓ 选择，Enter 插入，Esc 取消", remaining: "剩余 {n} 秒", inserting: "正在插入…",
      inserted: "已插入，正在关闭…", cancelled: "已取消，草稿未修改", idle: "没有待选择的请求；请从输入框的草稿转换菜单选择“任务中心：插入快捷消息”。",
      noMatch: "没有匹配的快捷消息", stale: "该请求已结束，已刷新。", failed: "操作失败，草稿未修改",
      bridge: "无法连接宿主：pluginBridge 不可用", malformed: "宿主返回的选择请求格式异常", close: "关闭",
    },
    en: {
      title: "Insert quick message", hint: "The selection is inserted into the current draft. Nothing is sent, and the host can undo it.",
      filter: "Filter by title or text", cancel: "Cancel", insert: "Insert", loading: "Loading…",
      ready: "↑↓ to choose, Enter to insert, Esc to cancel", remaining: "{n}s left", inserting: "Inserting…",
      inserted: "Inserted. Closing…", cancelled: "Cancelled. The draft is unchanged", idle: "No pending request. In the draft transformation menu, choose “任务中心：插入快捷消息” (Task Center: Insert quick message).",
      noMatch: "No matching quick messages", stale: "That request has ended. Refreshed.", failed: "Operation failed. The draft is unchanged",
      bridge: "Cannot connect to the host: pluginBridge is unavailable", malformed: "The host returned an invalid picker request", close: "Close",
    },
  };
  let language = "zh";
  let request = null; // { token, snippets, expiresAt }
  let visible = [];
  let active = 0;
  let busy = false;
  let loading = false;
  let finished = false;
  let disposed = false;
  let ticks = 0;
  let timer = null;
  let unsubscribe;
  let appearanceVersion = 0;
  let status = { key: "loading", kind: "info", detail: "" };
  const t = (key) => words[language][key] || key;

  function validRequest(value) {
    if (!value || value.ok !== true || typeof value.pending !== "boolean") return false;
    if (!value.pending) return true;
    if (typeof value.token !== "string" || !value.token || !Number.isFinite(value.expiresAt) || !Array.isArray(value.snippets) || value.snippets.length > 20) return false;
    const ids = new Set();
    return value.snippets.every((item) => item && [item.id, item.title, item.text].every((s) => typeof s === "string") && !ids.has(item.id) && ids.add(item.id));
  }

  function renderStatus() {
    let text = t(status.key) + (status.detail ? " · " + status.detail : "");
    if (status.key === "ready" && request) {
      const seconds = Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000));
      text += " · " + t("remaining").replace("{n}", String(seconds));
    }
    $("status").textContent = text;
    $("status").dataset.kind = status.kind;
  }
  function notify(key, kind = "info", detail = "") { status = { key, kind, detail }; renderStatus(); }

  function renderControls() {
    const usable = !!request && !busy && !finished && !disposed;
    $("content").setAttribute("aria-busy", String(busy || loading));
    $("filter").disabled = !usable;
    $("insert").disabled = !usable || !visible.length;
    $("cancel").disabled = busy;
    $("cancel").textContent = request && !finished ? t("cancel") : t("close");
    const option = visible[active] ? "option-" + active : "";
    if (option) $("filter").setAttribute("aria-activedescendant", option); else $("filter").removeAttribute("aria-activedescendant");
  }

  function renderList() {
    const query = $("filter").value.trim().toLowerCase();
    visible = request ? request.snippets.filter((item) => !query || (item.title + "\n" + item.text).toLowerCase().includes(query)) : [];
    active = Math.min(Math.max(active, 0), Math.max(visible.length - 1, 0));
    $("list").textContent = "";
    visible.forEach((item, index) => {
      const li = document.createElement("li");
      li.id = "option-" + index;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(index === active));
      li.dataset.snippetId = item.id;
      const title = document.createElement("span");
      title.className = "item-title";
      title.textContent = item.title;
      const text = document.createElement("span");
      text.className = "item-text";
      text.textContent = item.text;
      li.append(title, text);
      li.addEventListener("mousemove", () => { if (active !== index) { active = index; markActive(); } });
      li.addEventListener("click", () => { active = index; markActive(); void choose(); });
      $("list").append(li);
    });
    $("empty").hidden = !!visible.length;
    $("empty").textContent = request ? t("noMatch") : (status.kind === "error" ? "" : t("idle"));
    renderControls();
  }

  function markActive(scroll = false) {
    [...$("list").children].forEach((node, index) => node.setAttribute("aria-selected", String(index === active)));
    if (scroll) $("list").children[active]?.scrollIntoView?.({ block: "nearest" });
    renderControls();
  }

  function localize() {
    document.documentElement.lang = language === "en" ? "en" : "zh-CN";
    document.title = t("title") + " · " + (language === "en" ? "Task Center" : "任务中心");
    for (const node of document.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n);
    $("filter").placeholder = t("filter");
    renderList();
    renderStatus();
  }

  function applyAppearance(appearance) {
    if (disposed) return;
    const base = appearance?.base;
    document.documentElement.dataset.base = ["light", "dark"].includes(base) ? base
      : window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
    language = typeof appearance?.locale === "string" && /^en\b/i.test(appearance.locale) ? "en" : "zh";
    localize();
  }

  function errorDetail(error) {
    return [typeof error?.code === "string" ? error.code : "", typeof error?.message === "string" ? error.message : ""].filter(Boolean).join(": ");
  }

  async function load(noticeKey) {
    if (loading || busy || disposed || !available) return;
    loading = true;
    renderControls();
    try {
      const value = await bridge.invoke(PREFIX + "pending");
      if (disposed) return;
      if (value?.ok === false) { notify("failed", "error", errorDetail(value)); return; }
      if (!validRequest(value)) { notify("malformed", "error"); return; }
      const token = value.pending ? value.token : null;
      if (token !== (request?.token || null)) {
        // 新请求重置筛选与焦点；同一请求保留用户输入。
        request = token ? { token, snippets: value.snippets.map(({ id, title, text }) => ({ id, title, text })), expiresAt: value.expiresAt } : null;
        finished = false;
        active = 0;
        $("filter").value = "";
        renderList();
        if (request) $("filter").focus({ preventScroll: true });
      }
      if (request) notify(noticeKey || "ready", noticeKey ? "error" : "info");
      else if (!finished) notify(noticeKey || "idle", noticeKey ? "error" : "info");
      renderList();
    } catch (error) {
      if (!disposed) notify("failed", "error", errorDetail(error));
    } finally {
      loading = false;
      if (!disposed) renderControls();
    }
  }

  async function closePanel() {
    try { await bridge.invoke("ui.closePanel"); } catch { /* 插件进程也会关闭面板。 */ }
  }

  async function choose() {
    const item = visible[active];
    if (!request || !item || busy || finished || disposed) return;
    busy = true;
    notify("inserting");
    renderControls();
    try {
      const value = await bridge.invoke(PREFIX + "choose", { token: request.token, id: item.id });
      if (disposed) return;
      if (value?.ok === true) {
        finished = true;
        notify("inserted");
        void closePanel();
      } else if (value?.code === "WORKFLOW_PICKER_STALE") {
        request = null;
        busy = false;
        await load("stale");
      } else notify("failed", "error", errorDetail(value));
    } catch (error) {
      if (!disposed) notify("failed", "error", errorDetail(error));
    } finally {
      busy = false;
      if (!disposed) renderControls();
    }
  }

  async function cancel() {
    if (busy || disposed) return;
    const token = !finished ? request?.token : null;
    finished = true;
    if (token) {
      busy = true;
      renderControls();
      try { await bridge.invoke(PREFIX + "cancel", { token }); } catch { /* 超时或关闭兜底会结束该请求。 */ }
      busy = false;
      notify("cancelled");
    }
    void closePanel();
  }

  $("filter").addEventListener("input", () => { active = 0; renderList(); });
  document.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); void cancel(); return; }
    if (!request || finished) return;
    if (event.key === "Enter" && (event.target === $("filter") || event.target === document.body || event.target === $("list"))) { event.preventDefault(); void choose(); return; }
    const count = visible.length;
    if (!count) return;
    const next = event.key === "ArrowDown" ? (active + 1) % count : event.key === "ArrowUp" ? (active + count - 1) % count
      : event.key === "Home" && event.target !== $("filter") ? 0 : event.key === "End" && event.target !== $("filter") ? count - 1 : null;
    if (next === null) return;
    event.preventDefault();
    active = next;
    markActive(true);
  });
  $("insert").addEventListener("click", () => { void choose(); });
  $("cancel").addEventListener("click", () => { void cancel(); });

  applyAppearance(null);
  if (!available) {
    notify("bridge", "error");
    $("empty").hidden = true;
    renderControls();
    return;
  }
  if (typeof bridge.on === "function") {
    try { unsubscribe = bridge.on("appearance:changed", (appearance) => { appearanceVersion++; applyAppearance(appearance); }); }
    catch { /* 旧宿主仍可使用初始外观。 */ }
  }
  const version = appearanceVersion;
  Promise.resolve().then(() => bridge.invoke("app.getAppearance")).then((appearance) => {
    if (version === appearanceVersion) applyAppearance(appearance);
  }).catch(() => { /* 旧宿主使用系统浅深色与中文回退。 */ });
  // 已打开的面板被宿主聚焦而不重载，因此在聚焦、可见和定时节拍时重新读取待选请求。
  window.addEventListener("focus", () => { void load(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void load(); });
  timer = setInterval(() => {
    if (document.visibilityState === "hidden") return;
    if (++ticks % REFRESH_TICKS === 0) void load(); else if (status.key === "ready") renderStatus();
  }, 1000);
  window.addEventListener("pagehide", () => {
    disposed = true;
    clearInterval(timer);
    if (typeof unsubscribe === "function") { try { unsubscribe(); } catch { /* 宿主可能已关闭。 */ } }
    // 用户直接关闭窗口时同步通知取消；已结束的令牌在插件侧是幂等的。
    const token = !finished ? request?.token : null;
    if (!token) return;
    try {
      if (typeof bridge.send === "function") bridge.send(PREFIX + "cancel", { token });
      else void bridge.invoke(PREFIX + "cancel", { token });
    } catch { /* 超时兜底会结束该请求。 */ }
  }, { once: true });
  void load();
})();
