import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expandServerArgs, findServer, minimalServerEnvironment, parseServersJson, serverRegistry, workspaceDataKey } from "../extension/config.mjs";
import { LspFrameDecoder, frameMessage } from "../extension/jsonrpc.mjs";
import { decodeDocument } from "../extension/lsp-client.mjs";
import { formatFreshDiagnostics, normalizeDiagnostics, normalizeSymbols, boundedResult } from "../extension/diagnostics.mjs";
import { canonicalRoot, outputLocation, rootUri, toPosition, workspaceFile } from "../extension/workspace.mjs";
import { LspManager } from "../extension/lsp-manager.mjs";
import { executeCodeIntel } from "../extension/tool.mjs";

/** 只在 PATH 里找 go；缺失时跳过真实构建用例。 */
const goExecutable = (() => {
  const probe = spawnSync("go", ["version"], { encoding: "utf8", shell: false });
  return probe.status === 0 ? "go" : null;
})();

const temporaryRoots = new Set();
async function fixture(prefix = "code-intel-unit-") {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  temporaryRoots.add(root);
  return root;
}
test.after(async () => {
  for (const root of temporaryRoots) await rm(root, { recursive: true, force: true });
});

function settings(serversJson = "{}", diagnosticsAfterEdit = true) {
  return { serversJson, diagnosticsAfterEdit, diagnosticsWaitMs: 1500 };
}

test("framing handles split/multiple messages and UTF-8", () => {
  const decoder = new LspFrameDecoder();
  const first = frameMessage({ jsonrpc: "2.0", method: "x", params: { text: "你好😀" } });
  const second = frameMessage({ jsonrpc: "2.0", id: 2, result: null });
  const joined = Buffer.concat([first, second]);
  const output = [];
  for (const chunk of [joined.subarray(0, 3), joined.subarray(3, 27), joined.subarray(27, 48), joined.subarray(48)]) {
    output.push(...decoder.push(chunk));
  }
  assert.equal(output.length, 2);
  assert.equal(output[0].params.text, "你好😀");
  assert.equal(output[1].id, 2);
});

test("framing rejects duplicate/missing/oversized Content-Length", () => {
  for (const input of [
    "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
    "Content-Length: 0\r\n\r\n",
    "Content-Length: 999\r\n\r\n{}",
    "Content-Length: 2\r\n\r\nnot-json",
  ]) {
    const decoder = new LspFrameDecoder({ maxFrameBytes: 16 });
    assert.throws(() => decoder.push(Buffer.from(input)));
    assert.throws(() => decoder.push(Buffer.from("Content-Length: 2\r\n\r\n{}")));
  }
});

test("server registry defaults, overrides, and extension conflicts", () => {
  const config = serverRegistry("{}");
  assert.equal(config.servers.length, 4);
  // jdtls 默认停用：没装 jdtls 的机器上 .java 不该变成硬失败。
  assert.equal(config.servers.find((server) => server.id === "jdtls").enabled, false);
  assert.equal(findServer(config, "x.java"), null);
  assert.equal(findServer(config, "x.ts").id, "typescript");
  assert.equal(findServer(config, "x.go").id, "gopls");
  assert.equal(findServer(config, "x.unknown"), null);
  const disabled = serverRegistry(JSON.stringify({ servers: [{ id: "typescript", enabled: false }] }));
  assert.equal(findServer(disabled, "x.ts"), null);
  const custom = serverRegistry(JSON.stringify({ servers: [{
    id: "custom", command: "/trusted/lsp", args: ["--stdio"], extensions: [".abc"], languageId: "abc",
  }] }));
  assert.equal(findServer(custom, "x.abc").id, "custom");
  assert.throws(() => parseServersJson("not-json"), /serversJson is not valid JSON/);
  assert.throws(() => parseServersJson(JSON.stringify({ servers: [{ id: "bad!", command: "x", extensions: [".x"] }] })), /Server id/);
  assert.throws(() => serverRegistry(JSON.stringify({ servers: [{ id: "typescript", command: "x", extensions: [".ts"] }, { id: "other", command: "x", extensions: [".ts"] }] })), /Multiple enabled servers/);
});

