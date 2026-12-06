import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const revision = "516814bf519994b2677bc2addbdd9fb93fa51e18";
const host = process.env.CODE_INTEL_HOST_ROOT;
const scratch = process.env.PI_SCRATCH_DIR;
if (!host || !scratch) throw new Error("CODE_INTEL_HOST_ROOT and PI_SCRATCH_DIR are required.");
const actual = execFileSync("git", ["rev-parse", "HEAD"], { cwd: host, encoding: "utf8" }).trim();
if (actual !== revision) throw new Error(`Host revision mismatch: ${actual}`);
const sourceDirs = ["packages/agent-runtime/src", "packages/shared/src"];
if (execFileSync("git", ["status", "--porcelain", "--", ...sourceDirs], { cwd: host, encoding: "utf8" }).trim()) throw new Error("Pinned host source must be clean.");
const stage = path.join(scratch, "code-intel-container");
await mkdir(stage, { recursive: true });
for (const name of ["plugin", "host"]) await rm(path.join(stage, name), { recursive: true, force: true });
await cp(plugin, path.join(stage, "plugin"), {
  recursive: true,
  filter: (source) => !path.relative(plugin, source).split(path.sep).some((part) => ["node_modules", "dist", "Temp"].includes(part)),
});
const hashes = {};
async function hashTree(directory, relative = "") {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const name = path.posix.join(relative, item.name);
    if (item.isDirectory()) await hashTree(path.join(directory, item.name), name);
    else hashes[name] = createHash("sha256").update(await readFile(path.join(directory, item.name))).digest("hex");
  }
}
for (const source of sourceDirs) await cp(path.join(host, source), path.join(stage, "host", source), { recursive: true });
await hashTree(path.join(stage, "host"));
await writeFile(path.join(stage, "host", "host-provenance.json"), JSON.stringify({ repository: "https://github.com/vastsa/PI-Desktop", revision, hashes }, null, 2));
const runtimeLock = JSON.parse(await readFile(path.join(plugin, "tests", "container", "runtime-lock.json"), "utf8"));
await mkdir(path.join(stage, "runtime"), { recursive: true });
for (const artifact of Object.values(runtimeLock)) {
  const source = path.join(scratch, "code-intel-node-runtime", artifact.file);
  const bytes = await readFile(source);
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== artifact.integrity) throw new Error(`Runtime integrity mismatch: ${artifact.file}`);
  await writeFile(path.join(stage, "runtime", artifact.file), bytes);
}
await cp(path.join(plugin, "tests", "container", "Dockerfile"), path.join(stage, "Dockerfile"));
console.log(stage);
