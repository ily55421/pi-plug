/**
 * pi-anywhere 的 PI-Desktop 入口（contributes.agentExtensions）。
 *
 * 与 pi CLI 版（src/index.ts）的差异都来自 PI-Desktop 的 ExtensionAPI 适配层
 * （PI-Desktop docs/spec/07-plugins/16-trusted-extensions.md）：
 *
 * - 一个 Agent sidecar 进程承载多个会话，每个会话一个 Runner，模块状态共享。
 *   因此服务状态放在 globalThis 上，并绑定到执行 /anywhere 的那个会话；其他
 *   会话的事件一律忽略。
 * - 会话 runtime 在模型/模式/配置变化时会被销毁重建，此时 session_shutdown 的
 *   reason 恒为 "quit"，无法区分真实退出。所以 session_shutdown 不停服务，
 *   只把句柄标记为失效；同一会话的新 Runner 触发 session_start 时自动接上。
 * - sidecar 的 stdout 是 NDJSON 协议通道，绝不能 console.log；访问信息改用
 *   ui.notify / ui.setStatus / ui.select 和浏览器里的 /connect 二维码页。
 * - sessionManager 读接口为空：历史改由 `context` 事件（每次请求模型前的完整
 *   消息列表）快照，再叠加之后实时收到的消息。
 * - 不支持：手机切模型（modelRegistry 只暴露当前模型）、思考等级（下一轮会被
 *   会话配置覆盖）、发图（sendUserMessage 只转发文本）、会话树/新会话
 *   （navigateTree 不可用）、斜杠命令（手机消息进入宿主队列，按普通文本发送）、
 *   公网隧道。前端按 capabilities 隐藏这些入口。
 */
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { startServer, type AnywhereServer } from "../src/server.js";
import {
  parseSessionEntriesToMessages,
  extractTextFromMessage,
  extractImagesFromMessage,
  type ChatMessage,
} from "../src/session-sync.js";
import { qrSvg } from "./qr.js";
import { readSettings } from "./settings.js";
import {
  isFreshControl,
  readPanelControl,
  writePanelState,
  type PanelControl,
  type PanelState,
} from "./panel-state.js";

const VERSION = "0.7.0-desktop.1";
const STATUS_KEY = "pi-anywhere";
const UPDATE_THROTTLE_MS = 120;

const CAPABILITIES = {
  modelSwitch: false,
  thinkingLevel: false,
  images: false,
  tree: false,
  newSession: false,
  slashCommands: false,
  publicUrl: false,
};

const NOTICE =
  "PI-Desktop 版（局域网）：手机端暂不支持切换模型/思考等级、发送图片、切换分支、新建会话和斜杠命令。" +
  "电脑端开始新一轮对话后，手机端会同步完整历史。";

type Pi = any;
type Ctx = any;

interface SessionHandle {
  pi: Pi;
  ctx: Ctx;
  disposed: boolean;
}

interface AnywhereState {
  version: string;
  server: AnywhereServer | null;
  /** 绑定的会话（执行 /anywhere 的会话） */
  sessionId: string | null;
  handles: Map<string, SessionHandle>;
  /** 最近一次 context 事件的完整消息快照 */
  snapshot: ChatMessage[];
  /** 快照之后实时收到的消息 */
  tail: ChatMessage[];
  cost: number;
  activeAssistantId: string | null;
  toolResultsSent: Set<string>;
  lastUpdateAt: number;
  pendingUpdate: { timer: ReturnType<typeof setTimeout> | null; id: string | null; text: string };
  /** 面板轮询与心跳定时器（只建一次） */
  panelTimers: { heartbeat: ReturnType<typeof setInterval> | null; control: ReturnType<typeof setInterval> | null };
  /** 已处理的控制请求序号 */
  lastControlSeq: number;
  /** 服务启动时间，供面板显示 */
  startedAt: number | null;
  /** 最近一次操作错误，供面板显示 */
  lastError: string | null;
}

const g = globalThis as any;

