/* 选择面板合成桥接；由 Node 运行器注入真实生产页面。 */
export function installFixture(options = {}) {
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const intervals = new Map();
  let intervalId = 0;
  const request = (token) => ({
    ok: true, pending: true, token, expiresAt: Date.now() + 90000,
    snippets: [
      { id: "continue", title: "继续完成", text: "继续完成当前任务的剩余步骤，并执行必要验证。" },
      { id: "evidence", title: "先看依据 <img src=x onerror=\"window.__unsafe=true\">", text: "先给出定位依据和最小修复建议。\n" + "长正文".repeat(120) },
      { id: "concise", title: "精简结果", text: "精简说明本次改动、验证结果和剩余阻塞。" },
    ],
  });
  const f = window.__fixture = {
    options, errors: [], calls: [], sent: [], intervals, request,
    pending: options.idle ? { ok: true, pending: false } : options.pendingError ? { ok: false, code: "WORKFLOW_PICKER_UNAVAILABLE", message: "模拟失败" } : request("token-1"),
    chooseResult: { ok: true },
    appearance: { base: options.english ? "dark" : "light", locale: options.english ? "en-US" : "zh-CN" },
    tick(n = 1) { for (let i = 0; i < n; i++) for (const cb of [...intervals.values()]) cb(); },
    count(channel) { return f.calls.filter((call) => call.channel === channel).length; },
    last(channel) { return f.calls.filter((call) => call.channel === channel).at(-1); },
  };
  window.addEventListener("error", (event) => f.errors.push(event.message));
  window.addEventListener("unhandledrejection", (event) => f.errors.push(String(event.reason?.stack || event.reason)));
  window.setInterval = (cb) => { const id = ++intervalId; intervals.set(id, cb); return id; };
  window.clearInterval = (id) => intervals.delete(id);
  const forbidden = () => { f.errors.push("禁止访问草稿、剪贴板、模型或网络"); throw new Error(f.errors.at(-1)); };
  window.fetch = forbidden;
  try { Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: forbidden, writeText: forbidden } }); } catch { /* 个别浏览器不开放该属性。 */ }
  if (options.noBridge) return;
  window.pluginBridge = {
    on(name, cb) {
      if (name !== "appearance:changed") throw new Error("意外订阅: " + name);
      f.appearanceListener = cb;
      return () => { f.appearanceListener = null; f.unsubscribed = true; };
    },
    send(channel, payload) { f.sent.push({ channel, payload: clone(payload) }); return { ok: true, accepted: true }; },
    async invoke(channel, payload) {
      f.calls.push({ channel, payload: payload === undefined ? null : clone(payload) });
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (channel === "app.getAppearance") return clone(f.appearance);
      if (channel === "ui.closePanel") { f.closed = (f.closed || 0) + 1; return null; }
      if (channel === "taskCenter.workflow.picker.pending") {
        if (payload !== undefined) throw new Error("pending 不应携带参数");
        return clone(f.pending);
      }
      if (channel === "taskCenter.workflow.picker.choose") {
        if (Object.keys(payload).sort().join(",") !== "id,token") throw new Error("choose 载荷只能包含 token 与 id");
        const result = clone(f.chooseResult);
        if (result.ok) f.pending = { ok: true, pending: false };
        return result;
      }
      if (channel === "taskCenter.workflow.picker.cancel") {
        if (Object.keys(payload).join(",") !== "token") throw new Error("cancel 载荷只能包含 token");
        f.pending = { ok: true, pending: false };
        return { ok: true, cancelled: true };
      }
      f.errors.push("意外桥接调用: " + channel);
      throw new Error(f.errors.at(-1));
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
  const idle = () => until(() => $("content").getAttribute("aria-busy") === "false", "面板请求结束");
  const options = () => [...document.querySelectorAll("#list [role='option']")];
  const activeId = () => document.querySelector("#list [aria-selected='true']")?.dataset.snippetId;
  const key = (name, target = $("filter")) => target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  const type = (value) => { $("filter").value = value; $("filter").dispatchEvent(new Event("input", { bubbles: true })); };
  const noOverflow = (label) => {
    check(document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1, label + ": 页面无横向溢出");
    check(document.body.scrollWidth <= document.documentElement.clientWidth + 1, label + ": 正文无横向溢出");
  };
  try {
    await pause(40);
    await idle();
    check(document.querySelector("meta[name='pi-plugin-chrome']")?.content === "v2", "使用 v2 宿主 chrome");
    check(getComputedStyle(document.body).paddingTop === "0px", "无宿主变量时标题栏回退为 0px");
    noOverflow("初始 " + window.innerWidth);
    const o = f.options;
    if (o.noBridge) {
      check($("status").dataset.kind === "error" && $("status").textContent.includes("pluginBridge"), "无桥接显示明确错误");
      check($("insert").disabled && $("filter").disabled, "无桥接禁用插入与筛选");
    } else if (o.pendingError) {
      check($("status").dataset.kind === "error" && $("status").textContent.includes("WORKFLOW_PICKER_UNAVAILABLE"), "读取失败显示错误码");
      check($("insert").disabled && !options().length, "读取失败不显示候选");
      f.pending = f.request("token-r");
      f.tick(3);
      await pause(30); await idle();
      check(options().length === 3 && $("status").dataset.kind === "info", "定时节拍恢复读取");
    } else if (o.idle) {
      check(!options().length && !$("empty").hidden && $("empty").textContent.includes("插入快捷消息"), "无待选请求说明入口");
      check($("insert").disabled && $("cancel").textContent === "关闭", "无请求时只可关闭");
      // 宿主对已打开的面板只聚焦不重载：聚焦事件必须拉取新请求。
      f.pending = f.request("token-2");
      window.dispatchEvent(new Event("focus"));
      await pause(30); await idle();
      check(options().length === 3 && activeId() === "continue", "聚焦后显示新请求并默认选中第一项");
      check(document.activeElement === $("filter"), "新请求聚焦筛选框");
      $("cancel").click();
      await until(() => f.closed === 1, "取消后关闭面板");
      check(f.last("taskCenter.workflow.picker.cancel").payload.token === "token-2", "取消携带当前令牌");
      window.dispatchEvent(new Event("pagehide"));
      check(f.sent.length === 0, "已取消后 pagehide 不重复发送");
    } else if (o.stale) {
      f.chooseResult = { ok: false, code: "WORKFLOW_PICKER_STALE", message: "该选择请求已结束" };
      f.pending = f.request("token-9");
      key("Enter");
      await pause(40); await idle();
      check(f.last("taskCenter.workflow.picker.choose").payload.token === "token-1", "选择发送旧令牌");
      check(options().length === 3 && $("status").dataset.kind === "error" && $("status").textContent.includes("已结束"), "过期令牌刷新到新请求并提示");
      check(!f.closed, "过期选择不关闭面板");
      f.chooseResult = { ok: true };
      options()[2].click();
      await until(() => f.closed === 1, "点击选项插入后关闭");
      check(f.last("taskCenter.workflow.picker.choose").payload.token === "token-9" && f.last("taskCenter.workflow.picker.choose").payload.id === "concise", "点击使用新令牌与对应 id");
    } else if (o.pagehide) {
      window.dispatchEvent(new Event("pagehide"));
      check(f.sent.length === 1 && f.sent[0].channel === "taskCenter.workflow.picker.cancel" && f.sent[0].payload.token === "token-1", "直接关闭窗口时同步发送取消");
      check(f.intervals.size === 0 && f.unsubscribed === true, "pagehide 清理定时器与外观订阅");
      const calls = f.calls.length;
      window.dispatchEvent(new Event("focus"));
      await pause(30);
      check(f.calls.length === calls, "卸载后聚焦不再请求");
    } else {
      check(options().length === 3, "渲染全部候选");
      check(!window.__unsafe && !document.querySelector("#list img") && options()[1].textContent.includes("<img"), "标题按纯文本渲染");
      check(activeId() === "continue" && $("filter").getAttribute("aria-activedescendant") === "option-0", "默认选中第一项并关联 activedescendant");
      check(document.activeElement === $("filter"), "初始聚焦筛选框");
      check(options()[1].querySelector(".item-text").getBoundingClientRect().height < 80, "长正文按三行截断");
      if (o.english) {
        check(document.documentElement.lang === "en" && $("insert").textContent === "Insert" && $("status").textContent.includes("s left"), "英文外观本地化");
        check(document.documentElement.dataset.base === "dark", "深色外观");
        f.appearanceListener({ base: "light", locale: "zh-CN" });
        check($("insert").textContent === "插入" && document.documentElement.dataset.base === "light", "外观推送切换语言与浅色");
      } else {
        check($("status").textContent.includes("剩余") && $("insert").textContent === "插入", "中文状态显示剩余时间");
      }
      key("ArrowDown"); check(activeId() === "evidence", "↓ 移动选择");
      key("ArrowUp"); key("ArrowUp"); check(activeId() === "concise", "↑ 在首项回绕到末项");
      type("依据");
      check(options().length === 1 && activeId() === "evidence", "筛选正文与标题并重置选中");
      type("不存在的词");
      check(!options().length && !$("empty").hidden && $("insert").disabled, "无匹配时禁用插入");
      key("Enter");
      await pause(30);
      check(!f.count("taskCenter.workflow.picker.choose"), "无匹配时 Enter 不发送选择");
      type("");
      key("ArrowDown");
      const before = f.count("taskCenter.workflow.picker.pending");
      f.tick(2);
      check($("status").textContent.length > 0 && f.count("taskCenter.workflow.picker.pending") === before, "前两个节拍只刷新倒计时");
      f.tick(1);
      await pause(30); await idle();
      check(f.count("taskCenter.workflow.picker.pending") === before + 1 && activeId() === "evidence", "同一请求刷新保留当前选择");
      noOverflow("交互后 " + window.innerWidth);
      $("insert").click(); $("insert").click();
      await until(() => f.closed === 1, "插入后关闭面板");
      check(f.count("taskCenter.workflow.picker.choose") === 1, "重复点击只发送一次选择");
      check(f.last("taskCenter.workflow.picker.choose").payload.id === "evidence", "插入当前选中项");
      check($("insert").disabled && $("filter").disabled, "插入后锁定");
      window.dispatchEvent(new Event("pagehide"));
      check(f.sent.length === 0, "插入成功后 pagehide 不发送取消");
    }
    check(f.errors.length === 0, "无脚本错误：" + f.errors.join(" | "));
    parent.document.getElementById("result").textContent = JSON.stringify({ ok: true, assertions });
  } catch (error) {
    parent.document.getElementById("result").textContent = JSON.stringify({ ok: false, error: String(error?.stack || error), assertions, errors: f?.errors });
  }
}

export async function runEscapeChecks() {
  const f = window.__fixture;
  const $ = (id) => document.getElementById(id);
  const assertions = [];
  const check = (condition, message) => { if (!condition) throw new Error(message); assertions.push(message); };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    await pause(80);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    for (let i = 0; i < 100 && !f.closed; i++) await pause(10);
    check(f.last("taskCenter.workflow.picker.cancel")?.payload.token === "token-1", "Esc 取消当前令牌");
    check(f.closed === 1 && $("status").textContent.includes("草稿未修改"), "Esc 取消后关闭并说明草稿未改");
    check(!f.count("taskCenter.workflow.picker.choose"), "Esc 不发送选择");
    check(f.errors.length === 0, "无脚本错误");
    parent.document.getElementById("result").textContent = JSON.stringify({ ok: true, assertions });
  } catch (error) {
    parent.document.getElementById("result").textContent = JSON.stringify({ ok: false, error: String(error?.stack || error), assertions, errors: f?.errors });
  }
}
