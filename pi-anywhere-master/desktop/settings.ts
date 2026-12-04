/**
 * 读取插件设置。
 *
 * agent extension 跑在 Agent sidecar，ctx 上没有插件设置接口；宿主把用户设置
 * 落在固定路径的扁平 JSON：
 *   <PI_DESKTOP_DATA_DIR | ~/.pi-desktop>/plugins/data/<清洗后的插件 id>/settings.json
 * 读不到或内容非法时一律回退默认值，设置问题不能让插件失效。
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_ID = "local.pi-anywhere";

export interface AnywhereSettings {
  /** 监听端口；0 表示每次随机分配 */
  port: number;
  /** 允许局域网（手机）访问；关闭后只监听 127.0.0.1 */
  lanEnabled: boolean;
  /** 会话加载插件时自动启动 */
  autoStart: boolean;
}

const DEFAULTS: AnywhereSettings = { port: 0, lanEnabled: true, autoStart: false };

/** 插件私有数据目录（宿主对 id 的目录名清洗规则：非 [a-zA-Z0-9._-] 一律换成下划线）。 */
export function pluginDataDir(): string {
  const root = process.env.PI_DESKTOP_DATA_DIR || join(homedir(), ".pi-desktop");
  return join(root, "plugins", "data", PLUGIN_ID.replace(/[^a-zA-Z0-9._-]/g, "_"));
}

export function readSettings(): AnywhereSettings {
  try {
    const parsed = JSON.parse(readFileSync(join(pluginDataDir(), "settings.json"), "utf8"));
    const port = Number(parsed?.port);
    return {
      port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULTS.port,
      lanEnabled: typeof parsed?.lanEnabled === "boolean" ? parsed.lanEnabled : DEFAULTS.lanEnabled,
      autoStart: typeof parsed?.autoStart === "boolean" ? parsed.autoStart : DEFAULTS.autoStart,
    };
  } catch {
    return { ...DEFAULTS };
  }
}
