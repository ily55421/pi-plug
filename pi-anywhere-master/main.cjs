/**
 * pi-anywhere 的插件进程侧：右侧面板的数据与操作入口。
 *
 * 分工：
 *   - 本文件（插件进程）：读写插件设置、转发面板请求、调用宿主能力（打开浏览器 / 剪贴板）。
 *   - extension（Agent sidecar，dist-desktop/index.mjs）：真正跑 HTTP + WebSocket 服务。
 *
 * 两边没有共享内存，也没有可用的总线，因此用插件私有数据目录里的两个文件通信：
 *   panel-state.json   扩展写 → 面板读
 *   panel-control.json 面板写 → 扩展轮询读（start / stop / restart）
 *
 * 这里所有通道都返回 { ok, ... } 而不是抛异常，面板据此展示错误。
 */
"use strict";

const { mkdir, readFile, rename, rm, writeFile } = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");

const STATE_FILE = "panel-state.json";
const CONTROL_FILE = "panel-control.json";
const DEFAULTS = { port: 0, lanEnabled: true, autoStart: false };
/** 状态文件超过这个时间没有更新，就认为扩展已不在（会话未加载或已退出） */
const STATE_STALE_MS = 15000;

/** 插件私有数据目录；优先用宿主给的路径，取不到时按宿主的目录规则回退。 */
async function dataDir() {
  try {
    const fromHost = await pi.plugin.getDataPath();
    if (typeof fromHost === "string" && fromHost) return fromHost;
  } catch {}
  const root = process.env.PI_DESKTOP_DATA_DIR || join(require("node:os").homedir(), ".pi-desktop");
  return join(root, "plugins", "data", "local.pi-anywhere");
}

