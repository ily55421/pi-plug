import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import formatOnEdit from "../extension/index.mjs";
import { tagOf } from "../extension/core.mjs";
import { reconcileResult } from "../extension/result.mjs";
import { ReadFence } from "../extension/fence.mjs";

function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }
function setup(t, settings = { formatOnEdit: true }, extraExecution = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "foe-safety-"));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = dir;
  const settingsPath = join(dir, "plugins/data/local.format-on-edit/settings.json");
  fs.mkdirSync(dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  const handlers = new Map();
  const tools = new Map();
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => dir } };
  let commits = 0;
  const execution = {
    async renderFormat(_pi, _formatter, _path, before) { return { ok: true, output: Buffer.from(before.toString().replace("first", "formatted_first")) }; },
    async commitFormatted(_pi, path, before, after) {
      commits += 1;
      if (!fs.readFileSync(path).equals(before)) return { ok: false, conflict: true, reason: "file changed during formatting" };
      fs.writeFileSync(path, after);
      return { ok: true, changed: true };
    },
    async runCommand() { return { code: 0, killed: false, stdout: "", stderr: "" }; },
    ...extraExecution,
  };
  formatOnEdit({ on: (name, fn) => handlers.set(name, fn), registerTool: (tool) => tools.set(tool.name, tool), log() {} }, { execution });
  t.after(() => {
    handlers.get("session_shutdown")({}, ctx);
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, ctx, handlers, settingsPath,
    write(path = "a.go", content = "package main\nfunc first(){}\n") {
      const full = join(dir, path); fs.mkdirSync(dirname(full), { recursive: true }); fs.writeFileSync(full, content); return full;
    },
    emit(name, event) { return handlers.get(name)(event, ctx); },
    status() { return tools.get("format_on_edit_status").execute("c", {}, null, null, ctx).details; },
    commits: () => commits,
  };
}
function receipt(path, extra = {}) {
  const raw = fs.readFileSync(path);
  const tag = tagOf(raw);
  const data = { path, root: "scratch", bytes: raw.length, tag, header: `[${path}#${tag}]`, ops: ["PUT 2.=2:"], review: { marker: "preserve" } };
  return { toolName: "Edit", toolCallId: "t", input: { path }, content: [{ type: "text", text: JSON.stringify(data, null, 2) }], details: data, isError: false, ...extra };
}
function readReceipt(path) {
  const raw = fs.readFileSync(path);
  const text = raw.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const rows = text.split("\n"); if (rows.at(-1) === "") rows.pop();
  const data = { path, root: "scratch", tag: tagOf(raw), fileBytes: raw.length, totalLines: rows.length, content: `[${path}#${tagOf(raw)}]\n` + rows.map((line, i) => `${i + 1}:${line}`).join("\n") };
  return { toolName: "Read", input: { path }, details: data, content: [{ type: "text", text: JSON.stringify(data) }], isError: false };
}
function body(out) { return JSON.parse(out.content[0].text); }
function texts(out) { return out.content.map((part) => part.text ?? "").join("\n"); }

test("宿主真实 JSON：tag/header/details/bytes 同步，JSON 独立可解析且保留 review", async (t) => {
  const f = setup(t);
  const path = f.write();
  const old = receipt(path);
  const out = await f.emit("tool_result", old);
  const live = tagOf(fs.readFileSync(path));
  assert.notEqual(live, old.details.tag);
  assert.equal(body(out).tag, live);
  assert.equal(body(out).header, `[${path}#${live}]`);
  assert.equal(body(out).bytes, fs.statSync(path).size);
  assert.equal(out.details.tag, live);
  assert.deepEqual(out.details.review, { marker: "preserve" });
  assert.equal(out.details.formatOnEdit.requiresRead, true);
  assert.ok(out.content.length > 1);
  assert.equal(Object.hasOwn(out, "isError"), false);
});

test("防错行：只采用新 tag 不能绕过保护，成功 Read 后才允许 Edit", async (t) => {
  const f = setup(t);
  const path = f.write();
  const out = await f.emit("tool_result", receipt(path));
  const edit = { toolName: "Edit", input: { path, tag: out.details.tag, ops: "PUT 2.=2:\n+wrong line" } };
  assert.equal((await f.emit("tool_call", edit)).block, true);
  assert.equal(f.status().pendingReads, 1);
  await f.emit("tool_result", readReceipt(path));
  assert.equal(f.status().pendingReads, 0);
  assert.equal(await f.emit("tool_call", edit), undefined);
});

