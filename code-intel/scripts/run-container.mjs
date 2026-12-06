import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2] ?? "test";
if (!["test", "benchmark"].includes(mode)) throw new Error("Mode must be test or benchmark.");
if (!process.env.PI_SCRATCH_DIR) throw new Error("PI_SCRATCH_DIR is required.");
const image = "local/code-intel-e2e:0.1.0";
const stage = path.join(process.env.PI_SCRATCH_DIR, "code-intel-container");
const output = path.join(process.env.PI_SCRATCH_DIR, `code-intel-${mode}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
await mkdir(output, { recursive: true });
async function run(command, args, logName) {
  const child = spawn(command, args, { cwd: plugin, shell: false, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  child.stdout.on("data", (chunk) => { text += chunk; if (logName) process.stdout.write(chunk); });
  child.stderr.on("data", (chunk) => { text += chunk; if (logName) process.stderr.write(chunk); });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (value) => resolve(value ?? 1)); });
  if (logName) await writeFile(path.join(output, logName), text);
  if (code !== 0) throw new Error(`${command} exited with ${code}; output: ${output}`);
  return text;
}
if (!process.argv.includes("--reuse-image")) {
  await run(process.execPath, ["scripts/stage-container.mjs"]);
  await run("docker", ["build", "--progress=plain", "--tag", image, stage], "build.log");
}
const inspect = JSON.parse(await run("docker", ["image", "inspect", image]));
const version = JSON.parse(await run("docker", ["version", "--format", "{{json .}}"]));
const args = ["run", "--rm", "--init", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=256", "--cpus=2", "--memory=1g", "--user=1000:1000", "--tmpfs", "/work:rw,exec,nosuid,size=512m,uid=1000,gid=1000", "--mount", `type=bind,source=${output},target=/out`, image, "node", "scripts/container-entry.mjs", mode];
await writeFile(path.join(output, "environment.json"), JSON.stringify({ imageId: inspect[0].Id, imageTag: image, imageCreated: inspect[0].Created, dockerClient: version.Client.Version, dockerServer: version.Server.Version, hostRevision: "516814bf519994b2677bc2addbdd9fb93fa51e18", limits: { cpus: 2, memoryBytes: 1073741824, pids: 256, network: "none", readOnly: true, uid: 1000 }, command: ["docker", ...args] }, null, 2));
console.log(`验证输出目录：${output}`);
await run("docker", args, "docker.log");
console.log(`验证完成：${output}`);
