/** 单元测试适配器：旧式假 formatter 仅可写临时副本，生产路径使用 execution.mjs。 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { executableFor } from "../extension/project.mjs";

const fakeExecution = {
  async renderFormat(pi, formatter, path, before, ctx, cache, options) {
    const executable = executableFor(formatter.command, path, ctx, cache);
    const dir = mkdtempSync(join(tmpdir(), "foe-fake-render-"));
    const copy = join(dir, basename(path));
    writeFileSync(copy, before);
    try {
      const result = await pi.exec(executable.command, [...executable.args, ...formatter.args, copy], { timeout: 8000, cwd: dirname(path), signal: options.signal });
      if (result?.killed === true) return { ok: false, reason: "formatter timed out", timedOut: true };
      if (result?.code !== 0) return { ok: false, reason: typeof result?.code === "number" ? `formatter exited ${result.code}: ${result.stderr ?? ""}` : "formatter returned no exit code" };
      return { ok: true, output: readFileSync(copy) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  },
  async commitFormatted(_pi, path, before, after) {
    // 单元测试采用同步比较；OS 排他提交另有原生集成测试。
    if (!readFileSync(path).equals(before)) return { ok: false, conflict: true, reason: "file changed during formatting" };
    writeFileSync(path, after);
    return { ok: true, changed: true };
  },
  async runCommand(pi, command, args, _ctx, options) {
    return await pi.exec(command, args, options);
  },
};
export { fakeExecution };
