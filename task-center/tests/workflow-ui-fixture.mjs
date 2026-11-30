/* 仅使用合成配置；由 Node 运行器注入真实生产页面。 */
export function installFixture(options = {}) {
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const listeners = new Map();
  const intervals = new Map();
  let intervalId = 0;
  const f = window.__fixture = {
    options, errors: [], calls: [], active: 0, maxActive: 0, intervals,
    readMode: options.readMode || "ok", saveMode: "ok", readDelay: options.readDelay || 15, saveDelay: 15,
    appearance: { base: "light", locale: "zh-CN" },
    document: {
      ok: true, schemaVersion: 1, revision: 0, enabled: true,
      snippets: [
        { id: "first", title: "先分析", text: "先分析问题，再给出可验证的方案。" },
        { id: "second", title: "继续验证", text: "请继续验证，并说明结果。" },
      ],
      presets: ["分析定位", "计划拆解", "实施验证", "复核交付"].map((title, i) => ({
        id: "preset_" + i, title, description: "预设说明 " + i,
        preview: "预设内容 " + i + "\n<img src=x onerror=\"window.__unsafe=true\">\n" + "长文本".repeat(140),
      })),
      common: { batch: "按批次处理，完成一批再继续。", result: "给出变更、验证结果和限制。", tasks: "短任务不强制清单。" },
      limits: { snippets: 20, title: 24, text: 500, draft: 100000 },
    },
    emit(appearance) { for (const cb of listeners.get("appearance:changed") || []) cb(clone(appearance)); },
    tick() { for (const cb of intervals.values()) cb(); },
    count(channel) { return f.calls.filter((call) => call.channel === channel).length; },
  };
  window.addEventListener("error", (event) => f.errors.push(event.message));
  window.addEventListener("unhandledrejection", (event) => f.errors.push(String(event.reason?.stack || event.reason)));
  window.setInterval = (cb) => { const id = ++intervalId; intervals.set(id, cb); return id; };
  window.clearInterval = (id) => intervals.delete(id);
  window.confirm = () => { throw new Error("不得使用浏览器 confirm"); };
  const forbidden = () => { f.errors.push("禁止访问草稿、剪贴板、模型或网络"); throw new Error(f.errors.at(-1)); };
  window.fetch = forbidden;
  try { Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: forbidden, writeText: forbidden } }); } catch { /* 个别浏览器不开放该属性。 */ }
  if (options.noBridge) return;
  window.pluginBridge = {
    on(name, cb) {
      if (name !== "appearance:changed") throw new Error("意外订阅: " + name);
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(cb);
      return () => listeners.get(name).delete(cb);
    },
    async invoke(channel, payload) {
      f.calls.push({ channel, payload: payload === undefined ? null : clone(payload) });
      if (channel === "app.getAppearance") {
        if (options.appearanceDelay) await new Promise((resolve) => setTimeout(resolve, options.appearanceDelay));
        if (options.appearanceFallback) throw new Error("旧宿主不支持 app.getAppearance");
        return clone(f.appearance);
      }
      if (!["taskCenter.workflow.read", "taskCenter.workflow.save"].includes(channel)) {
        f.errors.push("意外桥接调用: " + channel);
        throw new Error(f.errors.at(-1));
      }
      f.active++;
      f.maxActive = Math.max(f.maxActive, f.active);
      try {
        const save = channel.endsWith(".save");
        const mode = save ? f.saveMode : f.readMode;
        await new Promise((resolve) => setTimeout(resolve, save ? f.saveDelay : f.readDelay));
        if (mode === "throw") throw new Error("模拟桥接异常");
        if (mode === "error") return { ok: false, code: "STORAGE_FAILED", message: "模拟存储失败 <b>保留编辑</b>" };
        if (mode === "malformed") return { ok: true, schemaVersion: 1, revision: -1 };
        if (mode === "conflict" || (save && payload.expectedRevision !== f.document.revision)) {
          return { ok: false, code: "REVISION_CONFLICT", message: "模拟版本冲突" };
        }
        if (save) {
          if (Object.keys(payload).sort().join(",") !== "enabled,expectedRevision,snippets") throw new Error("保存载荷字段不符合契约");
          f.document = { ...f.document, revision: f.document.revision + 1, enabled: payload.enabled, snippets: clone(payload.snippets) };
        }
        return clone(f.document);
      } finally { f.active--; }
    },
  };
}

