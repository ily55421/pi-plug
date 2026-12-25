import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CodeIntelError } from "./errors.mjs";

export const PLUGIN_ID = "local.code-intel";
export const DEFAULT_SETTINGS = Object.freeze({
  serversJson: "{}",
  diagnosticsAfterEdit: true,
  diagnosticsWaitMs: 1500,
});

export const LIMITS = Object.freeze({
  startupTimeoutMs: 15000,
  requestTimeoutMs: 10000,
  maxFrameBytes: 4 * 1024 * 1024,
  maxDocumentBytes: 2 * 1024 * 1024,
  maxOpenDocumentsPerWorkspace: 32,
  maxDiagnosticsPerFile: 100,
  maxOutputChars: 12000,
  idleShutdownMs: 600000,
  maxIdleWorkspaces: 1,
  crashRestartWindowMs: 60000,
  maxCrashRestarts: 2,
});

const BUILTIN_SERVERS = [
  {
    id: "typescript",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"],
    languageId: "typescript",
    command: "typescript-language-server",
    args: ["--stdio"],
    enabled: true,
    initializationOptions: { disableAutomaticTypingAcquisition: true, tsserver: { useSyntaxServer: "never" } },
  },
  {
    id: "pyright",
    extensions: [".py", ".pyi"],
    languageId: "python",
    command: "pyright-langserver",
    args: ["--stdio"],
    enabled: true,
  },
  {
    id: "gopls",
    extensions: [".go"],
    languageId: "go",
    command: "gopls",
    args: [],
    enabled: true,
  },
  {
    // jdtls 必须带 -data，且同一数据目录只能有一个实例；默认停用，避免没装
    // 的机器把 .java 变成硬失败。覆盖本条目时保留这些 -XX 资源上限与 settings：
    // 多核机器上 JIT/GC 默认并行度很高（如 32 核时 CICompilerCount=15、
    // ConcGCThreads=6），索引与构建期会把多核吃满；上限把 CPU 尖峰压回约 1–2 核。
    // MaxMetaspaceSize 与 ReservedCodeCacheSize 限制 JVM 提交内存（实测 28 个
    // Maven 模块索引完成后 metaspace used 仅约 103 MB，384m 留有余量），
    // import.exclusions 排除构建输出与前端目录，减少导入和每次构建的无关工作。
    id: "jdtls",
    extensions: [".java"],
    languageId: "java",
    command: "jdtls",
    args: [
      "-Xms256m", "-Xmx1G",
      "-XX:+UseG1GC", "-XX:+UseStringDeduplication",
      "-XX:CICompilerCount=2", "-XX:ParallelGCThreads=4", "-XX:ConcGCThreads=1",
      "-XX:MaxMetaspaceSize=384m", "-XX:ReservedCodeCacheSize=128m",
      "-data", "${dataRoot}/jdtls/${workspaceHash}",
    ],
    initializationOptions: {
      settings: {
        java: {
          autobuild: { enabled: true },
          maxConcurrentBuilds: 1,
          import: {
            exclusions: ["**/node_modules/**", "**/Temp/**", "**/target/**", "**/build/**", "**/dist/**", "**/.git/**"],
            gradle: { enabled: false },
            generatesMetadataFilesAtProjectRoot: false,
          },
          eclipse: { downloadSources: false },
          maven: { downloadSources: false },
        },
      },
    },
    enabled: false,
  },
];

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function configError(message) {
  return new CodeIntelError("CONFIG_INVALID", message, false);
}

function stringArray(value, name) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw configError(`${name} must be an array of strings.`);
  }
  return [...value];
}