function createState(): AnywhereState {
  return {
    version: VERSION,
    server: null,
    sessionId: null,
    handles: new Map(),
    snapshot: [],
    tail: [],
    cost: 0,
    activeAssistantId: null,
    toolResultsSent: new Set(),
    lastUpdateAt: 0,
    pendingUpdate: { timer: null, id: null, text: "" },
    panelTimers: { heartbeat: null, control: null },
    lastControlSeq: 0,
    startedAt: null,
    lastError: null,
  };
}

function getState(): AnywhereState {
  const existing = g.__piAnywhereDesktop as AnywhereState | undefined;
  if (existing && existing.version === VERSION) return existing;
  // 插件更新后旧版本的服务仍挂在 globalThis 上：关掉，避免旧代码继续处理请求
  if (existing?.server) void existing.server.close().catch(() => undefined);
  const fresh = createState();
  g.__piAnywhereDesktop = fresh;
  return fresh;
}

function sessionIdOf(ctx: Ctx): string {
  try {
    return String(ctx?.sessionManager?.getSessionId?.() ?? "");
  } catch {
    return "";
  }
}

function boundHandle(state: AnywhereState): SessionHandle | undefined {
  return state.sessionId ? state.handles.get(state.sessionId) : undefined;
}

function isBound(state: AnywhereState, ctx: Ctx): boolean {
  return !!state.server && !!state.sessionId && sessionIdOf(ctx) === state.sessionId;
}

