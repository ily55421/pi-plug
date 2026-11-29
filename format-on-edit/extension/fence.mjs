import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { MAX_FORMAT_BYTES, tagOf } from "./core.mjs";
import { pathKey, resolvePath, resultRecord } from "./result.mjs";

/** 大文件只流式计算 tag 和核对展示行；时限到后保持保护。 */
async function matchesLargeRead(path, data, shown) {
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const hash = createHash("sha256");
  const expected = new Map(shown.map((row) => [Number(row[1]), row[2].replace(/\r$/, "")]));
  let last = "";
  let index = 0;
  let matches = true;
  let expired = false;
  input.on("data", (chunk) => { if (chunk.length) last = chunk.at(-1); });
  const timer = setTimeout(() => { expired = true; input.destroy(new Error("Read validation deadline exceeded")); }, 4000);
  try {
    for await (let line of lines) {
      if (index === 0) line = line.replace(/^\uFEFF/, "");
      index += 1;
      if (expected.has(index)) {
        if (expected.get(index) !== line) matches = false;
        expected.delete(index);
      }
      if (index > 1) hash.update("\n");
      hash.update(line.replace(/[ \t\r]+$/u, ""));
    }
    if (last === "\n" || last === "\r") hash.update("\n");
    const tag = hash.digest().readUInt16BE(30).toString(16).toUpperCase().padStart(4, "0");
    return !expired && matches && expected.size === 0 && tag === data.tag.toUpperCase();
  } finally { clearTimeout(timer); lines.close(); input.destroy(); }
}

/** 只接受宿主实际成功读取的当前内容，不能凭模型提交的新 tag 解除保护。 */
class ReadFence {
  constructor() { this.sessions = new Map(); }

  mark(session, path, ctx, reason) {
    let paths = this.sessions.get(session);
    if (!paths) this.sessions.set(session, paths = new Map());
    paths.set(pathKey(path, ctx), { path: resolvePath(path, ctx), reason });
  }

  get(session, path, ctx) { return this.sessions.get(session)?.get(pathKey(path, ctx)); }
  count(session) { return this.sessions.get(session)?.size ?? 0; }
  clear(session, path, ctx) {
    const paths = this.sessions.get(session);
    paths?.delete(pathKey(path, ctx));
    if (paths?.size === 0) this.sessions.delete(session);
  }
  shutdown(session) { this.sessions.delete(session); }

  async observeRead(session, event, ctx) {
    if (event?.toolName !== "Read" || event?.isError === true) return false;
    const path = event.input?.path || event.input?.file_path;
    if (typeof path !== "string" || !this.get(session, path, ctx)) return false;
    const data = resultRecord(event);
    if (!/^[0-9A-F]{4}$/i.test(data?.tag ?? "") || typeof data.content !== "string") return false;
    if (typeof data.path !== "string" || pathKey(data.path, ctx) !== pathKey(path, ctx)) return false;
    try {
      const fullPath = resolvePath(path, ctx);
      const info = await stat(fullPath);
      if (info.size !== data.fileBytes) return false;
      const shown = [...data.content.matchAll(/^(\d+):(.*)$/gm)];
      if (!shown.length && info.size !== 0) return false;
      if (shown.some((row) => Number(row[1]) < 1 || !Number.isSafeInteger(Number(row[1])))) return false;
      if (info.size <= MAX_FORMAT_BYTES) {
        const raw = await readFile(fullPath);
        if (tagOf(raw) !== data.tag.toUpperCase()) return false;
        const lines = raw.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
        if (shown.some((row) => row[2].replace(/\r$/, "") !== lines[Number(row[1]) - 1])) return false;
      } else if (!(await matchesLargeRead(fullPath, data, shown))) return false;
      const after = await stat(fullPath);
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs || after.ino !== info.ino) return false;
      this.clear(session, path, ctx);
      return true;
    } catch { return false; }
  }
}

export { ReadFence };