test("server command arguments remain configuration-only and environment is filtered", () => {
  const custom = parseServersJson(JSON.stringify({ servers: [{
    id: "safe", command: "trusted-server", args: ["--stdio", "literal;not-a-shell"], extensions: [".abc"],
  }] }));
  assert.deepEqual(custom[0].args, ["--stdio", "literal;not-a-shell"]);
  const env = minimalServerEnvironment({}, { PATH: "/bin", OPENAI_API_KEY: "do-not-copy", NODE_OPTIONS: "do-not-copy" });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.throws(() => parseServersJson(JSON.stringify({ servers: [{
    id: "safe", command: "x", extensions: [".x"], environment: { NODE_OPTIONS: "bad" },
  }] })), /forbidden/);
});

test("workspace resolves relative files and rejects escapes and remote roots", async () => {
  const fixtureRoot = await fixture();
  await writeFile(path.join(fixtureRoot, "a.ts"), "const value = 1;\n");
  const root = await canonicalRoot(fixtureRoot);
  assert.equal(await workspaceFile(root, "a.ts"), path.join(fixtureRoot, "a.ts"));
  await assert.rejects(workspaceFile(root, "../outside.ts"), /outside/);
  await assert.rejects(workspaceFile(root, "/definitely/outside.ts"), /outside/);
  await assert.rejects(canonicalRoot("\\\\wsl$\\Ubuntu\\work"), /UNC/);
  await assert.rejects(canonicalRoot("relative-project"), /absolute/);
  assert.match(rootUri(root), /^file:/);
  assert.equal(toPosition("😀x", 1, 3).character, 2);
  assert.throws(() => toPosition("😀x", 1, 5), /beyond/);
});

test("symlink escape is rejected when the platform allows symlink creation", async (t) => {
  const root = await fixture();
  const outside = await fixture("code-intel-outside-");
  await writeFile(path.join(outside, "secret.ts"), "x");
  try { await symlink(path.join(outside, "secret.ts"), path.join(root, "link.ts")); }
  catch { t.skip("Symlink creation requires privilege on this Windows host"); return; }
  await assert.rejects(workspaceFile(await canonicalRoot(root), "link.ts"), /outside/);
});

test("locations stay relative inside the workspace and external paths are opaque", () => {
  const root = process.cwd();
  const file = path.join(root, "a.ts");
  const location = { uri: pathToFileURL(file).href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };
  assert.deepEqual(outputLocation(root, location), {
    path: "a.ts",
    range: { start: { line: 1, utf16Column: 1 }, end: { line: 1, utf16Column: 2 } },
  });
  assert.deepEqual(outputLocation(root, { uri: "untitled:outside" }), { external: true, uriScheme: "untitled" });
  assert.deepEqual(outputLocation(root, { uri: pathToFileURL(path.resolve(root, "../outside.ts")).href }), { external: true, uriScheme: "file" });
});

test("hook diagnostics are bounded and workspace symbols retain locations", () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    severity: 1, code: `E${index}`, message: "x".repeat(500),
    range: { start: { line: index, character: 0 }, end: { line: index, character: 1 } },
  }));
  const formatted = formatFreshDiagnostics(normalizeDiagnostics(items));
  assert.ok(formatted.length < 4096);
  assert.match(formatted, /untrusted/);
  assert.ok((formatted.match(/ERROR/g) ?? []).length <= 8);
  const root = process.cwd();
  const symbols = normalizeSymbols([{ name: "x", kind: 12, location: { uri: pathToFileURL(path.join(root, "x.ts")).href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } } }], { root });
  assert.equal(symbols[0].location.path, "x.ts");
  assert.equal(symbols[0].location.uri, undefined);
  assert.match(formatted, /ERROR 1:1/);
  const warning = formatFreshDiagnostics(normalizeDiagnostics([{ severity: 2, message: "警告", range: { start: { line: 3, character: 4 }, end: { line: 3, character: 5 } } }]));
  assert.match(warning, /WARNING 4:5/);
  const bounded = boundedResult({ ok: true, items: Array.from({ length: 100 }, () => ({ message: "x".repeat(2000) })) });
  assert.ok(JSON.stringify(bounded).length <= 12000);
  assert.equal(bounded.truncated, true);
});