function broadcast(state: AnywhereState, data: unknown) {
  state.server?.broadcast(data);
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function modelLabel(model: any): string | undefined {
  if (!model) return undefined;
  return String(model.name || model.id || "");
}

function toolContentToText(content: any): string {
  const blocks: any[] = Array.isArray(content) ? content : [];
  return blocks
    .map((b: any) => {
      if (typeof b === "string") return b;
      if (b?.type === "text") return b.text;
      if (b?.type === "image") return "[图片结果]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function broadcastContextUsage(state: AnywhereState, ctx: Ctx) {
  try {
    const usage = ctx?.getContextUsage?.();
    if (usage) {
      broadcast(state, {
        type: "context_usage",
        tokens: usage.tokens,
        contextWindow: usage.contextWindow,
        percent: usage.percent,
      });
    }
  } catch {}
}

function flushPendingUpdate(state: AnywhereState) {
  const p = state.pendingUpdate;
  if (p.timer) {
    clearTimeout(p.timer);
    p.timer = null;
  }
}

function broadcastAssistantUpdate(state: AnywhereState, id: string, text: string) {
  const now = Date.now();
  if (now - state.lastUpdateAt >= UPDATE_THROTTLE_MS) {
    state.lastUpdateAt = now;
    broadcast(state, { type: "message_update", id, text });
    return;
  }
  const p = state.pendingUpdate;
  p.id = id;
  p.text = text;
  if (!p.timer) {
    p.timer = setTimeout(() => {
      p.timer = null;
      state.lastUpdateAt = Date.now();
      broadcast(state, { type: "message_update", id: p.id, text: p.text });
    }, UPDATE_THROTTLE_MS);
  }
}

function resetHistory(state: AnywhereState) {
  state.snapshot = [];
  state.tail = [];
  state.cost = 0;
  state.activeAssistantId = null;
  state.toolResultsSent.clear();
  flushPendingUpdate(state);
}

/** 生成二维码时用的手机地址；仅供面板展示 */
function panelStateOf(state: AnywhereState, error: string | null = null): PanelState {
  const server = state.server;
  const handle = boundHandle(state);
  // 仅本机模式没有手机可用的地址：不回退到 127.0.0.1，否则二维码指向手机打不开的地址
  const phoneUrl = server && server.bindHost !== "127.0.0.1" ? preferredUrl(server) : null;
  let qrSvgText: string | null = null;
  if (phoneUrl) {
    try {
      qrSvgText = qrSvg(phoneUrl, 6, 3);
    } catch {
      qrSvgText = null;
    }
  }
  return {
    version: VERSION,
    running: !!server,
    bindHost: server?.bindHost ?? null,
    port: server?.port ?? null,
    localUrl: server?.localUrl ?? null,
    lanUrl: server?.lanUrl ?? null,
    connectUrl: server ? `http://127.0.0.1:${server.port}/connect?token=${server.token}` : null,
    phoneUrl,
    qrSvg: qrSvgText,
    boundSessionId: server ? state.sessionId : null,
    model: modelLabel(handle?.ctx?.model) ?? null,
    clients: server ? server.clientCount() : 0,
    startedAt: server ? state.startedAt : null,
    updatedAt: Date.now(),
    error: error ?? state.lastError,
  };
}

/** 把当前状态写进面板可读的文件（失败只记录，不影响服务）。 */
function syncPanel(state: AnywhereState, error: string | null = null) {
  if (error) state.lastError = error;
  void writePanelState(panelStateOf(state, error)).catch(() => undefined);
}

/** 心跳：让面板能判断扩展是否还在、连接数是否变化。 */
function ensurePanelTimers(state: AnywhereState) {
  if (!state.panelTimers.heartbeat) {
    state.panelTimers.heartbeat = setInterval(() => syncPanel(state), 4000);
    state.panelTimers.heartbeat.unref?.();
  }
  if (!state.panelTimers.control) {
    state.panelTimers.control = setInterval(() => {
      void pollPanelControl(state);
    }, 1200);
    state.panelTimers.control.unref?.();
  }
}

/** 面板点「启动/停止/重启」后，扩展在这里执行。 */
async function pollPanelControl(state: AnywhereState) {
  const control = await readPanelControl();
  if (!control || control.seq <= state.lastControlSeq) return;
  state.lastControlSeq = control.seq;
  // 插件重启后不应补放过期请求
  if (!isFreshControl(control)) return;
  await applyPanelControl(state, control);
}

function resolveHandle(state: AnywhereState, sessionId?: string): SessionHandle | undefined {
  if (sessionId) {
    const exact = state.handles.get(sessionId);
    if (exact) return exact;
  }
  if (state.sessionId) {
    const bound = state.handles.get(state.sessionId);
    if (bound) return bound;
  }
  const all = [...state.handles.values()];
  return all.length === 1 ? all[0] : undefined;
}

/**
 * 启动服务并绑定会话（面板与自动启动共用）。
 * 已有服务时只换绑会话，不换端口与 token，手机端收到新的 init 自动刷新。
 */
async function startForSession(state: AnywhereState, sessionId: string) {
  if (state.server) {
    if (state.sessionId === sessionId) return;
    const previous = boundHandle(state);
    try {
      previous?.ctx?.ui?.setStatus?.(STATUS_KEY, undefined);
    } catch {}
    resetHistory(state);
    state.sessionId = sessionId;
    const handle = state.handles.get(sessionId);
    if (handle) setStatusLine(state, handle.ctx);
    broadcast(state, { type: "init", ...initialState(state) });
    return;
  }
  const previous = boundHandle(state);
  try {
    previous?.ctx?.ui?.setStatus?.(STATUS_KEY, undefined);
  } catch {}
  resetHistory(state);
  state.sessionId = sessionId;
  await startService(state);
  state.startedAt = Date.now();
  const handle = state.handles.get(sessionId);
  if (handle) setStatusLine(state, handle.ctx);
}

async function applyPanelControl(state: AnywhereState, control: PanelControl) {
  const handle = resolveHandle(state, control.sessionId);
  if (!handle) {
    syncPanel(state, "没有可用会话：请先在 PI-Desktop 中打开一个会话并对话一次，让插件在会话里加载。");
    return;
  }
  const sid = sessionIdOf(handle.ctx) || control.sessionId || "";
  if (!sid) {
    syncPanel(state, "无法确认目标会话，请在 /anywhere 命令中使用。");
    return;
  }
  try {
    if (control.action === "stop") {
      await stopService(state);
    } else if (control.action === "restart") {
      await stopService(state);
      await startForSession(state, sid);
    } else {
      await startForSession(state, sid);
    }
    syncPanel(state);
  } catch (err: any) {
    syncPanel(state, `操作失败：${err?.message || err}`);
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function preferredUrl(server: AnywhereServer): string {
  return server.lanUrl ?? server.localUrl;
}

function connectPageUrl(server: AnywhereServer): string {
  return `http://127.0.0.1:${server.port}/connect?token=${server.token}`;
}

function renderConnectPage(state: AnywhereState): string {
  const server = state.server;
  if (!server) return "<!doctype html><p>pi-anywhere 未运行</p>";
  const target = preferredUrl(server);
  const lanNote = server.lanUrl
    ? "手机需与电脑连接同一局域网（同一 Wi-Fi）。"
    : "未检测到局域网 IPv4 地址，下面只有本机地址，手机无法访问。";
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>pi-anywhere 连接</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f1115;color:#e6e6e6;display:flex;flex-direction:column;align-items:center;padding:32px 16px;margin:0}
.qr{background:#fff;padding:12px;border-radius:12px;margin:20px 0}
.qr svg{display:block;max-width:80vw;height:auto}
code{background:#1d2129;padding:6px 10px;border-radius:6px;word-break:break-all;display:inline-block;max-width:90vw}
p{max-width:560px;line-height:1.6;text-align:center}
.dim{color:#9aa0a6;font-size:13px}
</style></head><body>
<h2>📱 pi-anywhere 已就绪</h2>
<div class="qr">${qrSvg(target)}</div>
<p>手机扫码，或在手机浏览器打开：<br><code>${escapeHtml(target)}</code></p>
<p class="dim">${escapeHtml(lanNote)}如果手机打不开，请检查 Windows 防火墙是否允许 PI-Desktop 在专用网络上通信。</p>
<p class="dim">本机地址：<code>${escapeHtml(server.localUrl)}</code></p>
<p class="dim">关闭：在 PI-Desktop 对话框输入 <code>/anywhere stop</code></p>
</body></html>`;
}

/** 在系统默认浏览器打开 URL（URL 只含 http://ip:port/path?token=hex，不经过 shell） */
function openInBrowser(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const [cmd, args] =
      process.platform === "win32"
        ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
        : process.platform === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]];
    try {
      const child = spawn(cmd, args as string[], { detached: true, stdio: "ignore", windowsHide: true });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

function copyToClipboard(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const [cmd, args] =
      process.platform === "win32"
        ? ["clip.exe", []]
        : process.platform === "darwin"
          ? ["pbcopy", []]
          : ["xclip", ["-selection", "clipboard"]];
    try {
      const child = spawn(cmd, args as string[], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
      child.once("error", reject);
      child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code}`))));
      child.stdin?.end(text);
    } catch (err) {
      reject(err);
    }
  });
}

function setStatusLine(state: AnywhereState, ctx: Ctx) {
  try {
    const server = state.server;
    ctx?.ui?.setStatus?.(STATUS_KEY, server ? `📱 pi-anywhere：${preferredUrl(server)}` : undefined);
  } catch {}
}

async function showAccessInfo(state: AnywhereState, ctx: Ctx, title: string) {
  const server = state.server;
  if (!server) return;
  setStatusLine(state, ctx);
  const target = preferredUrl(server);
  const OPEN = "在浏览器打开二维码页（手机扫码）";
  const COPY = "复制手机访问地址";
  const DONE = "完成";
  const choice = await ctx.ui.select(`${title}\n${target}`, [OPEN, COPY, DONE]);
  try {
    if (choice === OPEN) await openInBrowser(connectPageUrl(server));
    else if (choice === COPY) {
      await copyToClipboard(target);
      ctx.ui.notify("手机访问地址已复制", "info");
    }
  } catch (err: any) {
    ctx.ui.notify(`操作失败：${err?.message || err}。地址：${target}`, "warning");
  }
}

async function stopService(state: AnywhereState) {
  const handle = boundHandle(state);
  const server = state.server;
  state.server = null;
  state.sessionId = null;
  resetHistory(state);
  if (handle) {
    try {
      handle.ctx?.ui?.setStatus?.(STATUS_KEY, undefined);
    } catch {}
  }
  state.startedAt = null;
  if (server) await server.close().catch(() => undefined);
  syncPanel(state);
}

function systemMessage(state: AnywhereState, text: string) {
  broadcast(state, {
    type: "message_append",
    message: { id: newId("sys"), role: "system", text, timestamp: Date.now() },
  });
}

async function startService(state: AnywhereState) {
  const { port, lanEnabled } = readSettings();
  const token = crypto.randomBytes(12).toString("hex");
  const unsupported = async () => ({ ok: false, error: "PI-Desktop 版暂不支持此操作" });

  state.server = await startServer(port, token, {
    onUserMessage: async (text: string) => {
      const handle = boundHandle(state);
      if (!handle) {
        systemMessage(state, "⚠️ 绑定的会话不可用，请在 PI-Desktop 中重新执行 /anywhere");
        return;
      }
      const content = text.trim();
      if (!content) return;
      try {
        await handle.pi.sendUserMessage(content, { deliverAs: "followUp" });
      } catch (err: any) {
        systemMessage(state, `⚠️ 发送失败：${err?.message || err}`);
      }
    },
    onAbort: async () => {
      const handle = boundHandle(state);
      if (handle && !handle.ctx.isIdle()) {
        handle.ctx.abort();
        systemMessage(state, "⏹ 已请求中止当前任务");
      }
    },
    onSwitchModel: unsupported,
    onSwitchThinkingLevel: unsupported,
    onNavigateTree: unsupported,
    onNewSession: unsupported,
    getTree: () => [],
    onCompact: async () => {
      const handle = boundHandle(state);
      if (!handle) return { ok: false, error: "无活跃会话" };
      if (!handle.ctx.isIdle()) return { ok: false, error: "Pi 正在思考中，请等待当前任务完成后再压缩" };
      try {
        handle.ctx.compact();
        systemMessage(state, "📦 已请求压缩，将在下一轮对话开始前执行");
        return { ok: true };
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) };
      }
    },
    renderConnectPage: () => renderConnectPage(state),
    getInitialState: () => initialState(state),
  }, { bindHost: lanEnabled ? "0.0.0.0" : "127.0.0.1" });
  if (!state.startedAt) state.startedAt = Date.now();
  syncPanel(state);
}

