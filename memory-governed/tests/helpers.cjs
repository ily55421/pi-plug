const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { createHash, webcrypto } = require("node:crypto");
const { TextEncoder } = require("node:util");

const mainPath = path.resolve(__dirname, "..", "main.js");
const workspaceRoot = path.resolve(__dirname, "..", "..");
const pluginId = "local.memory-governed";
const projectA = { path: "X:\\synthetic-memory\\alpha", name: "合成项目 Alpha" };
const projectB = { path: "X:\\synthetic-memory\\beta", name: "合成项目 Beta" };
const scopeA = "x:/synthetic-memory/alpha";
const scopeB = "x:/synthetic-memory/beta";
const evidence = "合成项目使用 Redis 缓存进行离线测试";
const timestamp = "2026-01-01T00:00:00.000Z";

const clone = (value) => structuredClone(value);
const plain = (value) => JSON.parse(JSON.stringify(value));
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const hash = (value) => createHash("sha256").update(value).digest("hex");

// 每个实例在独立 VM 内加载入口；require 相对入口解析，兼容拆分后的 lib/*.cjs。
// 默认不暴露事件 API，避免直接修改合成设置的测试意外命中快照缓存。
async function createHarness(options = {}) {
  const state = {
    settings: clone(options.settings ?? {}),
    workspace: clone(options.workspace === undefined ? projectA : options.workspace),
    messages: clone(options.messages ?? [{ role: "user", content: evidence }]),
    sessionId: options.sessionId ?? "synthetic-session-a",
    reads: 0,
    writes: 0,
    workspaceReads: 0,
    contextReads: 0,
    throwAfterWrite: 0,
  };
  const tools = new Map();
  const listeners = new Map();
  const eventCalls = { on: [], off: [] };
  const settingsPath = options.settingsPath;
  if (settingsPath && fs.existsSync(settingsPath)) {
    state.settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  }

  function replaceSettings(value) {
    state.settings = clone(value);
    if (settingsPath) fs.writeFileSync(settingsPath, JSON.stringify(state.settings), "utf8");
  }

  const pi = {
    plugin: {
      getId: () => pluginId,
      getSettings: async () => {
        state.reads++;
        if (settingsPath) state.settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        return clone(state.settings);
      },
      setSettings: async (value) => {
        state.writes++;
        replaceSettings(value);
        // 模拟 IPC 在宿主已持久化成功之后才报告失败。
        if (state.throwAfterWrite > 0) {
          state.throwAfterWrite--;
          throw new Error("合成故障：设置已落盘，但确认响应丢失");
        }
      },
    },
    workspace: {
      get: async () => {
        state.workspaceReads++;
        return clone(state.workspace);
      },
    },
    session: {
      getLlmContext: async () => {
        state.contextReads++;
        return { sessionId: state.sessionId, messages: clone(state.messages), truncated: false };
      },
    },
    agent: {
      registerTool: async (definition) => tools.set(definition.name, definition),
      unregisterTool: async (name) => tools.delete(name),
    },
  };

  if (options.events) {
    pi.events = {
      on(name, listener) {
        assert.equal(typeof listener, "function", "事件订阅必须提供回调");
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(listener);
        eventCalls.on.push({ name, listener });
        if (options.failEventSubscription) throw new Error("合成故障：事件订阅确认失败");
      },
      off(name, listener) {
        listeners.get(name)?.delete(listener);
        eventCalls.off.push({ name, listener });
      },
    };
  }

  const moduleObject = { exports: {} };
  const sandbox = {
    pi,
    module: moduleObject,
    exports: moduleObject.exports,
    require: createRequire(mainPath),
    __filename: mainPath,
    __dirname: path.dirname(mainPath),
    TextEncoder,
    crypto: webcrypto,
    structuredClone,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setImmediate,
    clearImmediate,
    console,
  };
  vm.runInNewContext(fs.readFileSync(mainPath, "utf8"), sandbox, { filename: mainPath });
  const mod = moduleObject.exports;
  let active = false;
  const host = {
    state,
    pi,
    tools,
    mod,
    sandbox,
    listeners,
    eventCalls,
    replaceSettings,
    async load() {
      await mod.onLoad();
      active = true;
    },
    async unload() {
      if (!active) return;
      await mod.onUnload();
      active = false;
    },
    async call(name, args = {}, context = {}) {
      const definition = tools.get(name);
      assert.ok(definition, `假宿主未注册工具 ${name}`);
      // 统一输出到当前 realm，避免把 VM 原型差异误报为业务错误。
      return plain(await definition.execute(args, context));
    },
    async emit(name, payload) {
      for (const listener of [...(listeners.get(name) ?? [])]) await listener(clone(payload));
    },
    async emitSettingsChanged(payload = { pluginId }) {
      const names = [...listeners.keys()].filter((name) => /settings.*changed|changed.*settings/i.test(name));
      for (const name of names) await host.emit(name, payload);
      return names.length;
    },
    activeListenerCount() {
      return [...listeners.values()].reduce((total, set) => total + set.size, 0);
    },
  };
  await host.load();
  return host;
}

async function fixture(t, options = {}) {
  const host = await createHarness(options);
  t.after(() => host.unload());
  return host;
}

function record(id, overrides = {}) {
  return {
    id,
    text: evidence,
    semanticKey: `synthetic:${id}`,
    category: "project",
    layer: "L2",
    status: "confirmed",
    assertion: "explicit",
    revision: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
    evidence,
    evidenceHash: hash(evidence),
    sourceHash: hash(evidence),
    source: { sessionId: "synthetic-session-a", offset: 0, messageLength: evidence.length },
    scope: scopeA,
    scopeName: projectA.name,
    history: [],
    ...clone(overrides),
  };
}

function seed(host, scopes, other = { otherSetting: "合成设置，请保留" }) {
  host.replaceSettings({
    ...clone(other),
    memoryState: {
      version: 2,
      scopes: Object.fromEntries(Object.entries(scopes).map(([key, records]) => [key, {
        records: clone(records),
        updatedAt: timestamp,
      }])),
    },
  });
}

function records(host, key = scopeA) {
  return host.state.settings.memoryState?.scopes?.[key]?.records ?? [];
}

function save(host, text = evidence, extra = {}) {
  return host.call("memory_save", { text, evidence, category: "project", ...extra });
}

function expectOk(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// 仅创建本次测试独占的子目录；绝不使用系统临时目录或删除共享父目录。
function scratchDirectory(t) {
  const base = process.env.PI_SCRATCH_DIR || path.join(workspaceRoot, "Temp", "tests");
  fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, "memory-governed-optimization-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

module.exports = {
  mainPath, pluginId, projectA, projectB, scopeA, scopeB, evidence, timestamp,
  clone, plain, bytes, hash, createHarness, fixture, record, seed, records,
  save, expectOk, deferred, scratchDirectory,
};