async function readJson(dir, name) {
  try {
    const raw = await readFile(join(dir, name), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeJson(dir, name, value) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function normalizeSettings(value) {
  const source = value && typeof value === "object" ? value : {};
  const port = Number(source.port);
  return {
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULTS.port,
    lanEnabled: typeof source.lanEnabled === "boolean" ? source.lanEnabled : DEFAULTS.lanEnabled,
    autoStart: typeof source.autoStart === "boolean" ? source.autoStart : DEFAULTS.autoStart,
  };
}

/** 面板提交的配置：只接受这三项，非法值直接报错而不是静默改写。 */
function validateSettings(payload) {
  if (!payload || typeof payload !== "object") throw new Error("配置格式无效。");
  const port = Number(payload.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("端口必须是 0–65535 的整数（0 表示每次随机分配）。");
  }
  for (const key of ["lanEnabled", "autoStart"]) {
    if (typeof payload[key] !== "boolean") throw new Error(`配置项 ${key} 必须是开关值。`);
  }
  return { port, lanEnabled: payload.lanEnabled, autoStart: payload.autoStart };
}

async function readState(dir) {
  const state = await readJson(dir, STATE_FILE);
  if (!state) return { state: null, ageMs: null, stale: true };
  const updatedAt = Number(state.updatedAt);
  const ageMs = Number.isFinite(updatedAt) ? Date.now() - updatedAt : null;
  return {
    state: {
      version: typeof state.version === "string" ? state.version : "",
      running: state.running === true,
      bindHost: typeof state.bindHost === "string" ? state.bindHost : null,
      port: Number.isInteger(state.port) ? state.port : null,
      localUrl: typeof state.localUrl === "string" ? state.localUrl : null,
      lanUrl: typeof state.lanUrl === "string" ? state.lanUrl : null,
      connectUrl: typeof state.connectUrl === "string" ? state.connectUrl : null,
      phoneUrl: typeof state.phoneUrl === "string" ? state.phoneUrl : null,
      qrSvg: typeof state.qrSvg === "string" ? state.qrSvg : null,
      boundSessionId: typeof state.boundSessionId === "string" ? state.boundSessionId : null,
      model: typeof state.model === "string" ? state.model : null,
      clients: Number.isInteger(state.clients) ? state.clients : 0,
      startedAt: Number.isFinite(Number(state.startedAt)) ? Number(state.startedAt) : null,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
      error: typeof state.error === "string" ? state.error : null,
    },
    ageMs,
    stale: ageMs === null || ageMs > STATE_STALE_MS,
  };
}

/** 当前活动会话 id：用于把启动请求绑定到用户正在看的会话。 */
async function activeSessionId() {
  try {
    if (typeof pi.session?.getActive !== "function") return null;
    const active = await pi.session.getActive();
    const id = active?.sessionId || active?.id;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

async function snapshot() {
  const dir = await dataDir();
  const [settings, status, activeSessionIdValue] = await Promise.all([
    pi.plugin.getSettings().catch(() => ({})),
    readState(dir),
    activeSessionId(),
  ]);
  const normalized = normalizeSettings(settings);
  return {
    ok: true,
    settings: normalized,
    defaults: DEFAULTS,
    state: status.state,
    stateAgeMs: status.ageMs,
    extensionAlive: !status.stale,
    activeSessionId: activeSessionIdValue,
    staleAfterMs: STATE_STALE_MS,
  };
}

async function save(payload) {
  const next = validateSettings(payload);
  await pi.plugin.setSettings(next);
  const saved = normalizeSettings(await pi.plugin.getSettings());
  // 端口或监听范围变化只有重启服务才生效，明确告诉面板
  const dir = await dataDir();
  const { state } = await readState(dir);
  const needsRestart = !!state?.running
    && ((state.port ?? 0) !== saved.port || (saved.lanEnabled ? "0.0.0.0" : "127.0.0.1") !== state.bindHost);
  return { ok: true, settings: saved, needsRestart };
}

async function control(payload) {
  if (!payload || typeof payload !== "object") throw new Error("操作参数无效。");
  const action = payload.action;
  if (action !== "start" && action !== "stop" && action !== "restart") throw new Error("未知操作。");
  const requestedAt = Date.now();
  const sessionId = typeof payload.sessionId === "string" && payload.sessionId ? payload.sessionId : undefined;
  const dir = await dataDir();
  await writeJson(dir, CONTROL_FILE, { seq: requestedAt, action, sessionId, requestedAt });
  return { ok: true, queuedAt: requestedAt };
}

async function onPanelInvoke(channel, payload) {
  try {
    if (channel === "anywhere.snapshot") return await snapshot();
    if (channel === "anywhere.save") return await save(payload);
    if (channel === "anywhere.control") return await control(payload);
    if (channel === "anywhere.openConnectPage") {
      const dir = await dataDir();
      const { state } = await readState(dir);
      if (!state?.connectUrl) return { ok: false, message: "服务未运行，请先启动。" };
      await pi.shell.openExternal(state.connectUrl);
      return { ok: true };
    }
    if (channel === "anywhere.copyPhoneUrl") {
      const dir = await dataDir();
      const { state } = await readState(dir);
      if (!state?.phoneUrl) return { ok: false, message: "服务未运行，没有可复制的地址。" };
      await pi.clipboard.writeText(state.phoneUrl);
      return { ok: true, copied: state.phoneUrl };
    }
    return { ok: false, message: "不支持的插件接口。" };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "插件操作失败。", code: error?.code };
  }
}

async function openPanel() {
  try {
    if (typeof pi.ui?.revealView !== "function") {
      await pi.ui.showToast("请在右侧菜单打开“手机远程”；若没有入口，请授权 ui.view 并重新加载插件。", "warn");
      return;
    }
    const id = await activeSessionId();
    await pi.ui.revealView(id ? { viewId: "anywhere", sessionId: id } : { viewId: "anywhere" });
  } catch {
    await pi.ui.showToast("无法打开右侧手机远程面板，请确认 ui.view 已授权并重新加载插件。", "warn");
  }
}

async function onLoad() {
  void mkdir(await dataDir(), { recursive: true }).catch(() => undefined);
  try {
    await pi.commands.register({
      id: "pi-anywhere.open",
      title: "Pi Anywhere：打开手机远程面板",
      keywords: ["手机", "远程", "扫码", "anywhere", "mobile", "qr", "局域网"],
      run: openPanel,
    });
  } catch {
    /* 命令注册失败不影响右侧面板使用。 */
  }
}

async function onUnload() {
  try {
    await pi.commands.unregister("pi-anywhere.open");
  } catch {}
}

module.exports = { onLoad, onUnload, onPanelInvoke, validateSettings, normalizeSettings, readJson, writeJson, dataDir };
