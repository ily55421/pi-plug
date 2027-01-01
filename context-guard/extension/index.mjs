import { readFileSync } from "node:fs";
import { mkdir, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import config from "../config.cjs";
import historyStoreModule from "../history-store.cjs";
import { PLUGIN_ID, registerGuard } from "./core.mjs";
import { createRolloverStrategy } from "./context-strategy.mjs";
import bindings from "../provider-binding.cjs";

const { HistoryStore } = historyStoreModule;
const directory = join(process.env.PI_DESKTOP_DATA_DIR || join(homedir(), ".pi-desktop"), "plugins", "data", PLUGIN_ID);
let historyStore = null;
function getHistoryStore() {
  if (!historyStore) historyStore = new HistoryStore(join(directory, "history-index.sqlite"), { legacyPath: join(directory, "history-index.json") });
  return historyStore;
}
function readSettings() {
  try {
    const raw = readFileSync(join(directory, "settings.json"), "utf8");
    if (raw.length > 65536) return { ...config.DEFAULTS };
    return config.normalize(JSON.parse(raw));
  } catch { return { ...config.DEFAULTS }; }
}
function readPrivate(prefix, id) {
  try {
    const hash = createHash("sha256").update(id).digest("hex").slice(0, 24);
    const raw = readFileSync(join(directory, `${prefix}-${hash}.json`), "utf8");
    return raw.length <= 32768 ? JSON.parse(raw) : {};
  } catch { return {}; }
}
function readBinding(id) {
  try {
    const raw = readFileSync(join(directory, "bindings.json"), "utf8");
    if (raw.length > 32768) return null;
    const value = JSON.parse(raw);
    return value?.schemaVersion === 1 ? value.records?.[bindings.bindingKey(id)] || null : null;
  } catch { return null; }
}
let publications = Promise.resolve();
function publish(status) {
  const operation = publications.catch(() => {}).then(async () => {
    const name = `status-${createHash("sha256").update(status.sessionId).digest("hex").slice(0, 24)}.json`;
    const destination = join(directory, name);
    const temporary = `${destination}.${process.pid}.tmp`;
    await mkdir(directory, { recursive: true });
    await writeFile(temporary, JSON.stringify(status), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, destination);
  });
  publications = operation;
  return operation;
}
export default function contextGuard(pi) {
  // 与宿主“上下文策略”共享的会话状态：activate 由宿主在选中本插件策略时调用。
  const strategyState = { active: false, model: null, sessionId: null };
  // 宿主 0.25.2+ 才会提供 registerContextStrategy；旧宿主或未在 manifest 声明时会抛错，保留原有交接模式即可。
  if (typeof pi.registerContextStrategy === "function") {
    try { pi.registerContextStrategy(createRolloverStrategy({ readSettings, state: strategyState })); }
    catch { /* 未声明策略或注册被拒绝：不影响原有系统压缩与交接逻辑。 */ }
  }
  return registerGuard(pi, { readSettings, getStore: getHistoryStore, publish, readState: id => readPrivate("status", id),
    readControl: id => readPrivate("system", id), readBinding, strategyState });
}
