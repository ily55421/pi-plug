import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LspManager } from "../extension/lsp-manager.mjs";
import { executeCodeIntel } from "../extension/tool.mjs";
import { running } from "./helpers.mjs";

const pyrightEntry = process.env.CODE_INTEL_REAL_PYRIGHT_ENTRY;
const goplsCommand = process.env.CODE_INTEL_REAL_GOPLS;

async function toolchainFixture(t, server, files) {
  const root = await mkdtemp(path.join(tmpdir(), "code-intel-toolchain-"));
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
  const settings = {
    diagnosticsAfterEdit: true, diagnosticsWaitMs: 5000,
    serversJson: JSON.stringify({ servers: [
      ...["typescript", "pyright", "gopls"].filter((id) => id !== server.id).map((id) => ({ id, enabled: false })),
      server,
    ] }),
  };
  const manager = new LspManager({ settingsProvider: () => settings });
  t.after(async () => {
    const children = [...manager.workspaces.values()].flatMap((workspace) => [...workspace.clients.values()].map(({ client }) => client.child?.pid)).filter(Boolean);
    await manager.closeAll();
    await rm(root, { recursive: true, force: true });
    for (const pid of children) assert.equal(await running(pid), false, `未清理服务器 ${pid}`);
  });
  return {
    root,
    write: (name, text) => writeFile(path.join(root, name), text),
    run: async (params) => {
      const result = await executeCodeIntel({ manager, params, cwd: root, sessionId: "toolchain" });
      assert.equal(result.details.ok, true, JSON.stringify(result.details));
      return result.details;
    },
  };
}

// 推送型服务器可能需要索引时间；重试的是完整工具查询，不伪造诊断版本。
async function diagnosticsUntil(f, name, predicate) {
  const deadline = Date.now() + 15000;
  let last;
  do {
    last = await f.run({ action: "diagnostics", path: name });
    if (last.fresh && predicate(last.items)) return last;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(`未取得预期的新鲜诊断：${JSON.stringify(last)}`);
}

test("real Pyright: cross-file definition and error/fix diagnostics", { skip: !pyrightEntry, timeout: 60000 }, async (t) => {
  const main = 'from lib import add\nresult: int = add(1, 2)\nbroken: str = result\n';
  const f = await toolchainFixture(t, {
    id: "pyright", command: process.execPath, args: [pyrightEntry, "--stdio"], extensions: [".py", ".pyi"], languageId: "python",
  }, {
    "pyrightconfig.json": JSON.stringify({ typeCheckingMode: "strict", include: ["*.py"] }),
    "lib.py": "def add(a: int, b: int) -> int:\n    return a + b\n",
    "main.py": main,
  });
  const position = { path: "main.py", line: 2, utf16Column: 15 };
  assert.match((await f.run({ ...position, action: "hover" })).text, /add/);
  const definition = await f.run({ ...position, action: "definition" });
  assert.ok(definition.items.some((item) => item.path === "lib.py"), JSON.stringify(definition));
  await diagnosticsUntil(f, "main.py", (items) => items.some((item) => item.code === "reportAssignmentType"));
  await f.write("main.py", main.replace("broken: str", "broken: int"));
  await diagnosticsUntil(f, "main.py", (items) => items.length === 0);
});

test("real gopls: cross-file definition and error/fix diagnostics", { skip: !goplsCommand, timeout: 60000 }, async (t) => {
  const main = 'package sample\n\nvar result int = Add(1, 2)\nvar broken string = result\n';
  const f = await toolchainFixture(t, {
    id: "gopls", command: goplsCommand, args: [], extensions: [".go"], languageId: "go",
  }, {
    "go.mod": "module example.com/codeintel\n\ngo 1.23\n",
    "lib.go": "package sample\n\nfunc Add(a, b int) int { return a + b }\n",
    "main.go": main,
  });
  const position = { path: "main.go", line: 3, utf16Column: 18 };
  assert.match((await f.run({ ...position, action: "hover" })).text, /Add/);
  const definition = await f.run({ ...position, action: "definition" });
  assert.ok(definition.items.some((item) => item.path === "lib.go"), JSON.stringify(definition));
  await diagnosticsUntil(f, "main.go", (items) => items.some((item) => item.severity === "error" && /string/.test(item.message)));
  await f.write("main.go", main.replace("broken string", "broken int"));
  await diagnosticsUntil(f, "main.go", (items) => items.length === 0);
});