test("tool status and invalid paths return structured errors", async () => {
  const root = await fixture();
  await writeFile(path.join(root, "a.txt"), "plain");
  const manager = new LspManager({ settingsProvider: () => settings() });
  try {
    const status = await executeCodeIntel({ manager, params: { action: "status" }, cwd: root, sessionId: "s" });
    assert.equal(status.details.ok, true);
    assert.equal(status.details.servers.length, 4);
    assert.equal(status.details.servers.find((server) => server.id === "jdtls").state, "disabled");
    const invalid = await executeCodeIntel({ manager, params: { action: "hover", path: "../x.ts", line: 1, utf16Column: 1 }, cwd: root, sessionId: "s" });
    assert.equal(invalid.details.ok, false);
    assert.equal(invalid.details.code, "WORKSPACE_PATH_DENIED");
  } finally { await manager.closeAll(); }
});

test("session retain/release is root-scoped and idempotent", async () => {
  const first = await fixture();
  const second = await fixture();
  const manager = new LspManager({ settingsProvider: () => settings(), limits: { idleShutdownMs: 20 } });
  const context = (cwd, id) => ({ cwd, sessionManager: { getSessionId: () => id } });
  await manager.retainSession(context(first, "a"));
  await manager.retainSession(context(first, "b"));
  await manager.retainSession(context(second, "c"));
  assert.equal(manager.retainedRoots.size, 2);
  await manager.releaseSession(context(first, "a"));
  assert.equal(manager.retainedRoots.size, 2);
  await manager.releaseSession(context(first, "b"));
  await manager.releaseSession(context(second, "c"));
  assert.equal(manager.retainedRoots.size, 0);
  assert.equal(manager.idleTimers.size, 0);
  await manager.closeAll();
});

test("Windows npm recipes resolve installed scripts without a shell", async () => {
  const { serverLaunch } = await import("../extension/server-command.mjs");
  const root = await fixture();
  const installed = path.join(root, "node_modules", "typescript-language-server", "lib");
  await mkdir(installed, { recursive: true });
  await writeFile(path.join(installed, "cli.mjs"), "// 测试入口\n");
  const server = { id: "typescript", command: "typescript-language-server", args: ["--stdio"] };
  const launch = await serverLaunch(server, { platform: "win32", environment: { PATH: root } });
  assert.equal(launch.command, "node.exe");
  assert.deepEqual(launch.args, [path.join(installed, "cli.mjs"), "--stdio"]);
  await assert.rejects(serverLaunch({ ...server, command: "server.cmd" }, { platform: "win32" }), /batch entry points/);
  await assert.rejects(serverLaunch(server, { platform: "win32", environment: { PATH: "" } }), (error) => error.code === "SERVER_NOT_FOUND");
});

test("workspace root URI has no artificial trailing separator", async () => {
  const root = await canonicalRoot(await fixture());
  assert.equal(rootUri(root), pathToFileURL(root).href);
});

test("Windows teardown destroys owned pipes even after the parent has exited", async () => {
  const { terminateChildTree } = await import("../extension/process-tree.mjs");
  let destroyed = 0;
  const child = { exitCode: 7, signalCode: null, pid: 123, stdin: { destroy: () => destroyed++ }, stdout: { destroy: () => destroyed++ }, stderr: { destroy: () => destroyed++ } };
  assert.equal(await terminateChildTree(child, { platform: "win32", spawnImpl: () => { throw new Error("already exited"); } }), true);
  assert.equal(destroyed, 3);
});

