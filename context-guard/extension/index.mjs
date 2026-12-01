import { readFileSync } from "node:fs";
import { mkdir, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import config from "../config.cjs";
import historyIndex from "../history-index.cjs";
import { PLUGIN_ID, registerGuard } from "./core.mjs";
import bindings from "../provider-binding.cjs";

// 仅访问本插件私有目录；不读会话文件、工作区或宿主凭据。
const directory = join(process.env.PI_DESKTOP_DATA_DIR || join(homedir(), ".pi-desktop"), "plugins", "data", PLUGIN_ID);
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
let archiveCache = null;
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
async function readArchive() {
  if (archiveCache) return structuredClone(archiveCache);
  try {
    const raw = readFileSync(join(directory, "history-index.json"), "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_ARCHIVE_BYTES) throw new Error("历史索引超过大小上限。");
    archiveCache = historyIndex.normalizeArchive(JSON.parse(raw));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    archiveCache = historyIndex.emptyArchive();
  }
  return structuredClone(archiveCache);
}
let archiveWrites = Promise.resolve();
function writeArchive(value) {
  const operation = archiveWrites.catch(() => {}).then(async () => {
    const archive = historyIndex.normalizeArchive(value);
    const raw = JSON.stringify(archive);
    if (Buffer.byteLength(raw, "utf8") > MAX_ARCHIVE_BYTES) throw new Error("历史索引超过大小上限，未写入。");
    await mkdir(directory, { recursive: true });
    const destination = join(directory, "history-index.json");
    const temporary = `${destination}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, raw, { encoding: "utf8", mode: 0o600 });
      await rename(temporary, destination);
      archiveCache = archive;
    } finally {
      const { rm } = await import("node:fs/promises");
      await rm(temporary, { force: true }).catch(() => {});
    }
  });
  archiveWrites = operation;
  return operation;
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
  return registerGuard(pi, { readSettings, publish, readState: id => readPrivate("status", id), readControl: id => readPrivate("system", id), readBinding,
    readArchive, writeArchive });
}