export async function runBrowserChecks() {
  const f = window.__fixture;
  const $ = (id) => document.getElementById(id);
  const assertions = [];
  const check = (condition, message) => { if (!condition) throw new Error(message); assertions.push(message); };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (predicate, message) => {
    for (let i = 0; i < 200; i++) { if (predicate()) return; await pause(10); }
    throw new Error("等待超时: " + message);
  };
  const idle = () => until(() => $("content").getAttribute("aria-busy") === "false", "工作流请求结束");
  const input = (id, value) => { $(id).value = value; $(id).dispatchEvent(new Event("input", { bubbles: true })); };
  const chooseLanguage = (value) => { $("language").value = value; $("language").dispatchEvent(new Event("change", { bubbles: true })); };
  const selectedId = () => document.querySelector("#snippetList [aria-current='true']")?.dataset.snippetId;
  const ids = () => [...document.querySelectorAll("#snippetList button")].map((button) => button.dataset.snippetId);
  const select = (id) => [...document.querySelectorAll("#snippetList button")].find((button) => button.dataset.snippetId === id).click();
  const save = async () => { $("save").click(); await idle(); };
  const noOverflow = (label) => {
    check(document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1, label + ": 页面无横向溢出");
    check(document.body.scrollWidth <= document.documentElement.clientWidth + 1, label + ": 正文无横向溢出");
  };
  try {
    await pause(30);
    await idle();
    check(document.querySelector("meta[name='pi-plugin-chrome']")?.content === "v2", "使用 v2 宿主 chrome");
    check(getComputedStyle(document.body).paddingTop === "0px", "views 标题栏回退为 0px");
    check($("status").getBoundingClientRect().bottom < window.innerHeight, "首屏可见配置状态");
    noOverflow("初始视图 " + window.innerWidth);
    if (f.options.noBridge) {
      check($("status").dataset.kind === "error" && $("status").textContent.includes("pluginBridge"), "无桥接显示明确错误");
      check(["save", "reload", "enabled", "add", "snippetTitle", "snippetText"].every((id) => $(id).disabled), "无桥接禁用配置操作");
      check(f.calls.length === 0, "无桥接没有宿主调用");
    } else if (f.options.readMode) {
      check($("status").dataset.kind === "error", "初始读取失败或畸形返回显示错误");
      check($("add").disabled && !$("reload").disabled, "初始读取失败允许显式恢复");
      const calls = f.count("taskCenter.workflow.read");
      await pause(200);
      check(f.count("taskCenter.workflow.read") === calls, "读取失败不自动重试");
      f.readMode = "ok";
      $("reload").click();
      await idle();
      check(ids().length === 2 && $("status").dataset.kind === "success", "显式重载恢复初始读取失败");
    } else if (f.options.appearanceFallback || f.options.appearanceDelay) {
      if (f.options.appearanceDelay) {
        f.emit({ base: "dark", locale: "en-US" });
        await pause(f.options.appearanceDelay + 30);
        check(document.documentElement.dataset.base === "dark" && document.documentElement.lang === "en", "外观事件优先于过期的初始响应");
      } else {
        check(["dark", "light"].includes(document.documentElement.dataset.base), "旧宿主回退系统主题");
        check(document.documentElement.lang === "zh-CN", "旧宿主默认中文");
      }
      check(ids().length === 2 && !$("add").disabled, "外观降级不阻塞配置读取");
      f.emit({ base: "light", locale: "zh-CN" });
      check(document.documentElement.dataset.base === "light", "降级场景仍可接收外观事件");
    } else {
      check(window.innerWidth === f.options.width, "按指定 iframe 宽度测试真实布局");
      check(f.count("taskCenter.workflow.read") === 1 && f.count("app.getAppearance") === 1, "首次只读取一次配置和外观");
      check(document.documentElement.dataset.base === "light", "采用 app.getAppearance 的正式主题");
      check($("enabled").checked && document.body.dataset.dirty === "false" && $("save").disabled, "初始配置开关和干净状态");
      check(ids().join(",") === "first,second", "保持后端 snippets 数组顺序");
      check($("commonBatch").textContent === f.document.common.batch && $("commonResult").textContent === f.document.common.result && $("commonTasks").textContent === f.document.common.tasks, "显示全部公共约定与结果要求");
      check(document.body.textContent.includes("转换不发送消息") && document.body.textContent.includes("宿主撤销") && document.body.textContent.includes("短任务不强制"), "帮助包含转换与撤销语义");
      const tabs = [...document.querySelectorAll("[role='tab']")];
      check(tabs.length === 4 && tabs.filter((tab) => tab.tabIndex === 0).length === 1, "四个 aria tabs 采用单一 tab 停靠点");
      const activePreset = (index) => {
        check(tabs[index].getAttribute("aria-selected") === "true" && tabs.filter((tab) => tab.getAttribute("aria-selected") === "true").length === 1, "预设 " + index + " 唯一选中");
        check($("presetPreview").textContent === f.document.presets[index].preview && $("presetDescription").textContent === f.document.presets[index].description, "预设 " + index + " 预览正确");
        check($("presetPanel").getAttribute("aria-labelledby") === tabs[index].id && tabs[index].getAttribute("aria-controls") === "presetPanel", "预设 " + index + " aria 关系正确");
      };
      activePreset(0);
      tabs[2].click(); activePreset(2);
      for (const [key, index] of [["ArrowRight", 3], ["ArrowRight", 0], ["ArrowLeft", 3], ["Home", 0], ["End", 3], ["ArrowUp", 2], ["ArrowDown", 3]]) {
        document.querySelector("[role='tab'][aria-selected='true']").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        activePreset(index);
        check(document.activeElement === tabs[index], key + " 移动键盘焦点");
      }
      check(!$("presetPreview").querySelector("img") && !window.__unsafe, "预览中的 HTML 只作为文本显示");
      const details = document.querySelector("details");
      details.querySelector("summary").click(); check(!details.open, "公共约定可以收起");
      details.querySelector("summary").click(); check(details.open, "公共约定可以展开");

      $("add").click();
      const addedId = selectedId();
      check(/^[a-zA-Z0-9_-]{1,64}$/.test(addedId) && !["first", "second"].includes(addedId), "新增生成安全唯一 ID");
      input("snippetTitle", "补充验证"); input("snippetText", "请运行相关测试，并说明限制。");
      check(document.body.dataset.dirty === "true" && !$("save").disabled, "编辑标记为未保存");
      $("moveUp").click(); check(ids().join(",") === "first," + addedId + ",second", "上移遵循数组顺序");
      $("moveDown").click(); check(ids().at(-1) === addedId && $("moveDown").disabled, "下移及边界禁用");
      $("moveUp").click(); $("moveUp").click();
      check(ids()[0] === addedId && $("moveUp").disabled && selectedId() === addedId, "移至首位保留消息选择和 ID");
      $("enabled").click();
      const readCount = f.count("taskCenter.workflow.read");
      const savedCount = f.count("taskCenter.workflow.save");
      f.saveDelay = 240;
      $("save").click(); $("save").click();
      // 即使有人直接派发事件，生产代码的 busy 防线仍须成立。
      $("save").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      $("reload").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      $("add").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      check(["save", "reload", "enabled", "add", "snippetTitle", "snippetText", "remove", "moveUp", "moveDown"].every((id) => $(id).disabled), "保存期间禁用全部可变控件");
      check(f.active === 1 && f.count("taskCenter.workflow.save") === savedCount + 1 && f.count("taskCenter.workflow.read") === readCount, "重复点击不会重入或并行重载");
      select("second");
      document.querySelectorAll("[role='tab']")[1].click();
      await idle();
      check(f.maxActive === 1 && f.document.snippets.length === 3, "延迟保存最多一个配置请求且没有重复新增");
      check(selectedId() === "second" && document.querySelector("[role='tab'][aria-selected='true']").id === "preset-1", "延迟保存保留期间选择的消息和预设");
      const payload = f.calls.filter((call) => call.channel.endsWith(".save")).at(-1).payload;
      check(payload.expectedRevision === 0 && payload.enabled === false && payload.snippets[0].id === addedId, "保存携带 revision、开关与正确顺序");
      check(document.body.dataset.dirty === "false" && $("save").disabled && $("status").textContent.includes("已保存"), "保存成功清 dirty 并明确反馈");
      select(addedId); $("remove").click();
      check(!ids().includes(addedId) && ids().join(",") === "first,second", "删除消息并保持剩余顺序");
      f.saveDelay = 15; await save();
      check(f.document.revision === 2 && f.document.snippets.length === 2 && !f.document.enabled, "删除和开关持久化到合成后端");

      select("first");
      for (const [mode, fragment] of [["error", "STORAGE_FAILED"], ["conflict", "冲突"], ["throw", "模拟桥接异常"], ["malformed", "格式异常"]]) {
        input("snippetText", "保留本地编辑 " + mode);
        f.saveMode = mode;
        const beforeReads = f.count("taskCenter.workflow.read");
        const revision = f.document.revision;
        await save();
        check($("status").dataset.kind === "error" && $("status").textContent.includes(fragment), mode + " 显示明确错误状态");
        check($("snippetText").value === "保留本地编辑 " + mode && document.body.dataset.dirty === "true" && !$("save").disabled, mode + " 保留编辑并允许重试");
        check(f.count("taskCenter.workflow.read") === beforeReads && f.document.revision === revision, mode + " 不自动重载或覆盖配置");
        check(!$("status").querySelector("b"), mode + " 错误消息只作为文本显示");
        f.saveMode = "ok"; await save();
        check(document.body.dataset.dirty === "false" && f.document.revision === revision + 1, mode + " 重试保存恢复");
      }

      const externalRevision = ++f.document.revision;
      f.document.snippets[0].text = "另一个窗口保存的内容";
      input("snippetText", "与新版本冲突的本地内容");
      const conflictReads = f.count("taskCenter.workflow.read");
      await save();
      check($("status").textContent.includes("冲突") && $("snippetText").value === "与新版本冲突的本地内容", "实际 revision 变化触发冲突并保留本地内容");
      await save();
      check(f.document.revision === externalRevision && f.document.snippets[0].text === "另一个窗口保存的内容" && f.count("taskCenter.workflow.read") === conflictReads, "冲突重试不覆盖新版本，也不隐式读取");

      input("snippetText", "脏内容需要内联确认");
      let beforeReads = f.count("taskCenter.workflow.read");
      $("reload").click(); $("reload").click();
      check(!$("reloadConfirm").hidden && f.count("taskCenter.workflow.read") === beforeReads, "脏重载重复点击只展示一次内联确认");
      $("cancelReload").click();
      check($("reloadConfirm").hidden && $("snippetText").value === "脏内容需要内联确认" && document.body.dataset.dirty === "true", "取消重载保留本地编辑");
      $("reload").click(); f.readMode = "error"; $("confirmReload").click(); await idle();
      check(document.body.dataset.dirty === "true" && $("snippetText").value === "脏内容需要内联确认", "确认后读取失败仍保留本地编辑");
      f.readMode = "ok"; f.readDelay = 180;
      beforeReads = f.count("taskCenter.workflow.read");
      $("reload").click(); $("confirmReload").click(); $("confirmReload").click();
      check($("reloadConfirm").hidden && $("reload").disabled && f.count("taskCenter.workflow.read") === beforeReads + 1, "确认后只发起一个读取且关闭确认框");
      await idle();
      check(document.body.dataset.dirty === "false" && $("snippetText").value === f.document.snippets[0].text, "显式确认重载丢弃本地修改并恢复配置");
      beforeReads = f.count("taskCenter.workflow.read");
      $("reload").click(); await idle();
      check($("reloadConfirm").hidden && f.count("taskCenter.workflow.read") === beforeReads + 1, "干净内容直接显式重载");

      const beforeInvalid = f.count("taskCenter.workflow.save");
      for (const bad of ["", "  ", "x".repeat(501), "<!-- task-center:reserved -->", "<!-- /TASK-CENTER:reserved -->"]) {
        input("snippetText", bad); $("save").click();
        check($("status").dataset.kind === "error" && f.count("taskCenter.workflow.save") === beforeInvalid, "拒绝空白、超限或保留标记正文: " + bad.slice(0, 28));
      }
      input("snippetText", "有效正文");
      for (const bad of ["", "x".repeat(25), "😀".repeat(13), "a\u2028b", "a\u2029b", "<!--task-center:x"] ) {
        input("snippetTitle", bad); $("save").click();
        check($("status").dataset.kind === "error" && f.count("taskCenter.workflow.save") === beforeInvalid, "拒绝空、UTF-16 超限或保留标记标题: " + bad.slice(0, 28));
      }
      input("snippetTitle", "😀".repeat(12)); input("snippetText", "x".repeat(500));
      await save();
      check(f.document.snippets[0].title.length === 24 && f.document.snippets[0].text.length === 500, "接受 24/500 UTF-16 边界");
      while (ids().length < 20) { $("add").click(); input("snippetText", "容量边界消息"); }
      check($("add").disabled && ids().length === 20 && new Set(ids()).size === 20, "达到 20 条上限且 ID 唯一");
      $("add").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      check(ids().length === 20, "直接事件也不能突破消息上限");
      await save();
      check(f.document.snippets.length === 20 && f.document.snippets.every((item) => /^[a-zA-Z0-9_-]{1,64}$/.test(item.id)), "容量边界消息可以保存且 ID 合法");
      noOverflow("长文本与 20 条消息");

      input("snippetText", "主题切换时保留的编辑");
      $("snippetText").focus(); $("snippetText").setSelectionRange(1, 4);
      const lightColor = getComputedStyle(document.body).color;
      f.emit({ base: "dark", locale: "en-US", css: ":root { --fg: url(https://invalid); }", variablesCss: ":root { --unknown: expression(x); }" });
      check(document.documentElement.dataset.base === "dark" && getComputedStyle(document.body).color !== lightColor, "外观事件切换真实浅深色级联");
      check(document.documentElement.lang === "en" && $("save").textContent === "Save configuration", "宿主英文语言自动生效");
      check($("snippetText").value === "主题切换时保留的编辑" && $("snippetText").selectionStart === 1 && $("snippetText").selectionEnd === 4 && document.activeElement === $("snippetText"), "主题和语言变化保留编辑及输入选区");
      check(!document.documentElement.style.getPropertyValue("--unknown") && !getComputedStyle(document.body).color.includes("url"), "不注入宿主任意 CSS 或变量");
      noOverflow("英文窄屏");
      chooseLanguage("zh"); f.emit({ base: "light", locale: "en-US" });
      check(document.documentElement.lang === "zh-CN" && document.documentElement.dataset.base === "light", "本地语言覆盖宿主语言且继续跟随主题");
      chooseLanguage("en"); check($("save").textContent === "Save configuration", "支持本地英文切换");
      chooseLanguage("auto"); f.emit({ base: "dark", locale: "zh-CN" });
      check(document.documentElement.lang === "zh-CN" && $("save").textContent === "保存配置", "恢复自动语言跟随");
      f.emit(null);
      check(["light", "dark"].includes(document.documentElement.dataset.base), "移除外观时安全回退");
      const callsBefore = f.calls.length;
      f.tick(); window.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange"));
      await pause(450);
      check(f.calls.length === callsBefore && f.intervals.size === 0, "无配置或外观轮询，也不因 focus/visibility 自动读取");
      f.emit({ base: "dark", locale: "zh-CN" });
      $("reload").click(); $("confirmReload").click(); await idle();
      while (ids().length > 2) { select(ids().at(-1)); $("remove").click(); }
      await save();
      while (ids().length) { select(ids().at(-1)); $("remove").click(); }
      check($("snippetEditor").hidden && !$("emptySnippets").hidden && $("remove").disabled && !$("add").disabled, "删除最后一条消息后展示可恢复的空状态");
      await save();
      $("reload").click(); await idle();
      check(f.document.snippets.length === 0 && ids().length === 0 && document.body.dataset.dirty === "false", "空消息列表可保存和重载");
      $("add").click(); input("snippetTitle", "继续验证"); input("snippetText", "请运行相关测试，并说明限制。");
      await save();
      check(ids().length === 1 && f.document.snippets.length === 1 && !$("snippetEditor").hidden, "空列表重新新增消息并保存恢复");
      window.scrollTo({ top: 0, behavior: "instant" });
      noOverflow("最终截图");
    }
    check(f.maxActive <= 1, "配置请求始终串行");
    check(f.errors.length === 0, "无页面异常或越界桥接调用: " + f.errors.join("; "));
    window.parent.document.querySelector("iframe").style.background = document.documentElement.dataset.base === "light" ? "#f8f9fb" : "#191c22";
    const result = { ok: true, assertions, width: window.innerWidth, calls: f.calls, maxActive: f.maxActive };
    window.parent.document.getElementById("result").textContent = JSON.stringify(result);
  } catch (error) {
    window.parent.document.getElementById("result").textContent = JSON.stringify({ ok: false, assertions, error: error.stack || String(error), errors: f.errors, calls: f.calls });
  }
}
