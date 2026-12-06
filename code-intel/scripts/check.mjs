import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
if (manifest.version !== pkg.version) throw new Error("manifest/package version mismatch");
if (manifest.engines.piDesktop !== ">=0.24.0") throw new Error("host baseline must be >=0.24.0");
for (const entry of [...manifest.contributes.agentExtensions, ...manifest.contributes.skills, manifest.main]) {
  if (entry.includes("..") || path.isAbsolute(entry)) throw new Error(`unsafe contribution path: ${entry}`);
}
const files = [];
const walk = (directory) => {
  for (const name of readdirSync(directory, { withFileTypes: true })) {
    if (name.isDirectory()) walk(path.join(directory, name.name));
    else if (name.name.endsWith(".mjs") || name.name.endsWith(".js")) files.push(path.join(directory, name.name));
  }
};
walk(path.join(root, "extension"));
walk(path.join(root, "scripts"));
walk(path.join(root, "tests"));
files.push(path.join(root, "main.js"));
for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exit(result.status || 1);
  }
}

// 客户端的版本常量也是发版声明点，漏改会让语言服务器看到旧版本。
const clientVersion = /clientInfo: \{ name: "local\.code-intel", version: "(\d+\.\d+\.\d+)" \}/.exec(readFileSync(path.join(root, "extension", "lsp-client.mjs"), "utf8"))?.[1];
if (!clientVersion) throw new Error("extension/lsp-client.mjs has no clientInfo version");
if (clientVersion !== pkg.version) throw new Error(`clientInfo version ${clientVersion} does not match package version ${pkg.version}`);
console.log(`Checked ${files.length} JavaScript files; manifest and package versions match.`);
