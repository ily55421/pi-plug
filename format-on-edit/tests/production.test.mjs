import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import formatOnEdit from "../extension/index.mjs";
import { tagOf } from "../extension/core.mjs";

function hostExec(command, args, options) {
  return new Promise((resolve) => {
    execFile(command, args, { ...options, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => resolve({
      code: error ? (typeof error.code === "number" ? error.code : undefined) : 0,
      stdout: String(stdout || ""), stderr: String(stderr || ""), killed: Boolean(error?.killed || error?.name === "AbortError"),
    }));
  });
}

test("生产入口：真实 gofmt、受保护提交、JSON 同步与 Read 后解锁", { skip: process.platform !== "win32" }, async (t) => {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "foe-production-"));
  const original = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = directory;
  const handlers = new Map();
  const ctx = { cwd: directory, sessionManager: { getSessionId: () => directory } };
  t.after(async () => {
    handlers.get("session_shutdown")?.({}, ctx);
    if (original === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = original;
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  });
  const settings = join(directory, "plugins/data/local.format-on-edit/settings.json");
  await mkdir(dirname(settings), { recursive: true });
  await writeFile(settings, JSON.stringify({ formatOnEdit: true }));
  formatOnEdit({ on: (name, handler) => handlers.set(name, handler), registerTool() {}, exec: hostExec, log() {} });
  const path = join(directory, "中文 源码.go");
  const before = Buffer.from('package main\nfunc first(){println("中文")}\nfunc target(){}\n');
  await writeFile(path, before);
  const record = { path, tag: tagOf(before), header: `[${path}#${tagOf(before)}]`, bytes: before.length };
  const output = await handlers.get("tool_result")({ toolName: "Write", input: { path }, content: [{ type: "text", text: JSON.stringify(record) }], details: record, isError: false }, ctx);
  const current = await readFile(path);
  assert.notDeepEqual(current, before);
  assert.match(current.toString(), /func target\(\)\s+\{\}/);
  const result = JSON.parse(output.content[0].text);
  assert.equal(result.tag, tagOf(current));
  assert.equal(output.details.tag, result.tag);
  assert.equal(output.details.bytes, current.length);
  assert.equal(output.details.formatOnEdit.requiresRead, true);
  const nextEdit = { toolName: "Edit", input: { path, tag: result.tag, ops: "PUT 2.=2:\n+wrong line" } };
  assert.equal((await handlers.get("tool_call")(nextEdit, ctx)).block, true);
  const lines = current.toString().split("\n");
  if (lines.at(-1) === "") lines.pop();
  const read = { path, tag: tagOf(current), fileBytes: current.length, content: `[${path}#${tagOf(current)}]\n` + lines.map((line, i) => `${i + 1}:${line}`).join("\n") };
  await handlers.get("tool_result")({ toolName: "Read", input: { path }, details: read, content: [{ type: "text", text: JSON.stringify(read) }] }, ctx);
  assert.equal(await handlers.get("tool_call")(nextEdit, ctx), undefined);
});
