import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readdir, writeFile, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

assert.equal(process.env.CODE_INTEL_REQUIRE_ISOLATED, "1");
assert.equal(process.platform, "linux");
for (const variable of ["CODE_INTEL_HOST_RUNNER", "CODE_INTEL_REAL_LSP_ENTRY", "PI_DESKTOP_DATA_DIR", "TMPDIR"]) assert.ok(process.env[variable], `${variable} is required`);
for (const directory of [process.env.TMPDIR, process.env.HOME, process.env.XDG_CACHE_HOME, process.env.PI_DESKTOP_DATA_DIR]) await mkdir(directory, { recursive: true });
const mode = process.argv[2] ?? "test";
const output = process.env.CODE_INTEL_OUTPUT ?? "/out";
await mkdir(output, { recursive: true });
const hashes = {};
async function hashTree(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (["dist", "node_modules", "Temp", "reports"].includes(item.name)) continue;
    const name = path.join(directory, item.name);
    if (item.isDirectory()) await hashTree(name);
    else hashes[path.relative(process.cwd(), name)] = createHash("sha256").update(await readFile(name)).digest("hex");
  }
}
await hashTree(process.cwd());
await writeFile(path.join(output, "source-hashes.json"), JSON.stringify(hashes, null, 2));
const args = mode === "benchmark" ? ["scripts/benchmark.mjs", path.join(output, "benchmark.json")] : ["--test", "--test-concurrency=1", "--test-reporter=tap", ...(await readdir("tests")).filter((name) => name.endsWith(".test.mjs")).sort().map((name) => `tests/${name}`)];
const startedAt = new Date().toISOString();
const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
let stdout = "";
let stderr = "";
child.stdout.on("data", (chunk) => { stdout += chunk; process.stdout.write(chunk); });
child.stderr.on("data", (chunk) => { stderr += chunk; process.stderr.write(chunk); });
const exitCode = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code) => resolve(code ?? 1)); });
await writeFile(path.join(output, `${mode}.log`), stdout + stderr);
await writeFile(path.join(output, `${mode}-run.json`), JSON.stringify({ startedAt, endedAt: new Date().toISOString(), mode, exitCode, node: process.version, platform: process.platform, architecture: process.arch, args }, null, 2));
process.exitCode = exitCode;
