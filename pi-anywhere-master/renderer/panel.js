/**
 * 右侧面板逻辑。
 *
 * 只通过 window.pluginBridge 调用宿主：宿主内建通道（app.getAppearance /
 * ui.showToast 等）由宿主处理，其余自定义通道转发给 main.cjs 的 onPanelInvoke。
 * 所有请求都失败降级成界面提示，不抛未捕获异常。
 */
"use strict";

const bridge = window.pluginBridge;
const $ = (id) => document.getElementById(id);

const el = {
  statusPill: $("statusPill"),
  refresh: $("refresh"),
  notice: $("notice"),
  clientsBadge: $("clientsBadge"),
  qr: $("qr"),
  qrHint: $("qrHint"),
  phoneUrl: $("phoneUrl"),
  bind: $("bind"),
  session: $("session"),
  model: $("model"),
  updated: $("updated"),
  start: $("start"),
  stop: $("stop"),
  restart: $("restart"),
  openPage: $("openPage"),
  copyUrl: $("copyUrl"),
  actionHint: $("actionHint"),
  form: $("settingsForm"),
  port: $("port"),
  randomPort: $("randomPort"),
  lanEnabled: $("lanEnabled"),
  autoStart: $("autoStart"),
  dirtyHint: $("dirtyHint"),
  save: $("save"),
};

let snapshot = null;
let pending = false;
/** 用户正在编辑配置时，轮询不能用远端值覆盖表单 */
let formDirty = false;
let pollTimer = null;

function invoke(channel, payload) {
  if (!bridge || typeof bridge.invoke !== "function") {
    return Promise.resolve({ ok: false, message: "面板桥不可用。" });
  }
  return bridge
    .invoke(channel, payload)
    .then((result) => (result && typeof result === "object" ? result : { ok: false, message: "宿主未返回结果。" }))
    .catch((error) => ({ ok: false, message: error?.message || "调用失败。" }));
}

function showNotice(text, level) {
  if (!text) {
    el.notice.hidden = true;
    el.notice.textContent = "";
    return;
  }
  el.notice.hidden = false;
  el.notice.textContent = text;
  el.notice.className = `notice${level === "warn" ? " warn" : level === "ok" ? " ok" : ""}`;
}

function toast(message) {
  void invoke("ui.showToast", { message, level: "warn" }).catch(() => undefined);
}

