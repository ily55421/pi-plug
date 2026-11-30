/* 独立配置视图：仅调用工作流读写与外观桥接，不访问输入框草稿。 */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const bridge = window.pluginBridge;
  const available = !!bridge && typeof bridge.invoke === "function";
  const reserved = /<!--\s*\/?task-center:/i;
  const words = {
    zh: {
      title: "工作流管理", save: "保存配置", reload: "重新加载", settings: "工作流设置",
      enabled: "启用工作流新增", enabledHint: "开关随配置保存，只控制工作流新增，不影响任务清单。",
      snippets: "快捷消息", add: "新增消息", snippetTitle: "标题", snippetText: "正文",
      snippetHint: "按列表顺序显示；标题最多 24 个 UTF-16 单位，正文最多 500 个，不接受工作流保留标记。",
      up: "上移", down: "下移", remove: "删除消息", empty: "还没有快捷消息，点击“新增消息”开始。",
      presets: "预设预览", common: "公共约定与结果要求", batch: "公共批量约定", result: "统一结果要求", tasks: "任务清单约定",
      help: "如何使用", helpPreset: "在输入框草稿转换菜单选“任务中心：分析定位”等预设。",
      helpSnippet: "选择“任务中心：插入快捷消息”，再选择一条消息。",
      helpBehavior: "转换不发送消息，支持宿主撤销；短任务不强制建立清单。本页仅编辑配置和预览。",
      discardQuestion: "丢弃未保存的本地修改并重新加载？", discard: "丢弃并重载", cancel: "继续编辑",
      loading: "正在加载…", saving: "正在保存…", loaded: "配置已加载", saved: "配置已保存",
      edited: "本地修改待保存", dirty: "未保存", clean: "已同步", newTitle: "新消息", untitled: "（未命名）",
      bridge: "无法连接宿主：pluginBridge 不可用", failed: "操作失败，本地编辑已保留；可重试或点击重新加载。",
      conflict: "保存冲突，本地编辑已保留。可继续编辑；点击重新加载可获取最新配置。",
      malformed: "宿主返回的工作流配置格式异常", invalidTitle: "标题须为 1–24 个 UTF-16 单位，且不能换行。",
      invalidText: "正文须为非空文本，最多 500 个 UTF-16 单位。", reserved: "消息不能包含 task-center 工作流保留标记。",
      invalidList: "快捷消息数量或 ID 不合法。", invalid: "请先修正快捷消息，再保存。",
    },
    en: {
      title: "Workflow management", save: "Save configuration", reload: "Reload", settings: "Workflow settings",
      enabled: "Enable workflow additions", enabledHint: "Saved with this configuration. Only workflow additions are affected; task lists remain available.",
      snippets: "Quick messages", add: "Add message", snippetTitle: "Title", snippetText: "Text",
      snippetHint: "Listed in array order. Titles: 24 UTF-16 units; text: 500. Workflow markers are reserved.",
      up: "Move up", down: "Move down", remove: "Delete message", empty: "No quick messages yet. Select Add message to start.",
      presets: "Preset preview", common: "Shared conventions and results", batch: "Batch conventions", result: "Result requirements", tasks: "Task list conventions",
      help: "How to use", helpPreset: "In the draft transformation menu, choose a preset such as “任务中心：分析定位” (Task Center: Analyze).",
      helpSnippet: "Choose “任务中心：插入快捷消息” (Task Center: Insert quick message), then select a message.",
      helpBehavior: "Transformations do not send messages and support host undo. Short tasks do not require a list. This view only edits configuration and previews.",
      discardQuestion: "Discard unsaved local changes and reload?", discard: "Discard and reload", cancel: "Keep editing",
      loading: "Loading…", saving: "Saving…", loaded: "Configuration loaded", saved: "Configuration saved",
      edited: "Local changes are ready to save", dirty: "Unsaved", clean: "Synced", newTitle: "New message", untitled: "(Untitled)",
      bridge: "Cannot connect to the host: pluginBridge is unavailable", failed: "Operation failed. Local edits are retained; retry or select Reload.",
      conflict: "Save conflict. Local edits are retained. Continue editing or select Reload to fetch the latest configuration.",
      malformed: "The host returned an invalid workflow configuration", invalidTitle: "Use a nonempty title of up to 24 UTF-16 units, without line breaks.",
      invalidText: "Use nonempty text of up to 500 UTF-16 units.", reserved: "Messages cannot contain reserved task-center workflow markers.",
      invalidList: "Invalid quick message count or ID.", invalid: "Correct the quick messages before saving.",
    },
  };
  let hostLanguage = "zh";
  let language = "zh";
  let config = null;
  let baseline = "";
  let selectedId = null;
  let presetIndex = 0;
  let busy = false;
  let disposed = false;
  let appearanceVersion = 0;
  let unsubscribe;
  let status = { key: "loading", kind: "info", detail: "" };
  const t = (key) => words[language][key] || key;
  const selected = () => config?.snippets.find((item) => item.id === selectedId);
  const editable = () => ({ enabled: config.enabled, snippets: config.snippets });
  const isDirty = () => !!config && JSON.stringify(editable()) !== baseline;
  const canEdit = () => !!config && !busy && !disposed;

  function snippetError(item) {
    if (typeof item.title !== "string" || !item.title.trim() || item.title.length > 24 || /[\r\n\u2028\u2029]/.test(item.title)) return "invalidTitle";
    if (typeof item.text !== "string" || !item.text.trim() || item.text.length > 500) return "invalidText";
    if (reserved.test(item.title) || reserved.test(item.text)) return "reserved";
    return "";
  }

  function validSnapshot(value) {
    if (!value || value.ok !== true || value.schemaVersion !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0 || typeof value.enabled !== "boolean") return false;
    if (!Array.isArray(value.snippets) || value.snippets.length > 20) return false;
    const ids = new Set();
    for (const item of value.snippets) {
      if (!item || typeof item.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id) || ids.has(item.id) || snippetError(item)) return false;
      ids.add(item.id);
    }
    return Array.isArray(value.presets) && value.presets.length === 4 && value.presets.every((p) => p && [p.id, p.title, p.description, p.preview].every((s) => typeof s === "string"))
      && value.common && ["batch", "result", "tasks"].every((key) => typeof value.common[key] === "string");
  }

  function renderStatus() {
    $("status").textContent = t(status.key) + (status.detail ? " · " + status.detail : "");
    $("status").dataset.kind = status.kind;
    $("dirty").textContent = config ? t(isDirty() ? "dirty" : "clean") + " · r" + config.revision : "";
    document.body.dataset.dirty = String(isDirty());
  }

  function notify(key, kind = "info", detail = "") {
    status = { key, kind, detail };
    renderStatus();
  }

  function renderControls() {
    const locked = !canEdit();
    const index = config?.snippets.findIndex((item) => item.id === selectedId) ?? -1;
    $("content").setAttribute("aria-busy", String(busy));
    $("save").disabled = locked || !isDirty();
    $("reload").disabled = !available || busy || disposed;
    $("enabled").disabled = locked;
    $("add").disabled = locked || config.snippets.length >= 20;
    for (const id of ["snippetTitle", "snippetText", "remove"]) $(id).disabled = locked || index < 0;
    $("moveUp").disabled = locked || index <= 0;
    $("moveDown").disabled = locked || index < 0 || index >= config.snippets.length - 1;
    $("confirmReload").disabled = busy;
    $("cancelReload").disabled = busy;
    $("snippetCount").textContent = (config?.snippets.length || 0) + " / 20";
    renderStatus();
  }

  function renderEditor() {
    const item = selected();
    $("snippetEditor").hidden = !item;
    $("emptySnippets").hidden = !!config?.snippets.length;
    // 相同值不重新赋值，保留输入选区与光标。
    for (const [id, value] of [["snippetTitle", item?.title || ""], ["snippetText", item?.text || ""]]) {
      if ($(id).value !== value) $(id).value = value;
    }
    $("titleCount").textContent = (item?.title.length || 0) + " / 24";
    $("textCount").textContent = (item?.text.length || 0) + " / 500";
    $("editorError").textContent = item ? t(snippetError(item)) : "";
    $("snippetTitle").setAttribute("aria-invalid", String(!!item && snippetError(item) === "invalidTitle"));
    $("snippetText").setAttribute("aria-invalid", String(!!item && ["invalidText", "reserved"].includes(snippetError(item))));
    renderControls();
  }

  function renderList() {
    const focusedId = document.activeElement?.dataset.snippetId;
    $("snippetList").textContent = "";
    for (const item of config?.snippets || []) {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.snippetId = item.id;
      button.textContent = item.title || t("untitled");
      button.setAttribute("aria-current", String(item.id === selectedId));
      button.addEventListener("click", () => {
        selectedId = item.id;
        renderList();
        renderEditor();
      });
      li.append(button);
      $("snippetList").append(li);
      if (focusedId === item.id) button.focus({ preventScroll: true });
    }
  }

  function showPreset(index, focus = false) {
    presetIndex = index;
    const tabs = [...$("presetTabs").children];
    tabs.forEach((tab, i) => {
      tab.setAttribute("aria-selected", String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
    });
    const preset = config?.presets[index];
    $("presetPanel").hidden = !preset;
    if (!preset) return;
    $("presetPanel").setAttribute("aria-labelledby", "preset-" + index);
    $("presetDescription").textContent = preset.description;
    $("presetPreview").textContent = preset.preview;
    $("presetPreview").scrollTop = 0;
    if (focus) tabs[index].focus({ preventScroll: true });
  }

  function renderPresets() {
    $("presetTabs").textContent = "";
    (config?.presets || []).forEach((preset, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.id = "preset-" + index;
      button.setAttribute("role", "tab");
      button.setAttribute("aria-controls", "presetPanel");
      button.textContent = preset.title;
      button.addEventListener("click", () => showPreset(index));
      button.addEventListener("keydown", (event) => {
        const count = config.presets.length;
        const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1
          : ["ArrowRight", "ArrowDown"].includes(event.key) ? (index + 1) % count
            : ["ArrowLeft", "ArrowUp"].includes(event.key) ? (index + count - 1) % count : null;
        if (next === null) return;
        event.preventDefault();
        showPreset(next, true);
      });
      $("presetTabs").append(button);
    });
    showPreset(presetIndex);
    for (const [key, id] of [["batch", "commonBatch"], ["result", "commonResult"], ["tasks", "commonTasks"]]) $(id).textContent = config?.common[key] || "";
  }

  function localize() {
    language = $("language").value === "auto" ? hostLanguage : $("language").value;
    document.documentElement.lang = language === "en" ? "en" : "zh-CN";
    document.title = t("title") + " · " + (language === "en" ? "Task Center" : "任务中心");
    for (const node of document.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n);
    renderList();
    renderEditor();
  }

  function applyAppearance(appearance) {
    if (disposed) return;
    const base = appearance?.base;
    document.documentElement.dataset.base = ["light", "dark"].includes(base) ? base
      : window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
    hostLanguage = typeof appearance?.locale === "string" && /^en\b/i.test(appearance.locale) ? "en" : "zh";
    localize();
  }

  function changed() {
    $("reloadConfirm").hidden = true;
    // 错误提示持续可见，直至下次明确读取或保存。
    if (status.kind !== "error") notify("edited");
    renderList();
    renderEditor();
  }

  function accept(value) {
    config = {
      ...value,
      snippets: value.snippets.map(({ id, title, text }) => ({ id, title, text })),
    };
    baseline = JSON.stringify(editable());
    if (!selected()) selectedId = config.snippets[0]?.id || null;
    $("enabled").checked = config.enabled;
    renderList();
    renderEditor();
    renderPresets();
  }

  function reportFailure(error) {
    const code = typeof error?.code === "string" ? error.code : "";
    const message = typeof error?.message === "string" ? error.message : "";
    notify(/CONFLICT|REVISION/i.test(code) ? "conflict" : "failed", "error", [code, message].filter(Boolean).join(": "));
  }

  async function request(save) {
    if (busy || disposed || !available || (save && !config)) return;
    if (save) {
      const invalid = config.snippets.find((item) => snippetError(item));
      if (invalid) {
        selectedId = invalid.id;
        renderList();
        renderEditor();
        notify("invalid", "error", t(snippetError(invalid)));
        $(snippetError(invalid) === "invalidTitle" ? "snippetTitle" : "snippetText").focus();
        return;
      }
    }
    busy = true;
    $("reloadConfirm").hidden = true;
    notify(save ? "saving" : "loading");
    renderControls();
    try {
      const value = save
        ? await bridge.invoke("taskCenter.workflow.save", { expectedRevision: config.revision, ...editable(), snippets: config.snippets.map((item) => ({ ...item })) })
        : await bridge.invoke("taskCenter.workflow.read");
      if (disposed) return;
      if (value?.ok !== true) reportFailure(value);
      else if (!validSnapshot(value) || (save && value.revision <= config.revision)) notify("malformed", "error");
      else {
        accept(value);
        notify(save ? "saved" : "loaded", "success");
      }
    } catch (error) {
      if (!disposed) reportFailure(error);
    } finally {
      busy = false;
      if (!disposed) renderControls();
    }
  }

  $("save").addEventListener("click", () => { if (canEdit() && isDirty()) void request(true); });
  $("reload").addEventListener("click", () => {
    if (busy || !available || disposed) return;
    if (isDirty()) {
      $("reloadConfirm").hidden = false;
      $("cancelReload").focus();
    } else void request(false);
  });
  $("confirmReload").addEventListener("click", () => { if (!$("reloadConfirm").hidden) void request(false); });
  $("cancelReload").addEventListener("click", () => { $("reloadConfirm").hidden = true; $("reload").focus(); });
  $("language").addEventListener("change", localize);
  $("enabled").addEventListener("change", () => {
    if (!canEdit()) return;
    config.enabled = $("enabled").checked;
    changed();
  });
  for (const [id, key] of [["snippetTitle", "title"], ["snippetText", "text"]]) {
    $(id).addEventListener("input", () => {
      if (!canEdit() || !selected()) return;
      selected()[key] = $(id).value;
      changed();
    });
  }
  $("add").addEventListener("click", () => {
    if (!canEdit() || config.snippets.length >= 20) return;
    let id;
    do {
      id = "msg_" + (window.crypto?.randomUUID?.() || Date.now().toString(36) + "_" + Math.random().toString(36).slice(2));
    } while (config.snippets.some((item) => item.id === id));
    config.snippets.push({ id, title: t("newTitle"), text: "" });
    selectedId = id;
    changed();
    $("snippetTitle").focus();
    $("snippetTitle").select();
  });
  $("remove").addEventListener("click", () => {
    if (!canEdit() || !selected()) return;
    const index = config.snippets.findIndex((item) => item.id === selectedId);
    config.snippets.splice(index, 1);
    selectedId = config.snippets[Math.min(index, config.snippets.length - 1)]?.id || null;
    changed();
    (selected() ? $("snippetTitle") : $("add")).focus();
  });
  for (const [id, step] of [["moveUp", -1], ["moveDown", 1]]) {
    $(id).addEventListener("click", () => {
      if (!canEdit() || !selected()) return;
      const index = config.snippets.findIndex((item) => item.id === selectedId);
      const next = index + step;
      if (next < 0 || next >= config.snippets.length) return;
      [config.snippets[index], config.snippets[next]] = [config.snippets[next], config.snippets[index]];
      changed();
    });
  }

  applyAppearance(null);
  if (!available) {
    notify("bridge", "error");
    renderControls();
    return;
  }
  if (typeof bridge.on === "function") {
    try {
      unsubscribe = bridge.on("appearance:changed", (appearance) => { appearanceVersion++; applyAppearance(appearance); });
    } catch { /* 旧宿主仍可使用初始外观。 */ }
  }
  const version = appearanceVersion;
  Promise.resolve().then(() => bridge.invoke("app.getAppearance")).then((appearance) => {
    if (version === appearanceVersion) applyAppearance(appearance);
  }).catch(() => { /* 旧宿主使用系统浅深色与中文回退。 */ });
  window.addEventListener("pagehide", () => {
    disposed = true;
    if (typeof unsubscribe === "function") { try { unsubscribe(); } catch { /* 宿主可能已关闭。 */ } }
  }, { once: true });
  void request(false);
})();