function validateServer(value) {
  const source = record(value);
  if (!source) throw configError("Each language-server entry must be an object.");
  const id = source.id;
  if (typeof id !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(id)) {
    throw configError("Server id must match ^[a-z][a-z0-9_-]{0,63}$.");
  }
  if (source.enabled === false) return { id, enabled: false };
  const command = source.command;
  if (typeof command !== "string" || !command.trim() || /[\u0000-\u001f\u007f]/.test(command)) {
    throw configError(`Server ${id} must have a valid command.`);
  }
  if (command.includes("..") && !command.trim().startsWith(".")) {
    throw configError(`Server ${id} command must not contain '..'.`);
  }
  const extensions = stringArray(source.extensions, `Server ${id} extensions`)
    .map((extension) => extension.toLowerCase());
  if (!extensions.length || extensions.some((extension) => !/^\.[a-z0-9][a-z0-9_+-]{0,15}$/.test(extension))) {
    throw configError(`Server ${id} must declare safe file extensions.`);
  }
  if (new Set(extensions).size !== extensions.length) {
    throw configError(`Server ${id} has duplicate file extensions.`);
  }
  const languageId = typeof source.languageId === "string" ? source.languageId : id;
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(languageId)) {
    throw configError(`Server ${id} has an invalid languageId.`);
  }
  const args = source.args === undefined ? [] : stringArray(source.args, `Server ${id} args`);
  if (args.some((arg) => /[\u0000]/.test(arg))) throw configError(`Server ${id} args contain NUL.`);
  const initializationOptions = source.initializationOptions ?? {};
  if (!record(initializationOptions)) throw configError(`Server ${id} initializationOptions must be an object.`);
  const environment = source.environment ?? {};
  if (!record(environment)) throw configError(`Server ${id} environment must be an object.`);
  const cleanEnvironment = {};
  for (const [key, item] of Object.entries(environment)) {
    if (typeof item !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
      throw configError(`Server ${id} has an invalid environment entry.`);
    }
    if (/^(?:PATH|PATHEXT|ComSpec|NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_.*|ELECTRON_RUN_AS_NODE|PI_DESKTOP.*|.*(?:KEY|TOKEN|SECRET|PASSWORD).*)$/i.test(key)) {
      throw configError(`Server ${id} environment contains a forbidden variable name.`);
    }
    cleanEnvironment[key] = item;
  }
  return Object.freeze({
    id,
    extensions: Object.freeze(extensions),
    languageId,
    command: command.trim(),
    args: Object.freeze(args),
    initializationOptions,
    environment: Object.freeze(cleanEnvironment),
    enabled: true,
  });
}

/** Parse custom settings without ever falling back to an unexpected command. */
export function parseServersJson(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return [];
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw configError("serversJson is not valid JSON.");
  }
  const source = record(parsed);
  if (!source) throw configError("serversJson must be a JSON object.");
  if (source.schemaVersion !== undefined && source.schemaVersion !== 1) {
    throw configError("serversJson schemaVersion must be 1.");
  }
  if (source.servers !== undefined && !Array.isArray(source.servers)) throw configError("serversJson must contain a servers array.");
  const entries = source.servers ?? [];
  const seen = new Set();
  const extensions = new Set();
  return entries.map((entry) => {
    const server = validateServer(entry);
    if (seen.has(server.id)) throw configError(`Duplicate server id: ${server.id}.`);
    seen.add(server.id);
    if (server.enabled) {
      for (const extension of server.extensions) {
        if (extensions.has(extension)) throw configError(`Multiple enabled servers claim ${extension}; keep only one owner.`);
        extensions.add(extension);
      }
    }
    return server;
  });
}

export function serverRegistry(raw) {
  const custom = parseServersJson(raw);
  const overrides = new Map(custom.map((server) => [server.id, server]));
  const merged = new Map();
  for (const builtin of BUILTIN_SERVERS) merged.set(builtin.id, overrides.get(builtin.id) ?? validateServer(builtin));
  for (const server of custom) if (!merged.has(server.id)) merged.set(server.id, server);
  const owners = new Map();
  for (const server of merged.values()) {
    if (!server.enabled) continue;
    for (const extension of server.extensions) {
      if (owners.has(extension)) {
        throw configError(`Multiple enabled servers claim ${extension}; keep only one owner.`);
      }
      owners.set(extension, server.id);
    }
  }
  return { servers: [...merged.values()], owners };
}

export function findServer(config, filePath) {
  const match = /\.[^./\\]+$/.exec(filePath);
  if (!match) return null;
  const id = config.owners.get(match[0].toLowerCase());
  return id ? config.servers.find((server) => server.id === id && server.enabled) ?? null : null;
}

