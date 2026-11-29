import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { commitFormatted, renderFormat, runCommand } from "../extension/execution.mjs";

const windows = process.platform === "win32";
const executionURL = pathToFileURL(fileURLToPath(new URL("../extension/execution.mjs", import.meta.url))).href;
const originalScratch = process.env.PI_SCRATCH_DIR;
const scratch = originalScratch || await mkdtemp(join(tmpdir(), "foe-tests-"));
await mkdir(scratch, { recursive: true });
process.env.PI_SCRATCH_DIR = scratch;
const originalTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
process.env.TEMP = scratch;
process.env.TMP = scratch;
test.after(async () => {
  for (const [key, value] of Object.entries(originalTemp)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!originalScratch) {
    delete process.env.PI_SCRATCH_DIR;
    await rm(scratch, { recursive: true, force: true });
  }
});

function hostExec(command, args, options) {
  return new Promise((done) => {
    execFile(command, args, { ...options, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => done({
      code: error ? (typeof error.code === "number" ? error.code : undefined) : 0,
      stdout: String(stdout || ""), stderr: String(stderr || ""), killed: Boolean(error?.killed || error?.name === "AbortError"),
    }));
  });
}

async function fixture(t) {
  const dir = await mkdtemp(join(scratch, "foe-test-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }));
  const calls = [];
  return {
    dir, ctx: { cwd: dir }, calls,
    pi: { exec(command, args, options) { calls.push({ command, args, options }); return hostExec(command, args, options); } },
    async write(name, content = "") {
      const path = join(dir, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
      return path;
    },
  };
}

async function until(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail("等待测试子进程就绪超时");
}

async function installPrettier(f, source) {
  await f.write("node_modules/prettier/package.json", JSON.stringify({ bin: { prettier: "cli.cjs" } }));
  return f.write("node_modules/prettier/cli.cjs", source);
}

const lateWriter = `const fs=require('node:fs');fs.writeFileSync(process.argv[2],'ready');const write=()=>setTimeout(()=>fs.writeFileSync(process.argv[3],'escaped'),1200);if(process.argv[4]){const poll=setInterval(()=>{if(fs.existsSync(process.argv[4])){clearInterval(poll);write();}},5);}else write();`;
async function spawnFixture(f, keepAlive, waitForArm = false) {
  const ready = join(f.dir, "ready");
  const late = join(f.dir, "late");
  const arm = join(f.dir, "arm");
  const writer = await f.write("孙进程 writer.cjs", lateWriter);
  const writerArgs = [writer, ready, late, ...(waitForArm ? [arm] : [])];
  const root = await f.write("父进程 root.cjs", `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,${JSON.stringify(writerArgs)},{stdio:'ignore',detached:${windows}});child.unref();const poll=setInterval(()=>{if(fs.existsSync(${JSON.stringify(ready)})){clearInterval(poll);${keepAlive ? "setInterval(()=>{},1000);" : "process.exit(0);"}}},5);`);
  return { ready, late, arm, root };
}

// 真实工具必须经 stdin/stdout，源文件在渲染结束后保持逐字节一致。
test("renderFormat: 真实 gofmt stdin，保留 BOM/CRLF 且不写源码", async (t) => {
  const f = await fixture(t);
  const before = Buffer.from("\uFEFFpackage main\r\nfunc main(){println(\"中文\")}\r\n");
  const path = await f.write("空 格/源码.go", before);
  const result = await renderFormat(f.pi, { id: "gofmt" }, path, before, f.ctx);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.output.toString(), "\uFEFFpackage main\r\n\r\nfunc main() { println(\"中文\") }\r\n");
  assert.deepEqual(await readFile(path), before);
  if (windows) {
    assert.match(f.calls[0].command, /powershell\.exe$/i);
    assert.equal(f.calls[0].options.env.TEMP, f.calls[0].options.env.TMP);
    assert.ok(f.calls[0].options.env.TEMP.startsWith(scratch));
    assert.equal(existsSync(f.calls[0].options.env.TEMP), false, "完成后清理临时目录");
  }
});

test("renderFormat: 项目本地 prettier 只收到 stdin 参数和完整输入", async (t) => {
  const f = await fixture(t);
  const path = await f.write("含 空格.ts", "const a=1\n");
  const argsPath = join(f.dir, "args.json");
  await installPrettier(f, `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(argsPath)},JSON.stringify(process.argv.slice(2)));const input=fs.readFileSync(0,'utf8');process.stdout.write(input.replace('a=1','a = 1;'));`);
  const before = await readFile(path);
  const result = await renderFormat(f.pi, { id: "prettier", args: ["--write"] }, path, before, f.ctx);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.output.toString(), "const a = 1;\n");
  assert.deepEqual(JSON.parse(await readFile(argsPath, "utf8")), ["--stdin-filepath", path]);
  assert.deepEqual(await readFile(path), before);
});

test("renderFormat: 非零退出和输出超限丢弃所有渲染结果", async (t) => {
  const f = await fixture(t);
  const path = await f.write("a.ts", "const a=1\n");
  const before = await readFile(path);
  await installPrettier(f, "process.stdout.write('partial');process.stderr.write('broken');process.exitCode=2;");
  const failed = await renderFormat(f.pi, { id: "prettier" }, path, before, f.ctx);
  assert.equal(failed.ok, false);
  assert.equal(failed.output, undefined);
  assert.match(failed.reason, /broken/);
  await installPrettier(f, "require('node:fs').writeSync(1,Buffer.alloc(2*1024*1024+1,120));");
  const overflow = await renderFormat(f.pi, { id: "prettier" }, path, before, f.ctx);
  assert.equal(overflow.ok, false);
  assert.equal(overflow.output, undefined);
  assert.match(overflow.reason, /Output limit/);
  assert.deepEqual(await readFile(path), before);
});

test("runCommand: 引号、空参数、尾反斜杠及 Unicode 路径往返", async (t) => {
  const f = await fixture(t);
  const script = await f.write("目录 有空格/参数 中文.cjs", "process.stdout.write(JSON.stringify({args:process.argv.slice(2),input:require('node:fs').readFileSync(0,'utf8')}));");
  const args = ["", "a b", 'a"b', 'a\\\\"b', "尾部\\", "two words\\", "中文🙂", "& | > $(`never`)\nnext"];
  const result = await runCommand(f.pi, process.execPath, [script, ...args], f.ctx, { input: Buffer.from("输入🙂\n") });
  assert.equal(result.code, 0, result.reason || result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { args, input: "输入🙂\n" });
});

test("runCommand: stdout/stderr 合计超限终止并丢弃输出", async (t) => {
  const f = await fixture(t);
  const script = await f.write("output.cjs", "const fs=require('node:fs');for(;;){fs.writeSync(1,Buffer.alloc(4096,97));fs.writeSync(2,Buffer.alloc(4096,98));}");
  const result = await runCommand(f.pi, process.execPath, [script], f.ctx, { maxOutputBytes: 16384 });
  assert.equal(result.killed, true);
  assert.match(result.reason, /Output limit/);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("runCommand: 根进程成功退出时也清除已生成的孙进程", async (t) => {
  const f = await fixture(t);
  const child = await spawnFixture(f, false);
  const result = await runCommand(f.pi, process.execPath, [child.root], f.ctx);
  assert.equal(result.code, 0, result.reason || result.stderr);
  assert.equal(existsSync(child.ready), true, "孙进程必须确实启动过");
  await new Promise((done) => setTimeout(done, 1400));
  assert.equal(existsSync(child.late), false, "孙进程不得在根进程退出后继续写盘");
});

test("runCommand: 超时清除根进程及其孙进程", async (t) => {
  const f = await fixture(t);
  const child = await spawnFixture(f, true, true);
  const start = Date.now();
  const pending = runCommand(f.pi, process.execPath, [child.root], f.ctx, { timeout: 7000 });
  await until(() => existsSync(child.ready), 6500);
  await new Promise((done) => setTimeout(done, Math.max(0, start + 6500 - Date.now())));
  await writeFile(child.arm, "armed");
  const result = await pending;
  assert.equal(result.killed, true);
  assert.equal(result.timedOut, true);
  await new Promise((done) => setTimeout(done, 1400));
  assert.equal(existsSync(child.late), false);
});

test("runCommand: 外部取消清除实际运行的孙进程", async (t) => {
  const f = await fixture(t);
  const child = await spawnFixture(f, true);
  const controller = new AbortController();
  const pending = runCommand(f.pi, process.execPath, [child.root], f.ctx, { signal: controller.signal });
  await until(() => existsSync(child.ready));
  controller.abort();
  const result = await pending;
  assert.equal(result.killed, true);
  assert.match(result.reason, /abort/i);
  await new Promise((done) => setTimeout(done, 1400));
  assert.equal(existsSync(child.late), false);
});

test("runCommand: worker 被宿主强制杀掉也关闭 JobObject", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const child = await spawnFixture(f, true);
  let worker;
  const pi = { exec(command, args, options) {
    return new Promise((done) => {
      worker = execFile(command, args, { ...options, windowsHide: true }, (error, stdout, stderr) => done({ code: error ? 1 : 0, stdout, stderr, killed: Boolean(error?.killed) }));
    });
  } };
  const pending = runCommand(pi, process.execPath, [child.root], f.ctx);
  await until(() => existsSync(child.ready));
  worker.kill();
  const result = await pending;
  assert.equal(result.killed, true);
  await new Promise((done) => setTimeout(done, 1400));
  assert.equal(existsSync(child.late), false);
});

test("runCommand: API 父进程退出时 worker 主动清除 JobObject", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const child = await spawnFixture(f, true);
  const parent = await f.write("api-parent.mjs", `import {execFile} from 'node:child_process';import fs from 'node:fs';import {runCommand} from ${JSON.stringify(executionURL)};const pi={exec(command,args,options){return new Promise(done=>{const worker=execFile(command,args,options,(error,stdout,stderr)=>done({code:error?1:0,stdout,stderr,killed:!!error?.killed}));worker.unref();});}};runCommand(pi,process.execPath,${JSON.stringify([child.root])},{cwd:${JSON.stringify(f.dir)}});setInterval(()=>{if(fs.existsSync(${JSON.stringify(child.ready)}))process.exit(0);},10);`);
  await new Promise((done, fail) => {
    const proc = spawn(process.execPath, [parent], { env: { ...process.env, TEMP: f.dir, TMP: f.dir }, stdio: "ignore" });
    const timer = setTimeout(() => { proc.kill(); fail(new Error("API parent did not become ready")); }, 10000);
    proc.on("error", (error) => { clearTimeout(timer); fail(error); });
    proc.on("exit", (code) => { clearTimeout(timer); try { assert.equal(code, 0); done(); } catch (error) { fail(error); } });
  });
  assert.equal(existsSync(child.ready), true);
  await new Promise((done) => setTimeout(done, 1400));
  assert.equal(existsSync(child.late), false);
});

test("runCommand: pi.exec 永不 settle 时独立 deadline 仍返回", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  let invoked = false;
  const start = Date.now();
  const result = await runCommand({ exec() { invoked = true; return new Promise(() => {}); } }, process.execPath, ["-e", "0"], f.ctx, { deadline: start + 150 });
  assert.equal(invoked, true);
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - start < 1500);
});