test("inherited environment keeps the Windows toolchain cache roots exactly once", () => {
  const source = {
    Path: "C:\\Windows\\system32", PATH: "C:\\Windows\\system32",
    LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", APPDATA: "C:\\Users\\u\\AppData\\Roaming",
    ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)",
    USERNAME: "u", SystemDrive: "C:", GOCACHE: "C:\\cache",
    OPENAI_API_KEY: "do-not-copy", AWS_SECRET_ACCESS_KEY: "do-not-copy",
  };
  const env = minimalServerEnvironment({}, source);
  // Go 的构建缓存从 %LocalAppData% 派生；丢掉它会让 go build 直接失败。
  assert.equal(env.LOCALAPPDATA, "C:\\Users\\u\\AppData\\Local");
  assert.equal(env.APPDATA, "C:\\Users\\u\\AppData\\Roaming");
  assert.equal(env.ProgramFiles, "C:\\Program Files");
  assert.equal(env["ProgramFiles(x86)"], "C:\\Program Files (x86)");
  assert.equal(env.GOCACHE, "C:\\cache");
  // Path 只按原拼写继承一次，不会同时出现 PATH。
  assert.equal(env.Path, "C:\\Windows\\system32");
  assert.equal(env.PATH, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
});

test("filtered environment can still build Go code when go is installed", { skip: !goExecutable }, async () => {
  const root = await fixture();
  await writeFile(path.join(root, "go.mod"), "module probe\n\ngo 1.21\n");
  await writeFile(path.join(root, "main.go"), "package main\n\nfunc main() { println(\"hi\") }\n");
  const result = spawnSync(goExecutable, ["build", "./..."], { cwd: root, env: minimalServerEnvironment({}) , encoding: "utf8" });
  assert.equal(result.status, 0, `go build failed: ${result.stderr}`);
});

test("document decoding rejects non-UTF-8 text and strips a UTF-8 BOM", () => {
  assert.equal(decodeDocument(Buffer.from("const x = 1;\n", "utf8")), "const x = 1;\n");
  // BOM 必须被剥离，否则第 1 行所有列号都会相对编辑器偏移 1。
  assert.equal(decodeDocument(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("const x = 1;\n")])), "const x = 1;\n");
  assert.equal(decodeDocument(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi", "utf16le")])), "hi");
  // GBK 无法安全转换，必须报错而不是静默变成 U+FFFD。
  assert.throws(
    () => decodeDocument(Buffer.from([0x76, 0x61, 0x72, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x3b])),
    (error) => error.code === "UNSUPPORTED_ENCODING",
  );
});

test("diagnostics keep the most severe items when the limit truncates", () => {
  const hints = Array.from({ length: 100 }, () => ({ severity: 4, message: "hint", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }));
  const critical = { severity: 1, message: "REAL ERROR", range: { start: { line: 5, character: 0 }, end: { line: 5, character: 1 } } };
  const output = normalizeDiagnostics([...hints, critical], 100);
  assert.equal(output.length, 100);
  assert.equal(output[0].severity, "error");
  assert.ok(output.some((item) => item.message === "REAL ERROR"));
});

test("server args expand known placeholders and preserve unknown ones", () => {
  const args = expandServerArgs(["--ws=${workspace}", "--data=${dataRoot}/jdtls/${workspaceHash}", "--keep=${unknown}"], { workspace: "C:\\Proj", dataRoot: "D:\\data" });
  assert.equal(args[0], "--ws=C:\\Proj");
  assert.match(args[1], /^--data=D:\\data\/jdtls\/[0-9a-f]{12}$/);
  assert.equal(args[2], "--keep=${unknown}");
  // Windows 大小写不敏感：同一路径必须得到同一数据目录。
  assert.equal(workspaceDataKey("C:\\Proj"), workspaceDataKey("c:\\proj"));
  assert.notEqual(workspaceDataKey("C:\\A"), workspaceDataKey("C:\\B"));
});

test("inherited environment carries Java toolchain roots", () => {
  const env = minimalServerEnvironment({}, { PATH: "C:\\bin", JAVA_HOME: "C:\\jdk21", GRADLE_USER_HOME: "C:\\gradle", M2_HOME: "C:\\m2" });
  assert.equal(env.JAVA_HOME, "C:\\jdk21");
  assert.equal(env.GRADLE_USER_HOME, "C:\\gradle");
  assert.equal(env.M2_HOME, "C:\\m2");
  assert.equal(env.PATH, "C:\\bin");
});
