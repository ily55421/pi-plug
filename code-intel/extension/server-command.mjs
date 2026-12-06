import { stat } from "node:fs/promises";
import path from "node:path";
import { CodeIntelError } from "./errors.mjs";

const WINDOWS_RECIPES = {
  "typescript-language-server": ["typescript-language-server", "lib", "cli.mjs"],
  "pyright-langserver": ["pyright", "dist", "pyright-langserver.js"],
};

/** 只解析已安装 npm 包的已知入口，不执行 .cmd/.bat，不调用 Shell 或安装程序。 */
export async function serverLaunch(server, { platform = process.platform, environment = process.env } = {}) {
  const recipe = WINDOWS_RECIPES[server.command];
  if (platform !== "win32") return { command: server.command, args: [...server.args] };
  if (/\.(?:cmd|bat)$/i.test(server.command)) throw new CodeIntelError("CONFIG_INVALID", "Windows batch entry points are unsupported; configure node.exe with the language-server script as an argument.");
  if (!recipe) return { command: server.command, args: [...server.args] };
  const searchPath = environment.Path ?? environment.PATH ?? "";
  for (const directory of searchPath.split(";")) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const candidates = [
      path.join(directory, "node_modules", ...recipe),
      ...(path.basename(directory).toLowerCase() === ".bin" ? [path.join(directory, "..", ...recipe)] : []),
    ];
    for (const candidate of candidates) {
      try {
        if ((await stat(candidate)).isFile()) return { command: "node.exe", args: [candidate, ...server.args] };
      } catch { /* 检查下一个已安装位置。 */ }
    }
  }
  throw new CodeIntelError("SERVER_NOT_FOUND", `Configured ${server.id} npm entry point was not found on PATH; configure an absolute node.exe and script path in plugin settings.`, true);
}
