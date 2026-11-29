/**
 * format-on-edit v0.3.0 新增能力：编辑后验证结果回喂。
 *
 * 跑法：node --test tests/verify.test.mjs
 *
 * 核心断言来自 opencode fork 的 L26：**验证失败不能被静默丢掉**。
 * 因此这里每条用例都在问「模型能不能看见」。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import registerFormatOnEdit from "../extension/index.mjs";
import { fakeExecution } from "./fake-execution.mjs";
const formatOnEdit = (pi) => registerFormatOnEdit(pi, { execution: fakeExecution });
import { PLUGIN_ID } from "../extension/settings.mjs";
import { planVerify, verifyNotice } from "../extension/core.mjs";

/* ------------------------------------------------------------- 测试夹具 */

const PLUGIN_DATA_DIR = String(PLUGIN_ID).replace(/[^a-zA-Z0-9._-]/g, "_");

/** 在临时宿主目录里写一份插件设置，跑完自动还原。 */
async function withSettings(values, fn) {
  const dir = mkdtempSync(join(tmpdir(), "plg-verify-"));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = dir;
  if (values !== undefined) {
    const pluginDir = join(dir, "plugins", "data", PLUGIN_DATA_DIR);
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "settings.json"), JSON.stringify(values), "utf8");
  }
  try {
    return await fn(dir);
  } finally {
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
    else process.env.PI_DESKTOP_DATA_DIR = previous;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录删不掉不影响断言。
    }
  }
}

/** 假宿主：exec 行为由测试给定，其余形状与真实宿主一致。 */
function fakePi(execImpl) {
  const handlers = new Map();
  const tools = new Map();
  const logs = [];
  const execCalls = [];
  return {
    on(event, handler) {
      handlers.set(event, (handlers.get(event) ?? []).concat(handler));
    },
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    log(level, message, extra) {
      logs.push({ level, message, extra });
    },
    async exec(command, args, options) {
      execCalls.push({ command, args, options });
      if (typeof execImpl === "function") return await execImpl(command, args, options);
      return { stdout: "", stderr: "", code: 0, killed: false };
    },
    async emit(event, payload, ctx) {
      let acc;
      for (const handler of handlers.get(event) ?? []) {
        const next = await handler(payload, ctx);
        if (next !== undefined) acc = next;
      }
      return acc;
    },
    handlers,
    tools,
    logs,
    execCalls,
  };
}

function makeCtx({ cwd, sessionId = "s1" } = {}) {
  return { cwd, sessionManager: { getSessionId: () => sessionId } };
}

/**
 * 造一个真实存在的被编辑文件。
 *
 * `withPkg: true` 会写一个声明 prettier/typescript 的 package.json ——
 * 格式化与内置 checker 的依赖闸门靠它通过。
 *
 * `sessionId` 必须每个端到端用例独立：插件的统计是模块级 Map，
 * 复用同一个 id 会让断言读到上一个用例累积的数字。
 */
function fixture(content = "const a = 1\n", options = {}) {
  const { withPkg = false, sessionId = "s1", name = "a.ts" } = options;
  const dir = mkdtempSync(join(tmpdir(), "plg-edit-"));
  const file = join(dir, name);
  writeFileSync(file, content, "utf8");
  if (withPkg) {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "fixture", devDependencies: { prettier: "^3.0.0", typescript: "^5.0.0" } }),
      "utf8",
    );
    // 声明与安装分别建模；入口运行由假宿主接管。
    const prettierDir = join(dir, "node_modules", "prettier");
    mkdirSync(prettierDir, { recursive: true });
    writeFileSync(join(prettierDir, "package.json"), JSON.stringify({ bin: "cli.cjs" }));
    writeFileSync(join(prettierDir, "cli.cjs"), "");
  }
  return { dir, file, ctx: makeCtx({ cwd: dir, sessionId }) };
}

