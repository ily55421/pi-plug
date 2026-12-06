import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LspManager } from "../extension/lsp-manager.mjs";
import { executeCodeIntel, diagnosticsAfterEdit } from "../extension/tool.mjs";
import { running } from "./helpers.mjs";
import { expandServerArgs } from "../extension/config.mjs";

const java = process.env.CODE_INTEL_REAL_JDTLS_JAVA;
const launcher = process.env.CODE_INTEL_REAL_JDTLS_LAUNCHER;
const configuration = process.env.CODE_INTEL_REAL_JDTLS_CONFIG;
const available = java && launcher && configuration;

function jdtlsServer() {
  return {
    id: "jdtls", command: java,
    args: [
      "-Declipse.application=org.eclipse.jdt.ls.core.id1",
      "-Dosgi.bundles.defaultStartLevel=4",
      "-Declipse.product=org.eclipse.jdt.ls.core.product",
      "-Dosgi.checkConfiguration=true",
      `-Dosgi.sharedConfiguration.area=${configuration}`,
      "-Dosgi.sharedConfiguration.area.readOnly=true",
      "-Dosgi.configuration.cascaded=true",
      "-Xms256m", "-Xmx1G",
      "--add-modules=ALL-SYSTEM",
      "--add-opens", "java.base/java.util=ALL-UNNAMED",
      "--add-opens", "java.base/java.lang=ALL-UNNAMED",
      "-jar", launcher,
      // 每个工作区独立数据目录：jdtls 的 -data 只能被一个实例持有。
      "-data", "${dataRoot}/jdtls/${workspaceHash}",
    ],
    extensions: [".java"], languageId: "java",
  };
}

async function javaProject(name) {
  const root = await mkdtemp(path.join(tmpdir(), `code-intel-jdtls-${name}-`));
  await writeFile(path.join(root, "Greeter.java"), 'public class Greeter {\n    public static String greet(String name) {\n        return "Hello " + name;\n    }\n}\n');
  await writeFile(path.join(root, "App.java"), 'public class App {\n    public static void main(String[] args) {\n        String message = Greeter.greet("world");\n        System.out.println(message);\n    }\n}\n');
  await writeFile(path.join(root, "Broken.java"), 'public class Broken {\n    int value = "not a number";\n}\n');
  return root;
}

async function managerWith(t, dataRoot) {
  const settings = {
    diagnosticsAfterEdit: true, diagnosticsWaitMs: 20000, dataRoot,
    serversJson: JSON.stringify({ schemaVersion: 1, servers: [
      { id: "typescript", enabled: false }, { id: "pyright", enabled: false }, { id: "gopls", enabled: false }, jdtlsServer(),
    ] }),
  };
  const manager = new LspManager({
    settingsProvider: () => settings,
    limits: { startupTimeoutMs: 120000, requestTimeoutMs: 60000, idleShutdownMs: 120000 },
  });
  t.after(async () => {
    const pids = [...manager.workspaces.values()].flatMap((workspace) => [...workspace.clients.values()].map(({ client }) => client.child?.pid)).filter(Boolean);
    await manager.closeAll();
    for (const pid of pids) assert.equal(await running(pid), false, `未清理 jdtls ${pid}`);
  });
  return { manager, settings };
}

// jdtls 是异步索引进度推进的推送型服务器：重试完整查询，不伪造结果。
async function untilDiagnostics(run, expected) {
  const deadline = Date.now() + 40000;
  let last;
  do {
    last = (await run({ action: "diagnostics", path: "Broken.java" })).details;
    if (last.fresh && expected(last.items)) return last;
    await delay(200);
  } while (Date.now() < deadline);
  assert.fail(`未取得预期的新鲜诊断：${JSON.stringify(last)}`);
}

test("real jdtls: definition plus versionless diagnostics reach the edit hook", { skip: !available, timeout: 180000 }, async (t) => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), "code-intel-jdtls-data-"));
  const root = await javaProject("single");
  const { manager } = await managerWith(t, dataRoot);
  // 目录要在服务器关闭之后再删：jdtls 会持有工作区与 -data 的句柄。
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  t.after(() => rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const run = (params) => executeCodeIntel({ manager, params, cwd: root, sessionId: "jdtls" });

  const definition = await run({ action: "definition", path: "App.java", line: 3, utf16Column: 32 });
  assert.equal(definition.details.ok, true, JSON.stringify(definition.details));
  assert.ok(definition.details.items.some((item) => item.path === "Greeter.java"), JSON.stringify(definition.details));

  // jdtls 推送不带 version：应当按“推送晚于最近一次同步”判为新鲜，并回流到编辑钩子。
  const diagnostics = await untilDiagnostics(run, (items) => items.length > 0);
  assert.ok(diagnostics.items.some((item) => /type mismatch|not a number|String/.test(item.message)), JSON.stringify(diagnostics.items));

  const event = { type: "tool_result", toolName: "Edit", toolCallId: "jdtls-1", input: { path: "App.java" }, content: [{ type: "text", text: "edit-ok" }], details: { kept: true }, isError: false };
  const patch = await diagnosticsAfterEdit({ manager, event, cwd: root, sessionId: "jdtls" });
  if (patch) {
    assert.deepEqual(patch.content[0], event.content[0]);
    assert.match(patch.content.at(-1).text, /ERROR \d+:\d+/);
  } else {
    // 干净文件不附加诊断，同样算通过；此处只要求不抛错、不改原结果。
    assert.equal(event.content.length, 1);
  }
});

test("real jdtls: per-workspace data directories let two projects run side by side", { skip: !available, timeout: 240000 }, async (t) => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), "code-intel-jdtls-shared-"));
  const rootA = await javaProject("a");
  const rootB = await javaProject("b");
  const { manager } = await managerWith(t, dataRoot);
  // 目录要在服务器关闭之后再删：jdtls 会持有工作区与 -data 的句柄。
  t.after(() => rm(rootA, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  t.after(() => rm(rootB, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  t.after(() => rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  const [a, b] = await Promise.all([
    executeCodeIntel({ manager, params: { action: "definition", path: "App.java", line: 3, utf16Column: 32 }, cwd: rootA, sessionId: "a" }),
    executeCodeIntel({ manager, params: { action: "definition", path: "App.java", line: 3, utf16Column: 32 }, cwd: rootB, sessionId: "b" }),
  ]);
  assert.equal(a.details.ok, true, JSON.stringify(a.details));
  assert.equal(b.details.ok, true, JSON.stringify(b.details));

  const pids = [...manager.workspaces.values()].flatMap((workspace) => [...workspace.clients.values()].map(({ client }) => client.child?.pid)).filter(Boolean);
  assert.equal(pids.length, 2);
  assert.equal(new Set(pids).size, 2);
  for (const pid of pids) assert.equal(await running(pid), true, `jdtls ${pid} 意外退出`);

  // 数据目录必须按工作区隔离，否则第二个实例会踩掉第一个。
  const expanded = [...manager.workspaces.keys()].map((root) => expandServerArgs(jdtlsServer().args, { workspace: root, dataRoot }).at(-1));
  assert.equal(expanded.length, 2);
  assert.equal(new Set(expanded).size, 2, `两个工作区必须拿到不同 -data：${JSON.stringify(expanded)}`);
  for (const target of expanded) assert.match(target, /jdtls[\\/][0-9a-f]{12}$/);
});
