import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

const host = process.env.CODE_INTEL_HOST_ROOT;
const deps = process.env.CODE_INTEL_TEST_DEPS;
const outdir = process.env.CODE_INTEL_HOST_BUNDLE_DIR;
if (!host || !deps || !outdir) throw new Error("CODE_INTEL_HOST_ROOT, CODE_INTEL_TEST_DEPS, CODE_INTEL_HOST_BUNDLE_DIR are required.");
const provenance = JSON.parse(await readFile(path.join(host, "host-provenance.json"), "utf8"));
if (provenance.revision !== "516814bf519994b2677bc2addbdd9fb93fa51e18") throw new Error("Host revision mismatch.");
for (const [name, expected] of Object.entries(provenance.hashes)) {
  if (createHash("sha256").update(await readFile(path.join(host, name))).digest("hex") !== expected) throw new Error(`Host source hash mismatch: ${name}`);
}
const require = createRequire(path.join(deps, "package.json"));
const { build } = require("esbuild");
await mkdir(outdir, { recursive: true });
await build({
  entryPoints: [path.join(host, "packages", "agent-runtime", "src", "extensions", "runner.ts")],
  bundle: true, platform: "node", format: "esm", splitting: true,
  outdir, entryNames: "runner", chunkNames: "chunks/[name]-[hash]", outExtension: { ".js": ".mjs" },
  nodePaths: [path.join(deps, "node_modules")],
  alias: { "@pi-desktop/shared": path.join(host, "packages", "shared", "src", "trusted-extensions.ts") },
  banner: { js: "import {createRequire as __piRequire} from 'node:module';const require=__piRequire(import.meta.url);" },
  logLevel: "warning",
});
console.log(`Official TrustedExtensionRunner bundled: ${provenance.revision}`);
