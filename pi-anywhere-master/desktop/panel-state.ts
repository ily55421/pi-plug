/**
 * 面板 ↔ 扩展的桥。
 *
 * 扩展跑在 Agent sidecar，面板跑在沙箱渲染进程，两边没有共享内存，也没有可用的
 * message bus（ExtensionAPI 没有 bus）。因此用插件私有数据目录里的两个文件：
 *
 *   panel-state.json   扩展写，面板读（运行状态、地址、二维码、绑定会话）
 *   panel-control.json 面板写，扩展轮询读（start / stop / restart 请求）
 *
 * 两个文件都以"临时文件 + rename"原子写入，避免读到半个 JSON。扩展轮询间隔 1.2s，
 * 只做一次 readFile + JSON.parse，代价可忽略。
 */
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pluginDataDir } from "./settings.js";

export const STATE_FILE = "panel-state.json";
export const CONTROL_FILE = "panel-control.json";

/** 控制请求超过这个时间就视为过期（插件重启后不应补放旧请求） */
const CONTROL_TTL_MS = 30_000;

export interface PanelState {
  version: string;
  running: boolean;
  /** 监听地址；仅本机模式为 127.0.0.1 */
  bindHost: string | null;
  port: number | null;
  localUrl: string | null;
  lanUrl: string | null;
  /** 电脑上打开二维码页的地址 */
  connectUrl: string | null;
  /** 手机应访问的地址（优先局域网） */
  phoneUrl: string | null;
  /** 二维码 SVG（由扩展生成，面板只做白名单校验后插入） */
  qrSvg: string | null;
  boundSessionId: string | null;
  model: string | null;
  clients: number;
  startedAt: number | null;
  updatedAt: number;
  error: string | null;
}

export type PanelAction = "start" | "stop" | "restart";

export interface PanelControl {
  seq: number;
  action: PanelAction;
  sessionId?: string;
  requestedAt: number;
}

export async function writePanelState(state: PanelState): Promise<void> {
  const dir = pluginDataDir();
  await mkdir(dir, { recursive: true });
  const file = join(dir, STATE_FILE);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** 读面板写下的控制请求；文件缺失或格式非法时返回 null。 */
export async function readPanelControl(): Promise<PanelControl | null> {
  try {
    const raw = await readFile(join(pluginDataDir(), CONTROL_FILE), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const seq = Number(parsed.seq);
    const action = parsed.action;
    if (!Number.isFinite(seq) || (action !== "start" && action !== "stop" && action !== "restart")) return null;
    const requestedAt = Number(parsed.requestedAt);
    return {
      seq,
      action,
      sessionId: typeof parsed.sessionId === "string" && parsed.sessionId ? parsed.sessionId : undefined,
      requestedAt: Number.isFinite(requestedAt) ? requestedAt : 0,
    };
  } catch {
    return null;
  }
}

export function isFreshControl(control: PanelControl, now = Date.now()): boolean {
  return now - control.requestedAt <= CONTROL_TTL_MS;
}

/** 面板侧同步读取状态（插件进程用；读不到返回 null）。 */
export function readPanelStateSync(): PanelState | null {
  try {
    const raw = readFileSync(join(pluginDataDir(), STATE_FILE), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as PanelState;
  } catch {
    return null;
  }
}