/** 一次成功的 Edit 工具结果。 */
function editResult(file, text = "[a.ts#A1B2] edited") {
  return {
    toolName: "Edit",
    input: { path: file },
    isError: false,
    content: [{ type: "text", text }],
  };
}

function textsOf(content) {
  return (Array.isArray(content) ? content : [])
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/** 真的把文件行尾空白与多重空行清掉（当 formatter 用）。 */
const FORMAT_SCRIPT =
  'const fs=require("node:fs");const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p,"utf8").replace(/[ \\t]+$/gm,"").replace(/\\n{3,}/g,"\\n"));';

/* ------------------------------------------------------- core：判定与文案 */

test("planVerify：非写文件工具不验证", () => {
  assert.equal(planVerify({ toolName: "Read", args: { path: "a.ts" } }).verify, false);
});

test("planVerify：失败的编辑不验证（可能只写了一半）", () => {
  assert.equal(planVerify({ toolName: "Edit", args: { path: "a.ts" }, isError: true }).verify, false);
});

test("planVerify：生成物目录不验证", () => {
  assert.equal(planVerify({ toolName: "Edit", args: { path: "node_modules/x/a.ts" } }).verify, false);
});

test("planVerify：自定义命令优先于内置表，且不要求扩展名匹配", () => {
  const plan = planVerify({ toolName: "Edit", args: { path: "notes.md" }, command: "npm run check" });
  assert.equal(plan.verify, true);
  assert.equal(plan.checker.id, "custom");
  assert.equal(plan.checker.fileScoped, false);
});

test("planVerify：自定义命令按空白拆成命令 + 参数（否则必然 ENOENT）", () => {
  const plan = planVerify({ toolName: "Edit", args: { path: "a.ts" }, command: "npm run check --strict" });
  assert.equal(plan.checker.command, "npm");
  assert.deepEqual(plan.checker.args, ["run", "check", "--strict"]);
});

test("planVerify：内置 tsc 需要项目声明 typescript", () => {
  const plan = planVerify({ toolName: "Edit", args: { path: "a.ts" }, exists: () => false });
  assert.equal(plan.verify, false);
  assert.ok(/does not declare typescript/.test(plan.reason));
});

test("verifyNotice：失败必须显眼（含 checker 名、退出码、诊断）", () => {
  const text = verifyNotice({
    filePath: "a.ts",
    checkerId: "tsc",
    ok: false,
    exitCode: 2,
    output: "a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
  });
  assert.ok(text.includes("FAILED"));
  assert.ok(text.includes("tsc"));
  assert.ok(text.includes("exit 2"));
  assert.ok(text.includes("TS2322"), "诊断原文必须进结果，否则模型看不见");
  assert.ok(/not complete until these are fixed/i.test(text));
});

test("verifyNotice：成功也给一行（模型要能区分「没验」和「验过」）", () => {
  const text = verifyNotice({ filePath: "a.ts", checkerId: "tsc", ok: true });
  assert.ok(text.includes("passed"));
});

test("verifyNotice：超长诊断被截断但保留头部", () => {
  const text = verifyNotice({ filePath: "a.ts", checkerId: "tsc", ok: false, exitCode: 1, output: "E".repeat(5000) });
  assert.ok(text.length < 2200);
  assert.ok(text.includes("output truncated"));
});

test("verifyNotice：超时用独立的说法，不谎报退出码", () => {
  const text = verifyNotice({ filePath: "a.ts", checkerId: "tsc", ok: false, timedOut: true });
  assert.ok(text.includes("timed out"));
});

/* --------------------------------------------------- 端到端：接线与可见性 */

test("开关关闭时完全不跑（连 exec 都不调用）", async () => {
  await withSettings({ verifyOnEdit: false, verifyCommand: "npm run check" }, async () => {
    const { file, ctx } = fixture(undefined, { sessionId: "off" });
    const pi = fakePi(async () => ({ stdout: "", stderr: "", code: 0, killed: false }));
    formatOnEdit(pi);
    const out = await pi.emit("tool_result", editResult(file), ctx);
    assert.equal(out, undefined);
    assert.equal(pi.execCalls.length, 0);
  });
});

test("验证失败：诊断被写进工具结果（L26 的核心断言）", async () => {
  await withSettings({ verifyOnEdit: true, verifyCommand: "npm run check" }, async () => {
    const { file, ctx } = fixture(undefined, { sessionId: "fail" });
    const pi = fakePi(async () => ({
      stdout: "a.ts(1,7): error TS2322: broken",
      stderr: "",
      code: 2,
      killed: false,
    }));
    formatOnEdit(pi);

    const out = await pi.emit("tool_result", editResult(file), ctx);
    assert.ok(out && Array.isArray(out.content), "验证结果必须返回新的 content");
    const text = textsOf(out.content);
    assert.ok(text.includes("FAILED"), "失败标记必须可见");
    assert.ok(text.includes("TS2322"), "诊断原文必须可见");
    assert.ok(text.includes("exit 2"), "退出码必须可见");
  });
});

test("验证通过：结果里有一行 passed", async () => {
  await withSettings({ verifyOnEdit: true, verifyCommand: "npm run check" }, async () => {
    const { file, ctx } = fixture(undefined, { sessionId: "pass" });
    const pi = fakePi(async () => ({ stdout: "", stderr: "", code: 0, killed: false }));
    formatOnEdit(pi);

    const out = await pi.emit("tool_result", editResult(file), ctx);
    assert.ok(textsOf(out.content).includes("passed"));
  });
});

test("checker 抛异常 → 也记成失败并写进结果，不静默吞掉", async () => {
  await withSettings({ verifyOnEdit: true, verifyCommand: "does-not-exist" }, async () => {
    const { file, ctx } = fixture(undefined, { sessionId: "throw" });
    const pi = fakePi(async () => {
      throw new Error("spawn does-not-exist ENOENT");
    });
    formatOnEdit(pi);

    const out = await pi.emit("tool_result", editResult(file), ctx);
    const text = textsOf(out.content);
    assert.ok(text.includes("FAILED"));
    assert.ok(text.includes("ENOENT"));
  });
});

test("超时（killed）→ 报 timed out 而不是通过", async () => {
  await withSettings({ verifyOnEdit: true, verifyCommand: "npm run check" }, async () => {
    const { file, ctx } = fixture(undefined, { sessionId: "timeout" });
    const pi = fakePi(async () => ({ stdout: "", stderr: "", code: 0, killed: true }));
    formatOnEdit(pi);

    const out = await pi.emit("tool_result", editResult(file), ctx);
    const text = textsOf(out.content);
    assert.ok(text.includes("FAILED"));
    assert.ok(text.includes("timed out"));
  });
});

test("非写文件工具：不跑验证也不改结果", async () => {
  await withSettings({ verifyOnEdit: true, verifyCommand: "npm run check" }, async () => {
    const { file, ctx } = fixture(undefined, { sessionId: "readonly" });
    const pi = fakePi(async () => ({ stdout: "", stderr: "", code: 0, killed: false }));
    formatOnEdit(pi);

    const out = await pi.emit(
      "tool_result",
      { toolName: "Read", input: { path: file }, isError: false, content: [{ type: "text", text: "x" }] },
      ctx,
    );
    assert.equal(out, undefined);
    assert.equal(pi.execCalls.length, 0);
  });
});

test("自定义项目级命令默认不追加文件路径", async () => {
  await withSettings({ verifyOnEdit: true, verifyCommand: "npm run check" }, async () => {
    const { file, ctx } = fixture(undefined, { sessionId: "argv" });
    const pi = fakePi(async () => ({ stdout: "", stderr: "", code: 0, killed: false }));
    formatOnEdit(pi);
    await pi.emit("tool_result", editResult(file), ctx);

    assert.equal(pi.execCalls.length, 1);
    assert.equal(pi.execCalls[0].command, "npm");
    assert.deepEqual(pi.execCalls[0].args.slice(0, 2), ["run", "check"]);
    assert.deepEqual(pi.execCalls[0].args, ["run", "check"]);
  });
});

test("自定义命令仅在显式 {file} 占位符处接收绝对路径", async () => {
  await withSettings({ verifyOnEdit: true, verifyCommand: "checker --file {file}" }, async () => {
    const { file, ctx } = fixture(undefined, { sessionId: "argv-placeholder" });
    const pi = fakePi(async () => ({ stdout: "", stderr: "", code: 0, killed: false }));
    formatOnEdit(pi);
    await pi.emit("tool_result", editResult(file), ctx);
    assert.deepEqual(pi.execCalls[0].args, ["--file", file]);
  });
});

test("验证与格式化都开：先格式化再验证，两次 exec 都发生", async () => {
  await withSettings({ formatOnEdit: true, verifyOnEdit: true, verifyCommand: "npm run check" }, async () => {
    const { file, ctx } = fixture("const a = 1   \n\n\n\nconst b = 2\n", { withPkg: true, sessionId: "both" });
    let call = 0;
    const pi = fakePi(async (command, args) => {
      call += 1;
      if (call === 1) {
        // 第一次是 formatter：真的改写文件。
        const { execFile } = await import("node:child_process");
        const target = args[args.length - 1];
        await new Promise((resolve, reject) => {
          execFile(process.execPath, ["-e", FORMAT_SCRIPT, "--", target], (error) =>
            error ? reject(error) : resolve(),
          );
        });
        return { stdout: "", stderr: "", code: 0, killed: false };
      }
      return { stdout: "deadbeef: error", stderr: "", code: 1, killed: false };
    });
    formatOnEdit(pi);

    const out = await pi.emit("tool_result", editResult(file), ctx);
    assert.equal(pi.execCalls.length, 2, "先格式化再验证，两次 exec");
    const text = textsOf(out.content);
    assert.ok(/reformatted|Current file tag/.test(text), "格式化说明应在");
    assert.ok(text.includes("FAILED"), "验证失败应在同一次结果里可见");
  });
});

test("只开验证、不开格式化：格式化不跑，验证照跑", async () => {
  await withSettings({ formatOnEdit: false, verifyOnEdit: true, verifyCommand: "npm run check" }, async () => {
    const { file, ctx } = fixture(undefined, { withPkg: true, sessionId: "verifyonly" });
    const pi = fakePi(async () => ({ stdout: "", stderr: "", code: 0, killed: false }));
    formatOnEdit(pi);

    const out = await pi.emit("tool_result", editResult(file), ctx);
    assert.equal(pi.execCalls.length, 1, "只有 checker 那一次");
    const text = textsOf(out.content);
    assert.ok(text.includes("passed"));
    assert.equal(text.includes("reformatted"), false, "不该出现格式化说明");
  });
});

test("状态工具把格式化与验证分开报告", async () => {
  await withSettings({ verifyOnEdit: true, verifyCommand: "npm run check" }, async () => {
    const { file, ctx } = fixture(undefined, { sessionId: "status" });
    const pi = fakePi(async () => ({ stdout: "err", stderr: "", code: 1, killed: false }));
    formatOnEdit(pi);
    await pi.emit("tool_result", editResult(file), ctx);

    const result = await pi.tools.get("format_on_edit_status").execute("c", {}, undefined, undefined, ctx);
    const text = result.content[0].text;
    assert.ok(text.includes("formatting: false"));
    assert.ok(text.includes("verification: true"));
    assert.ok(/verify: passed 0, failed 1/.test(text));
    assert.ok(/last verify:.*failed.*exit 1/.test(text));
  });
});
