"use strict";

const fs = require("node:fs/promises");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { DEFAULT_SNIPPETS, LIMITS, fail, record, validateSnippet } = require("./core.cjs");
const MAX_BYTES = 65536;
const FILE = "workflow.json";
function defaults() { return { schemaVersion: 1, revision: 0, enabled: true, snippets: DEFAULT_SNIPPETS.map((item) => ({ ...item })) }; }
function validate(value) {
  if (!record(value) || Object.keys(value).some((key) => !["schemaVersion", "revision", "enabled", "snippets"].includes(key)) ||
      value.schemaVersion !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
      typeof value.enabled !== "boolean" || !Array.isArray(value.snippets) || value.snippets.length > LIMITS.snippets) {
    fail("WORKFLOW_CONFIG_INVALID", "工作流配置格式或版本无效，原数据未覆盖。");
  }
  let snippets;
  try { snippets = Array.from(value.snippets, validateSnippet); }
  catch { fail("WORKFLOW_CONFIG_INVALID", "工作流配置中的快捷消息格式无效，原数据未覆盖。"); }
  if (new Set(snippets.map((item) => item.id)).size !== snippets.length) fail("WORKFLOW_CONFIG_INVALID", "快捷消息标识重复，原数据未覆盖。");
  return { schemaVersion: 1, revision: value.revision, enabled: value.enabled, snippets };
}
function createStore(getDirectory) {
  let writes = Promise.resolve();
  async function readDisk(directory) {
    const file = join(directory, FILE);
    let handle;
    try {
      const info = await fs.lstat(file);
      if (!info.isFile() || info.isSymbolicLink()) fail("WORKFLOW_CONFIG_INVALID", "工作流配置必须是私有目录中的普通文件。");
      if (info.size > MAX_BYTES) fail("WORKFLOW_CONFIG_LIMIT", "工作流配置超过 64 KiB，原数据未覆盖。");
      handle = await fs.open(file, "r");
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const result = await handle.read(bytes, size, bytes.length - size, size);
        if (!result.bytesRead) break;
        size += result.bytesRead;
      }
      if (size > MAX_BYTES) fail("WORKFLOW_CONFIG_LIMIT", "工作流配置超过 64 KiB，原数据未覆盖。");
      let value;
      try { value = JSON.parse(bytes.subarray(0, size).toString("utf8")); }
      catch { fail("WORKFLOW_CONFIG_INVALID", "工作流配置 JSON 损坏，原数据未覆盖。"); }
      return validate(value);
    } catch (error) {
      if (error.code === "ENOENT" && !handle) return defaults();
      if (error.code?.startsWith("WORKFLOW_")) throw error;
      fail("WORKFLOW_CONFIG_READ_FAILED", "工作流配置读取失败；任务清单仍可独立使用。");
    } finally { await handle?.close(); }
  }
  async function read() { await writes; return readDisk(await getDirectory()); }
  function save(args) {
    const result = writes.then(async () => {
      if (!record(args) || Object.keys(args).some((key) => !["expectedRevision", "enabled", "snippets"].includes(key)) ||
          !Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 0) {
        fail("WORKFLOW_INVALID_REVISION", "保存快捷消息时必须提供有效的 expectedRevision。");
      }
      const directory = await getDirectory();
      const current = await readDisk(directory);
      if (current.revision !== args.expectedRevision) fail("WORKFLOW_REVISION_CONFLICT", "配置已在其他窗口更新；请保留当前编辑内容，重新加载后合并保存。");
      const next = validate({ schemaVersion: 1, revision: current.revision, enabled: args.enabled, snippets: args.snippets });
      if (JSON.stringify(current) === JSON.stringify(next)) return { ...current, unchanged: true };
      if (current.revision >= Number.MAX_SAFE_INTEGER) fail("WORKFLOW_CONFIG_LIMIT", "工作流配置版本已达上限，未保存。");
      next.revision++;
      const bytes = Buffer.from(JSON.stringify(next, null, 2) + "\n");
      if (bytes.length > MAX_BYTES) fail("WORKFLOW_CONFIG_LIMIT", "工作流配置超过 64 KiB，未保存。");
      const temporary = join(directory, `workflow.${randomUUID()}.tmp`);
      let handle;
      try {
        await fs.mkdir(directory, { recursive: true });
        handle = await fs.open(temporary, "wx");
        await handle.writeFile(bytes);
        await handle.sync();
        await handle.close(); handle = null;
        await fs.rename(temporary, join(directory, FILE));
      } catch {
        fail("WORKFLOW_CONFIG_WRITE_FAILED", "工作流配置保存未确认；请重新加载核对后再保存。");
      } finally {
        await handle?.close();
        await fs.rm(temporary, { force: true }).catch(() => undefined);
      }
      return next;
    });
    writes = result.catch(() => undefined);
    return result;
  }
  return { read, save, settled: () => writes };
}
module.exports = { createStore, defaults, validate, MAX_BYTES, FILE };
