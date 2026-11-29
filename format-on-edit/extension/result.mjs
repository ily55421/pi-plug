import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const PLUGIN_VERSION = "0.4.1";

function resolvePath(filePath, ctx) {
  const raw = String(filePath ?? "");
  return isAbsolute(raw) ? resolve(raw) : resolve(ctx?.cwd || process.cwd(), raw);
}

function pathKey(filePath, ctx) {
  let path = resolvePath(filePath, ctx);
  try { path = realpathSync.native(path); } catch { /* 删除后的路径仍可定位保护记录。 */ }
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function resultRecord(event) {
  if (event?.details && typeof event.details === "object" && !Array.isArray(event.details)) return event.details;
  for (const part of event?.content ?? []) {
    if (part?.type !== "text" || typeof part.text !== "string") continue;
    try {
      const data = JSON.parse(part.text);
      if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch { /* 兼容纯文本工具结果。 */ }
  }
  return null;
}

function appendNotice(content, notice) {
  if (!notice) return content;
  const next = Array.isArray(content) ? content.slice() : [];
  const index = next.findIndex((part) => part?.type === "text" && typeof part.text === "string");
  if (index !== -1) {
    try {
      JSON.parse(next[index].text);
      // JSON 工具结果保持为可解析的单独文本块。
      return [...next, { type: "text", text: notice.trimStart() }];
    } catch { /* 旧式纯文本仍在原文本后追加说明。 */ }
    next[index] = { ...next[index], text: next[index].text + notice };
    return next;
  }
  return [...next, { type: "text", text: notice.trimStart() }];
}

function replaceStaleTag(content, oldTag, newTag, filePath, ctx) {
  if (!Array.isArray(content) || !oldTag || !newTag || oldTag === newTag) return content;
  return content.map((part) => {
    if (part?.type !== "text" || typeof part.text !== "string") return part;
    const text = part.text.replace(/^\[([^\r\n]+)#([0-9a-f]{4})\]/gim, (header, path, tag) => {
      if (tag.toUpperCase() !== oldTag.toUpperCase()) return header;
      if (filePath && pathKey(path, ctx) !== pathKey(filePath, ctx)) return header;
      return `[${path}#${newTag}]`;
    });
    return text === part.text ? part : { ...part, text };
  });
}

/** 同步宿主 JSON、details 和兼容文本头，不修改 diff 正文或其他路径。 */
function reconcileResult(event, absolutePath, snapshot, ctx, { requiresRead = false, reason = "" } = {}) {
  const metadata = { version: PLUGIN_VERSION, requiresRead, reason };
  function patch(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return data;
    if (typeof data.path !== "string" || pathKey(data.path, ctx) !== pathKey(absolutePath, ctx)) return data;
    const next = { ...data, formatOnEdit: metadata };
    if (snapshot?.tag) {
      next.tag = snapshot.tag;
      next.header = `[${typeof data.path === "string" ? data.path : absolutePath}#${snapshot.tag}]`;
    } else {
      // 最终状态未知时，旧锚点不能继续伪装成当前状态。
      delete next.tag;
      delete next.header;
    }
    if (typeof snapshot?.size === "number") {
      if (typeof data.bytes === "number") next.bytes = snapshot.size;
      if (typeof data.fileBytes === "number") next.fileBytes = snapshot.size;
    }
    if (typeof snapshot?.lines === "number" && typeof data.totalLines === "number") next.totalLines = snapshot.lines;
    return next;
  }
  const content = (Array.isArray(event?.content) ? event.content : []).map((part) => {
    if (part?.type !== "text" || typeof part.text !== "string") return part;
    try {
      const data = JSON.parse(part.text);
      const next = patch(data);
      return next === data ? part : { ...part, text: JSON.stringify(next, null, 2) };
    } catch {
      const text = part.text.replace(/^\[([^\r\n]+)#([0-9a-f]{4})\]/gim, (header, path) => (
        pathKey(path, ctx) === pathKey(absolutePath, ctx) ? `[${path}#${snapshot?.tag ?? "UNKNOWN"}]` : header
      ));
      return text === part.text ? part : { ...part, text };
    }
  });
  return { content, details: patch(event?.details ?? { path: absolutePath }) };
}

export { PLUGIN_VERSION, appendNotice, pathKey, reconcileResult, replaceStaleTag, resolvePath, resultRecord };