test("失败 Read、旧 Read 和伪造行内容都不能解除保护", async (t) => {
  const f = setup(t);
  const path = f.write();
  const stale = readReceipt(path);
  await f.emit("tool_result", receipt(path));
  await f.emit("tool_result", { ...readReceipt(path), isError: true });
  await f.emit("tool_result", stale);
  const forged = readReceipt(path);
  forged.details.content = "1:not the actual line";
  await f.emit("tool_result", forged);
  assert.equal(f.status().pendingReads, 1);
  assert.equal((await f.emit("tool_call", { toolName: "Edit", input: { path } })).block, true);
});

test("内容未变：不添加重读要求，不启动提交", async (t) => {
  const f = setup(t, undefined, { async renderFormat(_pi, _formatter, _path, before) { return { ok: true, output: before }; } });
  const path = f.write();
  const out = await f.emit("tool_result", receipt(path));
  assert.equal(out.details.formatOnEdit.requiresRead, false);
  assert.equal(f.commits(), 0);
  assert.equal(await f.emit("tool_call", { toolName: "Edit", input: { path } }), undefined);
});

test("交错写入：条件提交拒绝旧输出，保留另一笔源码并同步其 tag", async (t) => {
  const started = deferred(); const resume = deferred();
  const f = setup(t, undefined, { async renderFormat(_pi, _formatter, _path, before) { started.resolve(); await resume.promise; return { ok: true, output: Buffer.from(before.toString() + "// old formatted\n") }; } });
  const path = f.write();
  const pending = f.emit("tool_result", receipt(path));
  await started.promise;
  const newer = "package main\n// concurrent user update\n";
  fs.writeFileSync(path, newer);
  resume.resolve();
  const out = await pending;
  assert.equal(fs.readFileSync(path, "utf8"), newer);
  assert.equal(body(out).tag, tagOf(newer));
  assert.equal(out.details.formatOnEdit.requiresRead, true);
  assert.match(texts(out), /file changed during formatting/);
});