test("renderFormat: 过期或取消后不返回可提交输出", async (t) => {
  const f = await fixture(t);
  const path = await f.write("a.ts", "original\n");
  await installPrettier(f, "setTimeout(()=>process.stdout.write('late\\n'),1500);");
  const before = await readFile(path);
  const result = await renderFormat(f.pi, { id: "prettier" }, path, before, f.ctx, new Map(), { deadline: Date.now() + 100 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.output, undefined);
  assert.deepEqual(await readFile(path), before);
});

test("commitFormatted: 原地 CAS 成功并保留文件身份", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const before = Buffer.from("old\r\n");
  const after = Buffer.from("longer formatted\r\n");
  const path = await f.write("提交 中文.txt", before);
  const initial = await stat(path, { bigint: true });
  const result = await commitFormatted(f.pi, path, before, after, f.ctx);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.changed, true);
  assert.deepEqual(await readFile(path), after);
  const latest = await stat(path, { bigint: true });
  assert.equal(latest.ino, initial.ino);
  assert.equal(latest.dev, initial.dev);
});

test("commitFormatted: 比较在持锁之后，并行编辑内容拒绝覆盖", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const path = await f.write("source.txt", "old");
  const pi = { async exec(command, args, options) {
    await writeFile(path, "new");
    return hostExec(command, args, options);
  } };
  const result = await commitFormatted(pi, path, Buffer.from("old"), Buffer.from("formatted"), f.ctx);
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true, result.reason);
  assert.equal(await readFile(path, "utf8"), "new");
});

