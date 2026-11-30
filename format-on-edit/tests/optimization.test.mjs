import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, sep } from "node:path";
import { tempDirSync } from "./temp.mjs";
import test from "node:test";
import registerFormatOnEdit from "../extension/index.mjs";
import { fakeExecution } from "./fake-execution.mjs";
const formatOnEdit = (pi) => registerFormatOnEdit(pi, { execution: fakeExecution });
import { planFormat, planVerify, tagOf } from "../extension/core.mjs";
import { projectDeclares } from "../extension/project.mjs";

function fixture(t, settings = { formatOnEdit: true }, execImpl) {
  const dir = tempDirSync("foe-opt-");
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = dir;
  const settingsFile = join(dir, "plugins", "data", "local.format-on-edit", "settings.json");
  fs.mkdirSync(dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(settings));
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
    else process.env.PI_DESKTOP_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const handlers = new Map();
  const tools = new Map();
  const calls = [];
  const pi = {
    on: (name, fn) => handlers.set(name, fn),
    registerTool: (tool) => tools.set(tool.name, tool),
    log() {},
    async exec(command, args, options) {
      calls.push({ command, args, options });
      return execImpl ? execImpl(command, args, options) : { code: 0, killed: false, stdout: "", stderr: "" };
    },
  };
  formatOnEdit(pi);
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => dir } };
  t.after(() => handlers.get("session_shutdown")({}, ctx));
  return {
    dir, ctx, calls, settingsFile,
    write(path, content = "") {
      const full = join(dir, path);
      fs.mkdirSync(dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      return full;
    },
    async edit(path, extra = {}) {
      return handlers.get("tool_result")({ toolName: "Edit", input: { path }, content: [{ type: "text", text: "edited" }], ...extra }, ctx);
    },
    emit: (event) => handlers.get("tool_result")(event, ctx),
    status: () => tools.get("format_on_edit_status").execute("c", {}, null, null, ctx),
  };
}

function install(f, packageName, command, script = "") {
  const root = `node_modules/${packageName}`;
  f.write(`${root}/package.json`, JSON.stringify({ bin: { [command]: "cli.cjs" } }));
  return f.write(`${root}/cli.cjs`, script);
}

function text(result) {
  return result.content.map((part) => part.text ?? "").join("\n");
}

