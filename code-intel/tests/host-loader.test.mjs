import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runnerPath, loadOfficialRunner } from "./host-harness.mjs";
import { fakeSettings, running, until } from "./helpers.mjs";

const hover = { action: "hover", path: "a.ts", line: 1, utf16Column: 1 };

test("official v0.24.0 loader: tools, hook folding, shared sessions and disposal", { skip: !runnerPath, timeout: 30000 }, async (t) => {
  const dataRoot = process.env.PI_DESKTOP_DATA_DIR;
  assert.ok(dataRoot, "Host tests require an isolated PI_DESKTOP_DATA_DIR");
  const root = await mkdtemp(path.join(tmpdir(), "code-intel-host-"));
  const settingsDir = path.join(dataRoot, "plugins", "data", "local.code-intel");
  await mkdir(settingsDir, { recursive: true });
  const settingsPath = path.join(settingsDir, "settings.json");
  let old;
  try { old = await readFile(settingsPath); } catch { /* 隔离数据根初次没有设置文件。 */ }
  await writeFile(settingsPath, JSON.stringify(fakeSettings("normal", { diagnosticsWaitMs: 1500 })));
  await writeFile(path.join(root, "a.ts"), "BROKEN");
  let first;
  let second;
  let pid;
  t.after(async () => {
    await first?.runner.dispose();
    await second?.runner.dispose();
    if (pid && await running(pid)) { try { process.kill(pid); } catch { /* 仅清理本测试启动的 PID。 */ } }
    if (old) await writeFile(settingsPath, old);
    else await rm(settingsPath, { force: true });
    await rm(root, { recursive: true, force: true });
  });
  first = await loadOfficialRunner(root, "host-a");
  second = await loadOfficialRunner(root, "host-b");
  const a = await first.query(hover);
  const b = await second.query(hover);
  assert.equal(a.details.ok, true, JSON.stringify(a));
  assert.equal(b.details.ok, true, JSON.stringify(b));
  const status = await first.query({ action: "status" });
  pid = status.details.servers.find((server) => server.id === "fake").pid;
  const secondPid = (await second.query({ action: "status" })).details.servers.find((server) => server.id === "fake").pid;
  assert.equal(secondPid, pid);
  const event = { type: "tool_result", toolName: "Write", toolCallId: "write-1", input: { path: "a.ts" }, content: [{ type: "text", text: "edit-ok" }], details: { preserved: true }, isError: false };
  const original = structuredClone(event);
  const patch = await first.edit(event);
  assert.deepEqual(event, original);
  assert.deepEqual(patch.content[0], original.content[0]);
  assert.match(patch.content[1].text, /FAKE001/);
  const folded = { ...event, ...patch };
  assert.deepEqual(folded.details, { preserved: true });
  assert.equal(folded.isError, false);
  await first.runner.dispose();
  first = null;
  assert.equal(await running(pid), true);
  assert.equal((await second.query(hover)).details.ok, true);
  await second.runner.dispose();
  second = null;
  await until(async () => !await running(pid));
});

test("official loader with real TypeScript: semantic query and Edit diagnostic roundtrip", { skip: !runnerPath || !process.env.CODE_INTEL_REAL_LSP_ENTRY, timeout: 30000 }, async (t) => {
  const { realFixture, mainText, cleanText } = await import("./real-fixture.mjs");
  const f = await realFixture();
  const settingsPath = path.join(process.env.PI_DESKTOP_DATA_DIR, "plugins", "data", "local.code-intel", "settings.json");
  await mkdir(path.dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, JSON.stringify(f.settings));
  let host;
  t.after(async () => { await host?.runner.dispose(); await f.close(); await rm(settingsPath, { force: true }); });
  host = await loadOfficialRunner(f.root, "host-real");
  const definition = await host.query({ action: "definition", path: "main.ts", line: 2, utf16Column: 31 });
  assert.equal(definition.details.ok, true, JSON.stringify(definition.details));
  assert.ok(definition.details.items.some((item) => item.path === "lib.ts"));
  await writeFile(path.join(f.root, "main.ts"), mainText + "// host edit\n");
  const event = { type: "tool_result", toolName: "Edit", toolCallId: "edit-real", input: { path: "main.ts" }, content: [{ type: "text", text: "edit-ok" }], details: { retained: true }, isError: false };
  const patch = await host.edit(event);
  assert.match(patch?.content?.at(-1)?.text ?? "", /2322/);
  assert.deepEqual(patch.content[0], event.content[0]);
  await writeFile(path.join(f.root, "main.ts"), cleanText);
  const fixed = await host.query({ action: "diagnostics", path: "main.ts" });
  assert.equal(fixed.details.fresh, true);
  assert.deepEqual(fixed.details.items, []);
  assert.deepEqual(host.runner.getDiagnostics(), []);
});
