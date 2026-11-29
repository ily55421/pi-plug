import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** 只遍历文件所在项目；cwd 外的显式路径仅检查文件所在目录。 */
function* projectDirectories(absolutePath, ctx) {
  let dir = dirname(resolve(absolutePath));
  const cwd = resolve(typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd());
  const rel = relative(cwd, dir);
  const inside = rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
  const stopAt = inside ? cwd : dir;
  for (let depth = 0; depth < 40; depth += 1) {
    yield dir;
    if (relative(stopAt, dir) === "") break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

/** 缓存只活在一次编辑事件内；下一次编辑必须重新观察依赖与配置。 */
function readJson(path, cache) {
  if (cache.has(path)) return cache.get(path);
  let value = null;
  try {
    value = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    // 缺失或无效的清单不构成项目声明。
  }
  cache.set(path, value);
  return value;
}

function findProjectFile(name, absolutePath, ctx) {
  for (const dir of projectDirectories(absolutePath, ctx)) {
    const path = join(dir, name);
    try {
      if (statSync(path).isFile()) return path;
    } catch {
      // 继续检查父目录。
    }
  }
  return null;
}

function projectDeclares(name, absolutePath, ctx, cache = new Map()) {
  // 配置文件与包依赖分别判断；普通同名文件不能冒充依赖。
  if (name === "biome.json") {
    return Boolean(findProjectFile("biome.json", absolutePath, ctx) || findProjectFile("biome.jsonc", absolutePath, ctx));
  }
  for (const dir of projectDirectories(absolutePath, ctx)) {
    const pkg = readJson(join(dir, "package.json"), cache);
    for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const block = pkg?.[key];
      if (block && typeof block === "object" && Object.hasOwn(block, name) && typeof block[name] === "string") return true;
    }
  }
  return false;
}

/** JS 工具优先使用项目本地入口，避免 Windows .cmd shim 和全局版本误匹配。 */
function executableFor(command, absolutePath, ctx, cache = new Map()) {
  const packageName = { prettier: "prettier", biome: "@biomejs/biome", tsc: "typescript" }[command];
  if (!packageName) return { command, args: [] };
  for (const dir of projectDirectories(absolutePath, ctx)) {
    const packageDir = join(dir, "node_modules", packageName);
    const pkg = readJson(join(packageDir, "package.json"), cache);
    const bin = typeof pkg?.bin === "string" ? pkg.bin : pkg?.bin?.[command];
    if (typeof bin !== "string") continue;
    const entry = resolve(packageDir, bin);
    const rel = relative(packageDir, entry);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !existsSync(entry)) continue;
    return { command: process.execPath, args: [entry] };
  }
  // 让未安装的项目工具显式失败，避免意外运行 PATH 中的全局版。
  throw new Error(`Project-local ${packageName} executable is not installed`);
}

export { executableFor, findProjectFile, projectDeclares };