async function observeReads(t, fn) {
  const syncReads = [];
  const asyncReads = [];
  const readSync = fs.readFileSync;
  const readAsync = fsp.readFile;
  t.mock.method(fs, "readFileSync", (...args) => { syncReads.push(String(args[0])); return readSync(...args); });
  t.mock.method(fsp, "readFile", (...args) => { asyncReads.push(String(args[0])); return readAsync(...args); });
  syncBuiltinESMExports();
  try {
    return await fn(syncReads, asyncReads);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

test("候选选择：仅有 Biome 配置时不被 Prettier 遮蔽", () => {
  const plan = planFormat({ toolName: "Edit", args: { path: "a.ts" }, exists: (name) => name === "biome.json" });
  assert.equal(plan.formatter.id, "biome");
});

test("候选选择：同时声明时保持 Prettier 优先", () => {
  assert.equal(planFormat({ toolName: "Write", args: { path: "a.ts" }, exists: () => true }).formatter.id, "prettier");
});

test("命令解析：引号、空参数、Windows 路径与显式文件占位符", () => {
  const plan = planVerify({ toolName: "Write", args: { path: "a.ts" }, command: `"C:\\Program Files\\node.exe" check 'two words' "" --file={file}` });
  assert.equal(plan.checker.command, "C:\\Program Files\\node.exe");
  assert.deepEqual(plan.checker.args, ["check", "two words", "", "--file={file}"]);
  assert.equal(plan.checker.fileScoped, true);
});

test("命令解析：未闭合引号和 shell 运算符显式失败且不启动进程", async (t) => {
  const f = fixture(t, { verifyOnEdit: true, verifyCommand: "npm run check && echo ok" });
  const file = f.write("a.ts");
  const result = await f.edit(file);
  assert.match(text(result), /FAILED.*\n[\s\S]*Shell operators/);
  assert.equal(f.calls.length, 0);
  const invalid = planVerify({ toolName: "Edit", args: { path: file }, command: 'node "broken' });
  assert.match(invalid.checker.error, /Unclosed quote/);
});

test("执行状态：formatter killed=true 且 code=0 仍失败", async (t) => {
  const f = fixture(t, undefined, () => ({ code: 0, killed: true }));
  const result = await f.edit(f.write("a.go", "package main\n"));
  assert.match(text(result), /timed out/);
  assert.equal(f.status().details.stats.failed, 1);
  assert.equal(f.status().details.stats.formatted, 0);
});

test("执行状态：缺失退出码不能谎报格式化或验证通过", async (t) => {
  const f = fixture(t, { formatOnEdit: true, verifyOnEdit: true, verifyCommand: "checker" }, () => ({}));
  const result = await f.edit(f.write("a.go", "package main\n"));
  assert.match(text(result), /no exit code/);
  assert.match(text(result), /FAILED/);
  assert.equal(f.status().details.stats.verifyFailed, 1);
});

test("失败写盘：丢弃临时副本中的部分结果，原源码保持不变", async (t) => {
  const f = fixture(t, undefined, (_command, args) => {
    fs.writeFileSync(args.at(-1), "package main\n// partial write\n");
    return { code: 1, stderr: "broken" };
  });
  const file = f.write("a.go", "package main\n");
  const oldTag = tagOf(fs.readFileSync(file));
  const result = await f.edit(file, { content: [{ type: "text", text: `[a.go#${oldTag}] edited` }] });
  const newTag = tagOf(fs.readFileSync(file));
  assert.equal(newTag, oldTag);
  assert.match(text(result), new RegExp(`\\[a.go#${newTag}\\]`));
  assert.match(text(result), /skipped formatting/);
  assert.equal(f.status().details.stats.formatted, 0);
});

test("路径过滤：cwd 本身位于 dist 时相对路径也不能触发格式化或验证", async (t) => {
  const f = fixture(t, { formatOnEdit: true, verifyOnEdit: true, verifyCommand: "checker" });
  f.ctx.cwd = join(f.dir, "dist");
  f.write("dist/a.go", "package main\n");
  assert.equal(await f.edit("a.go"), undefined);
  assert.equal(f.calls.length, 0);
});

test("路径过滤：规范化消除 dist/.. 后的源码不误杀", async (t) => {
  const f = fixture(t);
  f.write("src/a.go", "package main\n");
  await f.edit("dist/../src/a.go");
  assert.equal(f.calls.length, 1);
});

test("依赖判断：同名普通文件不能冒充 prettier 依赖", (t) => {
  const f = fixture(t);
  f.write("prettier", "not a dependency");
  assert.equal(projectDeclares("prettier", f.write("a.ts"), f.ctx), false);
});

test("依赖边界：尾分隔符不导致读取 cwd 上级清单", (t) => {
  const f = fixture(t);
  f.write("package.json", JSON.stringify({ devDependencies: { prettier: "3" } }));
  const file = f.write("child/src/a.ts");
  assert.equal(projectDeclares("prettier", file, { cwd: join(f.dir, "child") + sep }), false);
  assert.equal(projectDeclares("prettier", file, f.ctx), true);
});

test("依赖边界：cwd 外的目标不借用祖先项目依赖", (t) => {
  const f = fixture(t);
  f.write("package.json", JSON.stringify({ devDependencies: { prettier: "3" } }));
  const file = f.write("external/src/a.ts");
  assert.equal(projectDeclares("prettier", file, { cwd: join(f.dir, "other") }), false);
});

test("Biome：识别 biome.jsonc 配置及本地包入口", async (t) => {
  const f = fixture(t);
  f.write("biome.jsonc", "{}");
  const entry = install(f, "@biomejs/biome", "biome");
  const result = await f.edit(f.write("a.ts", "const a = 1\n"));
  assert.match(text(result), /biome reformatted/);
  assert.equal(f.calls[0].command, process.execPath);
  assert.equal(f.calls[0].args[0], entry);
});

test("本地工具：缺少安装时显式失败，不运行 PATH 全局版", async (t) => {
  const f = fixture(t);
  f.write("package.json", JSON.stringify({ devDependencies: { prettier: "3" } }));
  const result = await f.edit(f.write("a.ts"));
  assert.match(text(result), /Project-local prettier executable is not installed/);
  assert.equal(f.calls.length, 0);
});

test("本地工具：真实 Node 子进程运行包入口并更新文件", async (t) => {
  const f = fixture(t, undefined, (command, args, options) => new Promise((done) => {
    execFile(command, args, options, (error, stdout, stderr) => done({ code: error ? 1 : 0, stdout, stderr, killed: false }));
  }));
  f.write("package.json", JSON.stringify({ devDependencies: { prettier: "3" } }));
  install(f, "prettier", "prettier", 'const fs=require("node:fs"); const p=process.argv.at(-1); fs.writeFileSync(p,"const a = 1;\\n");');
  const file = f.write("a.ts", "const a=1");
  const result = await f.edit(file);
  assert.match(text(result), /prettier reformatted/);
  assert.equal(fs.readFileSync(file, "utf8"), "const a = 1;\n");
});

test("tsc：选择最近 tsconfig 并显式设置项目和 cwd", async (t) => {
  const f = fixture(t, { verifyOnEdit: true });
  f.write("package.json", JSON.stringify({ devDependencies: { typescript: "5" } }));
  install(f, "typescript", "tsc");
  f.write("tsconfig.json", "{}");
  const config = f.write("packages/a/tsconfig.json", "{}");
  const file = f.write("packages/a/src/index.ts");
  const result = await f.edit(file);
  assert.match(text(result), /tsc passed/);
  assert.deepEqual(f.calls[0].args.slice(-2), ["--project", config]);
  assert.equal(f.calls[0].options.cwd, dirname(config));
  assert.ok(!f.calls[0].args.includes(file));
});

test("效率：非写文件事件不读设置，同一编辑仅读一次设置", async (t) => {
  const f = fixture(t, { formatOnEdit: true, verifyOnEdit: true, verifyCommand: "checker" });
  const file = f.write("a.go");
  await observeReads(t, async (syncReads) => {
    await f.emit({ toolName: "Read", input: { path: file } });
    assert.equal(syncReads.length, 0);
    await f.edit(file);
    assert.equal(syncReads.filter((path) => path === f.settingsFile).length, 1);
  });
});

test("效率：无依赖的源码与超限文件不读取文件内容", async (t) => {
  const f = fixture(t);
  const ts = f.write("a.ts", "x".repeat(1024 * 1024));
  const go = f.write("big.go", "x".repeat(2 * 1024 * 1024 + 1));
  await observeReads(t, async (_syncReads, asyncReads) => {
    assert.equal(await f.edit(ts), undefined);
    assert.equal(await f.edit(go), undefined);
    assert.deepEqual(asyncReads, []);
  });
  assert.equal(f.calls.length, 0);
});

test("效率：格式化与验证共享清单读取，下一次编辑刷新", async (t) => {
  const f = fixture(t, { formatOnEdit: true, verifyOnEdit: true });
  const pkg = f.write("package.json", JSON.stringify({ devDependencies: { prettier: "3", typescript: "5" } }));
  install(f, "prettier", "prettier");
  install(f, "typescript", "tsc");
  f.write("tsconfig.json", "{}");
  const file = f.write("a.ts");
  await observeReads(t, async (syncReads) => {
    await f.edit(file);
    assert.equal(syncReads.filter((path) => path === pkg).length, 1);
    fs.writeFileSync(pkg, "{}");
    await f.edit(file);
    assert.equal(syncReads.filter((path) => path === pkg).length, 2);
    assert.equal(f.calls.length, 2);
  });
});

test("tag 替换：只更新目标头，不误伤其他头或正文", async (t) => {
  const f = fixture(t, undefined, (_command, args) => {
    fs.writeFileSync(args.at(-1), "package changed\n");
    return { code: 0 };
  });
  const file = f.write("a.go", "package main\n");
  const oldTag = tagOf(fs.readFileSync(file));
  const result = await f.edit(file, { content: [{ type: "text", text: `[a.go#${oldTag}]\n[other.go#${oldTag}]\n1: literal #${oldTag}]` }] });
  const newTag = tagOf(fs.readFileSync(file));
  assert.ok(text(result).includes(`[a.go#${newTag}]`));
  assert.ok(text(result).includes(`[other.go#${oldTag}]`));
  assert.ok(text(result).includes(`1: literal #${oldTag}]`));
});

test("tsc：缺少 tsconfig 时可见地跳过，不误报验证通过", async (t) => {
  const f = fixture(t, { verifyOnEdit: true });
  f.write("package.json", JSON.stringify({ devDependencies: { typescript: "5" } }));
  const result = await f.edit(f.write("a.ts"));
  assert.match(text(result), /verification skipped.*no tsconfig/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.status().details.stats.verifyPassed, 0);
  assert.match(f.status().content[0].text, /last verify:.*skipped/);
});

test("效率：验证前跳过源码读取，checker 完成后只读取一次最终状态", async (t) => {
  const f = fixture(t, { verifyOnEdit: true, verifyCommand: "checker" });
  const file = f.write("a.ts", "const a = 1;\n");
  await observeReads(t, async (_syncReads, asyncReads) => {
    await f.edit(file);
    assert.equal(asyncReads.filter((path) => path === file).length, 1);
  });
});

test("身份快照：checker 原地改写同尺寸文件后仍要求 Read", async (t) => {
  let file;
  const f = fixture(t, { verifyOnEdit: true, verifyCommand: "checker" }, () => {
    fs.writeFileSync(file, "const b = 1;\n");
    return { code: 0, killed: false, stdout: "", stderr: "" };
  });
  file = f.write("a.ts", "const a = 1;\n");
  const result = await f.edit(file);
  assert.match(text(result), /File content changed during verification/);
  assert.equal(f.status().details.stats.lastVerify.changed, true);
  assert.equal(fs.statSync(file).size, Buffer.byteLength("const a = 1;\n"));
});