test("commitFormatted: 两个并发 CAS 仅一个成功", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const path = await f.write("source.txt", "old");
  const results = await Promise.all(["one", "two"].map((text) => commitFormatted(f.pi, path, Buffer.from("old"), Buffer.from(text), f.ctx)));
  assert.equal(results.filter((result) => result.ok).length, 1, JSON.stringify(results));
  assert.ok(["one", "two"].includes(await readFile(path, "utf8")));
});

test("commitFormatted: 检查后删除源文件不得重建", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const path = await f.write("source.txt", "old");
  const pi = { async exec(command, args, options) { await unlink(path); return hostExec(command, args, options); } };
  const result = await commitFormatted(pi, path, Buffer.from("old"), Buffer.from("formatted"), f.ctx);
  assert.equal(result.ok, false);
  assert.equal(existsSync(path), false);
});

test("commitFormatted: stat 之后用相同字节替换文件也拒绝", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const path = await f.write("source.txt", "old");
  const replacement = await f.write("replacement.txt", "old");
  const pi = { async exec(command, args, options) {
    const { rename } = await import("node:fs/promises");
    await unlink(path); await rename(replacement, path);
    return hostExec(command, args, options);
  } };
  const result = await commitFormatted(pi, path, Buffer.from("old"), Buffer.from("formatted"), f.ctx);
  assert.equal(result.ok, false);
  assert.match(result.reason, /identity/);
  assert.equal(await readFile(path, "utf8"), "old");
});