export function readPluginSettings(dataRoot = process.env.PI_DESKTOP_DATA_DIR) {
  const root = dataRoot || join(homedir(), ".pi-desktop");
  let stored = {};
  try {
    const value = JSON.parse(readFileSync(join(root, "plugins", "data", PLUGIN_ID, "settings.json"), "utf8"));
    if (record(value)) stored = value;
  } catch {
    // Missing/unavailable settings retain the manifest defaults. Invalid
    // serversJson is reported explicitly when parsed, never silently executed.
  }
  const wait = stored.diagnosticsWaitMs;
  return {
    serversJson: typeof stored.serversJson === "string" ? stored.serversJson : DEFAULT_SETTINGS.serversJson,
    diagnosticsAfterEdit: typeof stored.diagnosticsAfterEdit === "boolean"
      ? stored.diagnosticsAfterEdit : DEFAULT_SETTINGS.diagnosticsAfterEdit,
    diagnosticsWaitMs: Number.isSafeInteger(wait) && wait >= 0 && wait <= 5000
      ? wait : DEFAULT_SETTINGS.diagnosticsWaitMs,
    dataRoot: root,
  };
}

/**
 * Only platform/toolchain essentials are inherited; no provider secrets.
 * Windows toolchains derive their caches from %LocalAppData% / %AppData%: Go's
 * GOCACHE fails with "build cache is required, but could not be located" and
 * clangd indexes under %LocalAppData%, so dropping them breaks gopls and any
 * user-configured server that shells out to a native toolchain. Candidates are
 * tried in order and the first present key keeps its own spelling, so a
 * Windows `Path` is never duplicated as `PATH`.
 */
const INHERITED_ENVIRONMENT = Object.freeze([
  ["Path", "PATH"],
  ["HOME"], ["USERPROFILE"], ["HOMEDRIVE"], ["HOMEPATH"], ["USERNAME"],
  ["SystemRoot", "SYSTEMROOT"], ["WINDIR"], ["SystemDrive"],
  ["ComSpec"], ["PATHEXT"],
  ["TEMP"], ["TMP"], ["TMPDIR"],
  ["LOCALAPPDATA"], ["APPDATA"], ["ProgramData"],
  ["ProgramFiles"], ["ProgramFiles(x86)"], ["CommonProgramFiles"],
  ["LANG"], ["LC_ALL"], ["LC_CTYPE"],
  ["FNM_DIR"], ["FNM_MULTISHELL_PATH"], ["NVM_DIR"], ["VOLTA_HOME"],
  ["GOPATH"], ["GOROOT"], ["GOCACHE"], ["GOMODCACHE"],
  ["CARGO_HOME"], ["RUSTUP_HOME"],
  ["JAVA_HOME"], ["JDK_HOME"], ["MAVEN_HOME"], ["M2_HOME"], ["GRADLE_USER_HOME"],
]);

export function minimalServerEnvironment(extra = {}, source = process.env) {
  const env = {};
  for (const candidates of INHERITED_ENVIRONMENT) {
    for (const key of candidates) {
      const value = source[key];
      if (typeof value === "string" && value) { env[key] = value; break; }
    }
  }
  return { ...env, ...extra };
}

/**
 * 同一工作区根得到稳定短标识，不同根互不相同：jdtls 这类必须给 -data 的服务器
 * 因此能让每个工作区拿到独立数据目录，而不是共享一把工作区锁。
 */
export function workspaceDataKey(root) {
  const normalized = process.platform === "win32" ? String(root ?? "").toLowerCase() : String(root ?? "");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

const ARG_PLACEHOLDER = /\$\{(workspace|workspaceHash|dataRoot)\}/g;

/** 展开 args 中的已知占位符；未知占位符原样保留，便于用户发现拼写问题。 */
export function expandServerArgs(args, { workspace = "", dataRoot = "" } = {}) {
  const values = { workspace: String(workspace), workspaceHash: workspaceDataKey(workspace), dataRoot: String(dataRoot) };
  return args.map((arg) => arg.replace(ARG_PLACEHOLDER, (_, name) => values[name]));
}
