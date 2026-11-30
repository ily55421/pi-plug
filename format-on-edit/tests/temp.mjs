import { mkdirSync, mkdtempSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";

const root = process.env.PI_SCRATCH_DIR
  ? join(process.env.PI_SCRATCH_DIR, "format-on-edit-tests")
  : join(process.cwd(), "Temp", "tests", "format-on-edit");

function ensureRootSync() {
  mkdirSync(root, { recursive: true });
  return root;
}

async function ensureRoot() {
  await mkdir(root, { recursive: true });
  return root;
}

function tempDirSync(prefix) {
  return mkdtempSync(join(ensureRootSync(), prefix));
}

async function tempDir(prefix) {
  return mkdtemp(join(await ensureRoot(), prefix));
}

function testTempRoot() {
  return ensureRootSync();
}

export { tempDir, tempDirSync, testTempRoot };