test("同文件后处理：Read 会等处理完成，重复结果不会启动重叠 formatter", async (t) => {
  const started = deferred(); const resume = deferred(); let renders = 0;
  const f = setup(t, undefined, { async renderFormat(_pi, _formatter, _path, before) { renders += 1; started.resolve(); await resume.promise; return { ok: true, output: before }; } });
  const path = f.write();
  const event = receipt(path);
  const first = f.emit("tool_result", event);
  await started.promise;
  const second = f.emit("tool_result", event);
  let readAllowed = false;
  const readCall = f.emit("tool_call", { toolName: "Read", input: { path } }).then((value) => { readAllowed = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readAllowed, false);
  assert.equal(renders, 1);
  resume.resolve();
  await Promise.all([first, second, readCall]);
  assert.equal(renders, 2);
  assert.equal(readAllowed, true);
});

test("checker 写盘：只返回最终 tag，并重新要求 Read", async (t) => {
  let path;
  const f = setup(t, { formatOnEdit: true, verifyOnEdit: true, verifyCommand: "checker --fix" }, { async runCommand() { fs.appendFileSync(path, "// checker change\n"); return { code: 0, killed: false, stdout: "", stderr: "" }; } });
  path = f.write();
  const out = await f.emit("tool_result", receipt(path));
  const live = tagOf(fs.readFileSync(path));
  assert.equal(body(out).tag, live);
  assert.equal(out.details.tag, live);
  assert.ok(texts(out).includes(`to ${live}`));
  assert.match(texts(out), /changed during verification/);
  assert.equal((await f.emit("tool_call", { toolName: "Edit", input: { path } })).block, true);
});

test("会话关闭：中止进行中的渲染，迟到输出不得提交", async (t) => {
  const started = deferred(); const resume = deferred();
  const f = setup(t, undefined, { async renderFormat(_pi, _formatter, _path, before) { started.resolve(); await resume.promise; return { ok: true, output: Buffer.from(before.toString() + "// late\n") }; } });
  const path = f.write();
  const before = fs.readFileSync(path);
  const pending = f.emit("tool_result", receipt(path));
  await started.promise;
  await f.emit("session_shutdown", {});
  resume.resolve();
  await pending;
  assert.deepEqual(fs.readFileSync(path), before);
  assert.equal(f.commits(), 0);
  assert.equal(f.status().pendingReads, 0);
});

test("最终文件状态未知：移除旧 JSON 锚点，保持原工具成功状态", async (t) => {
  let path;
  const f = setup(t, { verifyOnEdit: true, verifyCommand: "checker" }, { async runCommand() { fs.unlinkSync(path); return { code: 1, killed: false, stdout: "checker removed target", stderr: "" }; } });
  path = f.write();
  const out = await f.emit("tool_result", receipt(path));
  assert.equal(body(out).tag, undefined);
  assert.equal(out.details.header, undefined);
  assert.equal(out.details.formatOnEdit.requiresRead, true);
  assert.equal(Object.hasOwn(out, "isError"), false);
});

test("工具结果版本已落后于磁盘：不格式化另一笔更新", async (t) => {
  let renders = 0;
  const f = setup(t, undefined, { async renderFormat() { renders += 1; throw new Error("must not render"); } });
  const path = f.write(); const old = receipt(path);
  fs.writeFileSync(path, "package main\n// newer result\n");
  const out = await f.emit("tool_result", old);
  assert.equal(renders, 0);
  assert.equal(body(out).tag, tagOf(fs.readFileSync(path)));
  assert.equal(out.details.formatOnEdit.requiresRead, true);
});

test("JSON 结果同步不改其他路径、非文本内容或嵌入的旧 tag 字符串", () => {
  const ctx = { cwd: process.cwd() };
  const path = join(process.cwd(), "a.go");
  const other = { path: "other.go", tag: "AAAA", header: "[other.go#AAAA]" };
  const source = { path: "a.go", tag: "AAAA", header: "[a.go#AAAA]", literal: "#AAAA]" };
  const event = { details: source, content: [{ type: "text", text: JSON.stringify(source) }, { type: "text", text: JSON.stringify(other) }, { type: "image", data: "keep" }] };
  const out = reconcileResult(event, path, { tag: "BBBB", size: 12 }, ctx, { requiresRead: true });
  assert.equal(JSON.parse(out.content[0].text).literal, "#AAAA]");
  assert.deepEqual(JSON.parse(out.content[1].text), other);
  assert.deepEqual(out.content[2], event.content[2]);
});

test("仅验证模式：原回执已过期也必须先 Read", async (t) => {
  const f = setup(t, { verifyOnEdit: true, verifyCommand: "checker" });
  const path = f.write();
  const event = receipt(path);
  fs.writeFileSync(path, "package main\n// intervening update\n");
  const out = await f.emit("tool_result", event);
  assert.equal(out.details.tag, tagOf(fs.readFileSync(path)));
  assert.equal(out.details.formatOnEdit.requiresRead, true);
  assert.equal((await f.emit("tool_call", { toolName: "Edit", input: { path } })).block, true);
});

test("结果同步保留无目标路径的独立 JSON 记录", () => {
  const path = join(process.cwd(), "a.go");
  const extra = { message: "keep", tag: "AAAA" };
  const event = { details: { path, tag: "AAAA" }, content: [{ type: "text", text: JSON.stringify(extra) }] };
  const out = reconcileResult(event, path, { tag: "BBBB" }, { cwd: process.cwd() });
  assert.deepEqual(JSON.parse(out.content[0].text), extra);
});

test("局部 Read：只解除已成功读取当前行的文件保护", async (t) => {
  const f = setup(t);
  const path = f.write();
  await f.emit("tool_result", receipt(path));
  const event = readReceipt(path);
  event.details.content = event.details.content.split("\n").at(-1);
  await f.emit("tool_result", event);
  assert.equal(f.status().pendingReads, 0);
});

test("大文件 Read：同大小旧 tag 不解除保护，当前内容可流式核验", async (t) => {
  const f = setup(t);
  const path = f.write("large.go", "\uFEFF" + "package main\r\n" + "// 中文内容  \t\r\n".repeat(130000));
  assert.ok(fs.statSync(path).size > 2 * 1024 * 1024);
  const fence = new ReadFence();
  const event = readReceipt(path);
  event.details.content = event.details.content.split("\n").slice(0, 3).join("\n");
  fence.mark("s", path, f.ctx, "test");
  const originalTag = event.details.tag;
  event.details.tag = originalTag === "AAAA" ? "BBBB" : "AAAA";
  assert.equal(await fence.observeRead("s", event, f.ctx), false);
  event.details.tag = originalTag;
  assert.equal(await fence.observeRead("s", event, f.ctx), true);
  assert.equal(fence.count("s"), 0);
});