test("commitFormatted: junction 祖先保守拒绝", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const path = await f.write("actual/source.txt", "old");
  await symlink(dirname(path), join(f.dir, "alias"), "junction");
  const result = await commitFormatted(f.pi, join(f.dir, "alias", "source.txt"), Buffer.from("old"), Buffer.from("formatted"), f.ctx);
  assert.equal(result.ok, false);
  assert.match(result.reason, /symlink|reparse/);
  assert.equal(f.calls.length, 0);
  assert.equal(await readFile(path, "utf8"), "old");
});

test("commitFormatted: 延迟宿主跨过 deadline 不允许后台提交", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const path = await f.write("source.txt", "old");
  let started;
  const background = new Promise((done) => { started = done; });
  const pi = { exec(command, args, options) {
    setTimeout(async () => { try { await hostExec(command, args, { ...options, signal: undefined, timeout: 5000 }); } finally { started(); } }, 250);
    return new Promise(() => {});
  } };
  const result = await commitFormatted(pi, path, Buffer.from("old"), Buffer.from("formatted"), f.ctx, { deadline: Date.now() + 100 });
  assert.equal(result.ok, false);
  await background;
  assert.equal(await readFile(path, "utf8"), "old");
});

test("commitFormatted: 相同字节不启动 worker；过期和预先取消直接拒绝", async (t) => {
  const f = await fixture(t);
  const path = join(f.dir, "missing");
  assert.deepEqual(await commitFormatted(f.pi, path, Buffer.from("same"), Buffer.from("same"), f.ctx), { ok: true, changed: false });
  const controller = new AbortController(); controller.abort();
  assert.equal((await commitFormatted(f.pi, path, Buffer.from("a"), Buffer.from("b"), f.ctx, { signal: controller.signal })).ok, false);
  assert.equal((await commitFormatted(f.pi, path, Buffer.from("a"), Buffer.from("b"), f.ctx, { deadline: Date.now() - 1 })).ok, false);
  assert.equal(f.calls.length, 0);
  assert.equal(existsSync(path), false);
});

test("commitFormatted: 非 Windows 明确拒绝缺少写排他的平台", { skip: windows }, async (t) => {
  const f = await fixture(t);
  const path = await f.write("source.txt", "old");
  const result = await commitFormatted(f.pi, path, Buffer.from("old"), Buffer.from("new"), f.ctx);
  assert.equal(result.ok, false);
  assert.match(result.reason, /only supported on Windows/);
  assert.equal(await readFile(path, "utf8"), "old");
});

test("runCommand: Windows .cmd 不交给 shell", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const path = await f.write("unsafe.cmd", "@echo unsafe");
  const result = await runCommand(f.pi, path, [], f.ctx);
  assert.equal(result.code, undefined);
  assert.match(result.reason, /\.cmd/);
  assert.equal(f.calls.length, 0);
});

test("runCommand: 宿主忽略 signal 且永不 settle，worker 仍因 lease 撤销清理孙进程", { skip: !windows }, async (t) => {
  const f = await fixture(t);
  const child = await spawnFixture(f, true);
  const controller = new AbortController();
  let workerDone;
  const pi = { exec(command, args, options) {
    workerDone = hostExec(command, args, { ...options, signal: undefined, timeout: 10000 });
    return new Promise(() => {});
  } };
  const pending = runCommand(pi, process.execPath, [child.root], f.ctx, { signal: controller.signal });
  await until(() => existsSync(child.ready));
  controller.abort();
  const result = await pending;
  assert.equal(result.killed, true);
  assert.match(result.reason, /abort/i);
  await workerDone;
  await new Promise((done) => setTimeout(done, 1400));
  assert.equal(existsSync(child.late), false);
});