function initialState(state: AnywhereState) {
  const ctx = boundHandle(state)?.ctx;
  let isIdle = true;
  let contextUsage: any;
  let model: string | undefined;
  try {
    isIdle = ctx ? ctx.isIdle() : true;
    contextUsage = ctx?.getContextUsage?.();
    model = modelLabel(ctx?.model);
  } catch {}
  return {
    isIdle,
    model,
    modelReasoning: false,
    models: [],
    contextUsage,
    sessionCost: state.cost,
    history: [...state.snapshot, ...state.tail],
    capabilities: CAPABILITIES,
    notice: NOTICE,
  };
}

/** 把 pi-agent-core 的消息列表转成手机端消息（复用 CLI 版的会话条目解析） */
function messagesToChat(messages: any[]): ChatMessage[] {
  const entries = messages.map((message, index) => ({
    type: "message",
    id: `ctx-${index}`,
    message,
    timestamp: message?.timestamp,
  }));
  return parseSessionEntriesToMessages(entries);
}

export default function piAnywhereDesktop(pi: Pi) {
  const state = getState();
  ensurePanelTimers(state);
  syncPanel(state);

  const track = (ctx: Ctx) => {
    const sid = sessionIdOf(ctx);
    if (!sid) return;
    const existing = state.handles.get(sid);
    if (existing && existing.pi === pi) {
      existing.ctx = ctx;
      existing.disposed = false;
    } else {
      state.handles.set(sid, { pi, ctx, disposed: false });
    }
  };

  pi.on("session_start", (_event: any, ctx: Ctx) => {
    track(ctx);
    ensurePanelTimers(state);
    if (isBound(state, ctx)) {
      // 同一会话的 runtime 重建（换模型/模式等）：接上新句柄并推送最新状态（含模型名）
      setStatusLine(state, ctx);
      broadcast(state, { type: "init", ...initialState(state) });
      syncPanel(state);
      return;
    }
    // 自动启动：设置里开启后，会话加载插件即启动并绑定（不弹窗）
    if (!state.server && readSettings().autoStart) {
      const sid = sessionIdOf(ctx);
      if (sid) {
        void startForSession(state, sid).catch((err: any) => {
          syncPanel(state, `自动启动失败：${err?.message || err}`);
        });
      }
    }
  });

  pi.on("session_shutdown", (_event: any, ctx: Ctx) => {
    const handle = state.handles.get(sessionIdOf(ctx));
    // 只标记失效；服务由 /anywhere stop 或 sidecar 退出结束
    if (handle && handle.pi === pi) handle.disposed = true;
  });

  pi.on("agent_start", (_event: any, ctx: Ctx) => {
    track(ctx);
    if (!isBound(state, ctx)) return;
    broadcast(state, { type: "status", status: "thinking" });
  });

  pi.on("agent_settled", (_event: any, ctx: Ctx) => {
    if (!isBound(state, ctx)) return;
    flushPendingUpdate(state);
    broadcast(state, { type: "status", status: "idle" });
    state.toolResultsSent.clear();
    broadcastContextUsage(state, ctx);
  });

  // 每次请求模型前拿到完整消息列表：作为手机端历史快照（只读，不改写上下文）
  pi.on("context", (event: any, ctx: Ctx) => {
    if (!isBound(state, ctx)) return undefined;
    try {
      if (Array.isArray(event?.messages)) {
        state.snapshot = messagesToChat(event.messages);
        state.tail = [];
      }
    } catch {}
    return undefined;
  });

  pi.on("message_start", (event: any, ctx: Ctx) => {
    if (!isBound(state, ctx)) return;
    const message = event?.message;
    if (message?.role === "user") {
      const images = extractImagesFromMessage(message);
      const chat: ChatMessage = {
        id: newId("u"),
        role: "user",
        text: extractTextFromMessage(message),
        images: images.length > 0 ? images : undefined,
        timestamp: Date.now(),
      };
      state.tail.push(chat);
      broadcast(state, { type: "message_append", message: chat });
    } else if (message?.role === "assistant") {
      const id = newId("a");
      state.activeAssistantId = id;
      broadcast(state, {
        type: "message_append",
        message: { id, role: "assistant", text: "", timestamp: Date.now() },
      });
    }
  });

  pi.on("message_update", (event: any, ctx: Ctx) => {
    if (!isBound(state, ctx)) return;
    const message = event?.message;
    if (message?.role !== "assistant" || !state.activeAssistantId) return;
    broadcastAssistantUpdate(state, state.activeAssistantId, extractTextFromMessage(message));
  });

  pi.on("message_end", (event: any, ctx: Ctx) => {
    if (!isBound(state, ctx)) return;
    const message = event?.message;
    if (message?.role !== "assistant") return;
    flushPendingUpdate(state);
    const id = state.activeAssistantId ?? newId("a");
    state.activeAssistantId = null;
    const text = extractTextFromMessage(message);
    broadcast(state, { type: "message_end", id, text });
    const [parsed] = messagesToChat([message]);
    if (parsed) state.tail.push({ ...parsed, id });
    const cost = message?.usage?.cost?.total;
    if (typeof cost === "number" && Number.isFinite(cost)) {
      state.cost += cost;
      broadcast(state, { type: "session_cost", cost: state.cost });
    }
    broadcastContextUsage(state, ctx);
  });

  pi.on("tool_call", (event: any, ctx: Ctx) => {
    if (!isBound(state, ctx)) return undefined;
    broadcast(state, {
      type: "tool_call",
      toolCallId: event?.toolCallId || newId("tc"),
      toolName: event?.toolName,
      input: event?.input,
    });
    return undefined;
  });

  const recordToolResult = (toolCallId: string, result: string, isError: boolean) => {
    for (let i = state.tail.length - 1; i >= 0; i--) {
      const tc = state.tail[i].toolCalls?.find((call) => call.id === toolCallId);
      if (tc) {
        tc.result = result;
        tc.isError = isError;
        tc.status = isError ? "error" : "done";
        return;
      }
    }
  };

  pi.on("tool_result", (event: any, ctx: Ctx) => {
    if (!isBound(state, ctx)) return undefined;
    const toolCallId = String(event?.toolCallId ?? "");
    state.toolResultsSent.add(toolCallId);
    const result = toolContentToText(event?.content);
    const isError = !!event?.isError;
    recordToolResult(toolCallId, result, isError);
    broadcast(state, { type: "tool_result", toolCallId, toolName: event?.toolName, result, isError });
    return undefined;
  });

  // 兜底：被拦截/中止的调用不触发 tool_result，但会触发 tool_execution_end
  pi.on("tool_execution_end", (event: any, ctx: Ctx) => {
    if (!isBound(state, ctx)) return;
    const toolCallId = String(event?.toolCallId ?? "");
    if (state.toolResultsSent.has(toolCallId)) return;
    state.toolResultsSent.add(toolCallId);
    const result =
      toolContentToText(event?.result?.content) || (event?.isError ? "调用未执行（被拦截或中止）" : "调用未执行");
    recordToolResult(toolCallId, result, !!event?.isError);
    broadcast(state, { type: "tool_result", toolCallId, toolName: event?.toolName, result, isError: !!event?.isError });
  });

  pi.on("session_compact", (_event: any, ctx: Ctx) => {
    if (!isBound(state, ctx)) return;
    systemMessage(state, "📦 会话已压缩，历史已浓缩为摘要");
    broadcastContextUsage(state, ctx);
  });

  pi.registerCommand("anywhere", {
    description: "启动或管理手机局域网远程访问（/anywhere [status|restart|stop]）",
    handler: async (args: string, ctx: Ctx) => {
      track(ctx);
      const sid = sessionIdOf(ctx);
      const cmd = String(args ?? "").trim().toLowerCase();

      if (cmd === "stop") {
        if (!state.server) {
          ctx.ui.notify("pi-anywhere 当前未运行", "info");
          return;
        }
        await stopService(state);
        setStatusLine(state, ctx);
        ctx.ui.notify("pi-anywhere 已停止", "info");
        return;
      }

      if (cmd === "status" || cmd === "url") {
        if (!state.server) {
          ctx.ui.notify("pi-anywhere 未启动，输入 /anywhere 启动", "warning");
          return;
        }
        await showAccessInfo(state, ctx, "pi-anywhere 运行中");
        return;
      }

      if (cmd && cmd !== "restart" && cmd !== "start") {
        ctx.ui.notify("用法：/anywhere [status|restart|stop]", "warning");
        return;
      }

      if (cmd === "restart" && state.server) await stopService(state);

      if (state.server) {
        if (state.sessionId !== sid) {
          // 换绑到当前会话：服务不重启（端口和 token 不变），向已连接的手机推送新会话的初始状态
          await startForSession(state, sid);
          systemMessage(state, "🔁 已切换到另一个 PI-Desktop 会话");
          await showAccessInfo(state, ctx, "pi-anywhere 已切换到当前会话");
          return;
        }
        await showAccessInfo(state, ctx, "pi-anywhere 运行中");
        return;
      }

      try {
        await startForSession(state, sid);
      } catch (err: any) {
        state.server = null;
        state.sessionId = null;
        state.startedAt = null;
        syncPanel(state, `启动失败：${err?.message || err}`);
        ctx.ui.notify(`pi-anywhere 启动失败：${err?.message || err}`, "error");
        return;
      }
      await showAccessInfo(state, ctx, "pi-anywhere 已启动");
    },
  });
}