function shortId(id) {
  if (!id) return "—";
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function formatTime(ts) {
  if (!ts) return "—";
  const diff = Date.now() - ts;
  if (diff < 5000) return "刚刚";
  if (diff < 60_000) return `${Math.round(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  return new Date(ts).toLocaleTimeString();
}

function formatClock(ts) {
  if (!ts) return "—";
  return new Date(ts).toLocaleTimeString();
}

/** 只接受由扩展生成的、结构最简单的 svg：拒绝脚本、事件属性与外部引用。 */
function trustQrSvg(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 40_000) return null;
  const text = raw.trim();
  if (!text.startsWith("<svg") || !text.endsWith("</svg>")) return null;
  if (/<script|onload=|onclick=|xlink:href|<!ENTITY/i.test(text)) return null;
  const parsed = new DOMParser().parseFromString(text, "image/svg+xml");
  const root = parsed.documentElement;
  if (!root || root.nodeName.toLowerCase() !== "svg") return null;
  if (parsed.getElementsByTagName("script").length > 0) return null;
  for (const node of parsed.querySelectorAll("*")) {
    for (const attr of [...node.attributes]) {
      if (/^on/i.test(attr.name) || /(^|:)href$/i.test(attr.name) && attr.value.startsWith("http")) {
        return null;
      }
    }
  }
  return new XMLSerializer().serializeToString(root);
}

function renderQr(state) {
  const svg = trustQrSvg(state?.qrSvg);
  el.qr.className = svg ? "qr" : "qr empty";
  el.qr.replaceChildren();
  if (!svg) {
    el.qrHint.textContent = state?.running
      ? "未生成二维码（本机模式下手机无法访问）。"
      : "启动后这里显示二维码，手机扫码即可打开。";
    return;
  }
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
  el.qr.appendChild(document.importNode(parsed.documentElement, true));
  el.qrHint.textContent = "用手机相机扫码，或用手机浏览器打开下面的地址。";
}

function renderActions(state) {
  const running = !!state?.running;
  const alive = snapshot?.extensionAlive !== false;
  el.start.disabled = pending || running || !alive;
  el.stop.disabled = pending || !running;
  el.restart.disabled = pending || !running || !alive;
  el.openPage.disabled = pending || !running || !state?.connectUrl;
  el.copyUrl.disabled = pending || !running || !state?.phoneUrl;
}

function renderStatus(state) {
  const alive = snapshot?.extensionAlive !== false;
  el.statusPill.className = "pill";
  if (!alive) {
    el.statusPill.textContent = "扩展未加载";
    el.statusPill.classList.add("warn");
  } else if (state?.running) {
    el.statusPill.textContent = "运行中";
    el.statusPill.classList.add("on");
  } else {
    el.statusPill.textContent = "已停止";
  }

  if (state?.error) {
    showNotice(state.error, "warn");
  } else if (!alive) {
    showNotice(
      "还没有检测到扩展状态。请在 PI-Desktop 里打开一个会话并对话一次（让插件在会话里加载），然后点右上角刷新。",
      "warn",
    );
  } else if (!formDirty) {
    showNotice("", null);
  }

  el.clientsBadge.hidden = !(state?.running && state?.clients > 0);
  if (state?.clients > 0) {
    el.clientsBadge.textContent = `${state.clients} 台已连接`;
    el.clientsBadge.classList.add("on");
  } else {
    el.clientsBadge.classList.remove("on");
  }

  renderQr(state);
  el.phoneUrl.textContent = state?.phoneUrl || "—";
  el.bind.textContent = state?.running
    ? `${state.bindHost || "—"} : ${state.port ?? "—"}${state.bindHost === "127.0.0.1" ? "（仅本机）" : ""}`
    : "—";
  el.session.textContent = shortId(state?.boundSessionId);
  el.session.title = state?.boundSessionId || "";
  el.model.textContent = state?.model || "—";
  el.updated.textContent = state?.running && state.startedAt
    ? `${formatTime(state.startedAt)}启动 · ${formatClock(state.updatedAt)}`
    : formatClock(state?.updatedAt);
  el.updated.title = state?.startedAt ? `启动于 ${new Date(state.startedAt).toLocaleString()}` : "";
  renderActions(state);
}

function settingsOfForm() {
  return {
    port: Number(el.port.value),
    lanEnabled: el.lanEnabled.checked,
    autoStart: el.autoStart.checked,
  };
}

function markDirty() {
  formDirty = true;
  const saved = snapshot?.settings;
  const now = settingsOfForm();
  const changed = !saved || saved.port !== now.port || saved.lanEnabled !== now.lanEnabled || saved.autoStart !== now.autoStart;
  el.dirtyHint.textContent = changed ? "有未保存的修改" : "";
}

function fillForm(settings) {
  if (!settings) return;
  el.port.value = String(settings.port ?? 0);
  el.lanEnabled.checked = settings.lanEnabled !== false;
  el.autoStart.checked = settings.autoStart === true;
  formDirty = false;
  el.dirtyHint.textContent = "";
}

function applySnapshot(data) {
  snapshot = data;
  if (!formDirty) fillForm(data.settings);
  renderStatus(data.state);
}

async function refresh(options = {}) {
  if (options.silent !== true) setBusyHint("");
  const result = await invoke("anywhere.snapshot");
  if (!result.ok) {
    showNotice(result.message || "读取状态失败。", "warn");
    return result;
  }
  applySnapshot(result);
  return result;
}

function setBusyHint(text) {
  el.actionHint.textContent = text;
}

/** 发送控制请求后，先短暂轮询等扩展执行完再回到常规节奏。 */
async function control(action) {
  if (pending) return;
  pending = true;
  renderActions(snapshot?.state);
  el.actionHint.textContent = "已发送请求，等待扩展执行…";
  const result = await invoke("anywhere.control", { action, sessionId: snapshot?.activeSessionId || undefined });
  if (!result.ok) {
    pending = false;
    setBusyHint("");
    showNotice(result.message || "操作失败。", "warn");
    renderActions(snapshot?.state);
    return;
  }
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const next = await refresh({ silent: true });
    const state = next?.state;
    const done = action === "stop" ? state?.running === false : state?.running === true;
    if (done) break;
  }
  pending = false;
  const state = snapshot?.state;
  if (action === "stop") {
    setBusyHint(state?.running ? "停止请求已发送，但服务仍在运行。" : "已停止。");
  } else if (state?.running) {
    setBusyHint("已启动。用手机扫码即可连接。");
  } else {
    setBusyHint("请求已发送，但服务还没起来；请稍候刷新，或查看下方提示。");
  }
  renderActions(state);
}

async function saveSettings(event) {
  event.preventDefault();
  const payload = settingsOfForm();
  if (!Number.isInteger(payload.port) || payload.port < 0 || payload.port > 65535) {
    showNotice("端口必须是 0–65535 的整数。", "warn");
    el.port.focus();
    return;
  }
  el.save.disabled = true;
  const result = await invoke("anywhere.save", payload);
  el.save.disabled = false;
  if (!result.ok) {
    showNotice(result.message || "保存失败。", "warn");
    return;
  }
  formDirty = false;
  if (snapshot) snapshot.settings = result.settings;
  fillForm(result.settings);
  showNotice("", null);
  if (result.needsRestart) {
    setBusyHint("已保存。端口或监听范围变化需要重启服务才生效。");
    toast("配置已保存；点“重启”让端口/监听范围生效。");
  } else {
    setBusyHint("配置已保存。");
    toast("配置已保存。");
  }
  await refresh({ silent: true });
}

async function openConnectPage() {
  const result = await invoke("anywhere.openConnectPage");
  if (!result.ok) showNotice(result.message || "无法打开二维码页。", "warn");
}

async function copyPhoneUrl() {
  const result = await invoke("anywhere.copyPhoneUrl");
  if (result.ok) {
    setBusyHint("手机地址已复制。");
    toast("手机地址已复制。");
  } else {
    showNotice(result.message || "复制失败。", "warn");
  }
}

/* ---------- 宿主主题 ---------- */

async function applyAppearance(appearance) {
  if (!appearance) return;
  const base = appearance.base === "light" ? "light" : "dark";
  document.documentElement.dataset.base = base;
  if (typeof appearance.locale === "string" && appearance.locale) {
    document.documentElement.lang = appearance.locale;
  }
}

function watchAppearance() {
  invoke("app.getAppearance").then((result) => {
    // 宿主内建通道返回直接的对象；不受欢迎的宿主会回 UNSUPPORTED
    if (result && typeof result === "object" && result.base) void applyAppearance(result);
  });
  if (bridge && typeof bridge.on === "function") {
    bridge.on("appearance:changed", (appearance) => void applyAppearance(appearance));
  }
}

/* ---------- 启动 ---------- */

function bindEvents() {
  el.refresh.addEventListener("click", () => void refresh());
  el.start.addEventListener("click", () => void control("start"));
  el.stop.addEventListener("click", () => void control("stop"));
  el.restart.addEventListener("click", () => void control("restart"));
  el.openPage.addEventListener("click", () => void openConnectPage());
  el.copyUrl.addEventListener("click", () => void copyPhoneUrl());
  el.form.addEventListener("submit", (event) => void saveSettings(event));
  el.randomPort.addEventListener("click", () => {
    el.port.value = "0";
    markDirty();
  });
  for (const input of [el.port, el.lanEnabled, el.autoStart]) {
    input.addEventListener("input", markDirty);
    input.addEventListener("change", markDirty);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopPolling();
    else {
      void refresh({ silent: true });
      startPolling();
    }
  });
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (!document.hidden && !pending) void refresh({ silent: true });
  }, 2000);
}

function stopPolling() {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

async function main() {
  bindEvents();
  watchAppearance();
  if (!bridge) {
    showNotice("面板桥不可用：请在 PI-Desktop 的右侧面板中打开本视图。", "warn");
    return;
  }
  await refresh();
  startPolling();
}

void main();
