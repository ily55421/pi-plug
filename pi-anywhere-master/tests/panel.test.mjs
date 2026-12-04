/**
 * 面板链路的端到端验证：
 *   面板 → main.cjs onPanelInvoke → panel-control.json → 扩展轮询 → 服务 → panel-state.json → 面板
 *
 * main.cjs 跑在插件进程（有全局 pi），扩展跑在 Agent sidecar。测试里用同一个
 * 临时数据目录把两侧接起来，并用宿主同款 jiti loader 加载扩展打包产物。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, "..");
const entry = resolve(pluginRoot, "dist-desktop", "index.mjs");
const require = createRequire(import.meta.url);

/** 装一个假的插件进程全局 pi，并返回 main.cjs 的导出。 */
function loadPluginHalf({ dataPath, settings = {}, activeSessionId = "session-P", clipboard = [], opened = [] }) {
  const store = { ...settings };
  /** 宿主 setSettings 会落盘到 dataPath/settings.json；扩展读的正是这个文件 */
  const persist = async () => {
    const { mkdir: mk, writeFile: wf } = await import("node:fs/promises");
    await mk({ recursive: true, path: dataPath }).catch(() => undefined);
    await wf(join(dataPath, "settings.json"), JSON.stringify(store), "utf8").catch(() => undefined);
  };
  globalThis.pi = {
    plugin: {
      getDataPath: async () => dataPath,
      getSettings: async () => ({ ...store }),
      setSettings: async (partial) => {
        Object.assign(store, partial);
        await persist();
      },
    },
    session: {
      getActive: async () => ({ sessionId: activeSessionId }),
    },
    shell: {
      openExternal: async (url) => opened.push(url),
    },
    clipboard: {
      writeText: async (text) => clipboard.push(text),
    },
    commands: {
      register: async () => undefined,
      unregister: async () => undefined,
    },
    ui: {
      showToast: async () => undefined,
      revealView: async () => undefined,
    },
  };
  // main.cjs 在模块作用域读取全局 pi，只读引用即可
  const target = require.resolve(resolve(pluginRoot, "main.cjs"));
  delete require.cache[target];
  const plugin = require(target);
  return { plugin, store, clipboard, opened };
}

function makeSession(sessionId) {
  const handlers = new Map();
  const commands = new Map();
  const statuses = [];
  let abortCount = 0;
  const state = { idle: true };
  const ctx = {
    ui: {
      notify: () => undefined,
      select: async () => "完成",
      setStatus: (key, text) => statuses.push(text),
    },
    cwd: pluginRoot,
    sessionManager: { getEntries: () => [], getBranch: () => [], getLeafId: () => null, getSessionId: () => sessionId },
    modelRegistry: {},
    model: { id: "claude-sonnet-4", name: "Claude Sonnet 4" },
    isIdle: () => state.idle,
    abort: () => {
      abortCount += 1;
    },
    getContextUsage: () => ({ tokens: 100, contextWindow: 200000, percent: 1 }),
    compact: () => undefined,
    getSystemPrompt: () => "",
    waitForIdle: async () => undefined,
    newSession: async () => ({ cancelled: false }),
    sendUserMessage: () => undefined,
  };
  const pi = {
    on: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: () => undefined,
    sendUserMessage: () => undefined,
  };
  return {
    pi,
    ctx,
    state,
    statuses,
    get abortCount() {
      return abortCount;
    },
    emit: async (event, payload) => {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    },
    run: (name, args) => commands.get(name)?.handler(args, ctx),
  };
}

async function loadExtension() {
  const { createJiti } = await import("jiti/static");
  const jiti = createJiti(import.meta.url, { moduleCache: false, tryNative: false, virtualModules: {} });
  return jiti.import(entry, { default: true });
}

async function withPanel(fn) {
  const root = await mkdtemp(join(tmpdir(), "pi-anywhere-panel-"));
  process.env.PI_DESKTOP_DATA_DIR = root;
  // 宿主的 getDataPath() 返回的是插件私有目录（root/plugins/data/<id>），扩展读的也是它
  const dir = join(root, "plugins", "data", "local.pi-anywhere");
  await mkdir(dir, { recursive: true });
  const half = loadPluginHalf({ dataPath: dir, settings: { port: 0, lanEnabled: true, autoStart: false } });
  const mount = await loadExtension();
  const session = makeSession("session-P");
  mount(session.pi);
  await session.emit("session_start", { type: "session_start", reason: "startup" });
  try {
    await fn({ dir, root, ...half, session });
  } finally {
    await session.run("anywhere", "stop");
    await session.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
    delete globalThis.pi;
    await rm(root, { recursive: true, force: true });
  }
}

/** 等条件成立，最长 timeoutMs。 */
async function waitUntil(predicate, timeoutMs = 6000, label = "condition") {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("扩展加载后写面板状态：未运行时 running=false，且带插件版本", async () => {
  await withPanel(async ({ plugin }) => {
    // 扩展在 factory 里异步写状态文件，先等它出现
    await waitUntil(async () => {
      const snap = await plugin.onPanelInvoke("anywhere.snapshot");
      return !!snap.state;
    }, 5000, "首次状态写入");
    const snapshot = await plugin.onPanelInvoke("anywhere.snapshot");
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.extensionAlive, true, "扩展刚加载，状态文件应当是新鲜的");
    assert.equal(snapshot.state.running, false);
    assert.deepEqual(snapshot.settings, { port: 0, lanEnabled: true, autoStart: false });
    assert.equal(snapshot.activeSessionId, "session-P");
  });
});

test("面板「启动」→ 扩展轮询执行 → 状态文件带地址与二维码；「停止」→ 回到未运行", async () => {
  await withPanel(async ({ plugin, session, dir }) => {
    const queued = await plugin.onPanelInvoke("anywhere.control", { action: "start", sessionId: "session-P" });
    assert.equal(queued.ok, true);

    await waitUntil(async () => {
      const snap = await plugin.onPanelInvoke("anywhere.snapshot");
      return snap.state?.running === true;
    }, 8000, "服务启动");

    const running = await plugin.onPanelInvoke("anywhere.snapshot");
    assert.equal(running.state.running, true);
    assert.equal(running.state.bindHost, "0.0.0.0");
    assert.match(running.state.phoneUrl, /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/\?token=[0-9a-f]{24}$/);
    assert.match(running.state.connectUrl, /^http:\/\/127\.0\.0\.1:\d+\/connect\?token=[0-9a-f]{24}$/);
    assert.match(running.state.qrSvg, /^<svg/, "状态里应带二维码 SVG");
    assert.equal(running.state.boundSessionId, "session-P");
    assert.equal(running.state.model, "Claude Sonnet 4");
    assert.equal(session.statuses.at(-1)?.startsWith("📱 pi-anywhere："), true, "状态行应显示地址");

    // 面板的「打开二维码页 / 复制地址」使用状态里的 URL
    const opened = [];
    const copied = [];
    const half = loadPluginHalf({ dataPath: dir, settings: {}, clipboard: copied, opened });
    const openResult = await half.plugin.onPanelInvoke("anywhere.openConnectPage");
    assert.equal(openResult.ok, true);
    assert.deepEqual(opened, [running.state.connectUrl]);
    const copyResult = await half.plugin.onPanelInvoke("anywhere.copyPhoneUrl");
    assert.equal(copyResult.ok, true);
    assert.deepEqual(copied, [running.state.phoneUrl]);

    await plugin.onPanelInvoke("anywhere.control", { action: "stop" });
    await waitUntil(async () => {
      const snap = await plugin.onPanelInvoke("anywhere.snapshot");
      return snap.state?.running === false;
    }, 8000, "服务停止");
    assert.equal(session.statuses.at(-1), undefined, "停止后状态行应清空");
  });
});

test("配置保存：非法端口被拒绝，端口与监听范围变化会提示需要重启", async () => {
  await withPanel(async ({ plugin, session, store }) => {
    const bad = await plugin.onPanelInvoke("anywhere.save", { port: 70000, lanEnabled: true, autoStart: false });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /端口/);

    const badType = await plugin.onPanelInvoke("anywhere.save", { port: 8080, lanEnabled: "yes", autoStart: false });
    assert.equal(badType.ok, false);

    const saved = await plugin.onPanelInvoke("anywhere.save", { port: 8080, lanEnabled: false, autoStart: true });
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.settings, { port: 8080, lanEnabled: false, autoStart: true });
    assert.deepEqual(store, { port: 8080, lanEnabled: false, autoStart: true });
    assert.equal(saved.needsRestart, false, "未运行时无需重启");

    // 启动后监听范围按设置走：lanEnabled=false → 127.0.0.1，且没有手机地址
    await plugin.onPanelInvoke("anywhere.control", { action: "start", sessionId: "session-P" });
    await waitUntil(async () => {
      const snap = await plugin.onPanelInvoke("anywhere.snapshot");
      return snap.state?.running === true;
    }, 8000, "服务启动（仅本机）");
    const running = await plugin.onPanelInvoke("anywhere.snapshot");
    assert.equal(running.state.bindHost, "127.0.0.1");
    assert.equal(running.state.port, 8080);
    assert.equal(running.state.lanUrl, null);
    assert.equal(running.state.qrSvg, null, "仅本机模式不生成手机二维码");

    // 运行中改端口 → 需要重启
    const changed = await plugin.onPanelInvoke("anywhere.save", { port: 9090, lanEnabled: false, autoStart: true });
    assert.equal(changed.ok, true);
    assert.equal(changed.needsRestart, true);

    // 「重启」应用新端口
    await plugin.onPanelInvoke("anywhere.control", { action: "restart" });
    await waitUntil(async () => {
      const snap = await plugin.onPanelInvoke("anywhere.snapshot");
      return snap.state?.running === true && snap.state.port === 9090;
    }, 8000, "重启后使用新端口");
    await session.run("anywhere", "stop");
  });
});

test("autoStart 开启后，session_start 即启动（无需命令）", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-anywhere-auto-"));
  process.env.PI_DESKTOP_DATA_DIR = root;
  const dir = join(root, "plugins", "data", "local.pi-anywhere");
  await mkdir(dir, { recursive: true });
  // 扩展读的是插件数据目录里的 settings.json
  await writeFile(join(dir, "settings.json"), JSON.stringify({ port: 0, lanEnabled: true, autoStart: true }), "utf8");
  const half = loadPluginHalf({ dataPath: dir, settings: { port: 0, lanEnabled: true, autoStart: true } });
  const mount = await loadExtension();
  const session = makeSession("session-auto");
  mount(session.pi);
  try {
    await session.emit("session_start", { type: "session_start", reason: "startup" });
    await waitUntil(async () => {
      const snap = await half.plugin.onPanelInvoke("anywhere.snapshot");
      return snap.state?.running === true;
    }, 8000, "自动启动");
    const snap = await half.plugin.onPanelInvoke("anywhere.snapshot");
    assert.equal(snap.state.boundSessionId, "session-auto");
    await session.run("anywhere", "stop");
  } finally {
    await session.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
    delete globalThis.pi;
    await rm(dir, { recursive: true, force: true });
  }
});

test("控制文件过期不执行；重复 seq 不重复执行", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-anywhere-ctl-"));
  process.env.PI_DESKTOP_DATA_DIR = root;
  const dir = join(root, "plugins", "data", "local.pi-anywhere");
  await mkdir(dir, { recursive: true });
  const half = loadPluginHalf({ dataPath: dir });
  const mount = await loadExtension();
  const session = makeSession("session-ctl");
  mount(session.pi);
  try {
    await session.emit("session_start", { type: "session_start", reason: "startup" });

    // 过期请求（40 秒前）：即使序号更大也不应执行
    await writeFile(
      join(dir, "panel-control.json"),
      JSON.stringify({ seq: Date.now(), action: "start", sessionId: "session-ctl", requestedAt: Date.now() - 40_000 }),
      "utf8",
    );
    await new Promise((r) => setTimeout(r, 2500));
    let snap = await half.plugin.onPanelInvoke("anywhere.snapshot");
    assert.equal(snap.state?.running ?? false, false, "过期请求不应启动服务");

    // 新鲜请求：执行一次
    await writeFile(
      join(dir, "panel-control.json"),
      JSON.stringify({ seq: Date.now(), action: "start", sessionId: "session-ctl", requestedAt: Date.now() }),
      "utf8",
    );
    await waitUntil(async () => {
      const current = await half.plugin.onPanelInvoke("anywhere.snapshot");
      return current.state?.running === true;
    }, 8000, "新鲜请求启动");

    // 同一 seq 再写一遍：不应改变什么
    const control = JSON.parse(await readFile(join(dir, "panel-control.json"), "utf8"));
    await writeFile(join(dir, "panel-control.json"), JSON.stringify({ ...control, action: "stop" }), "utf8");
    await new Promise((r) => setTimeout(r, 2500));
    snap = await half.plugin.onPanelInvoke("anywhere.snapshot");
    assert.equal(snap.state?.running, true, "相同 seq 的控制请求不应再次执行");
    await session.run("anywhere", "stop");
  } finally {
    await session.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
    delete globalThis.pi;
    await rm(root, { recursive: true, force: true });
  }
});

test("没有可用会话时给出明确提示，而不是静默失败", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-anywhere-nosession-"));
  process.env.PI_DESKTOP_DATA_DIR = root;
  const dir = join(root, "plugins", "data", "local.pi-anywhere");
  await mkdir(dir, { recursive: true });
  const half = loadPluginHalf({ dataPath: dir, activeSessionId: null });
  const mount = await loadExtension();
  // 只加载扩展，不触发 session_start → 没有任何会话句柄
  mount(makeSession("session-ghost").pi);
  try {
    await half.plugin.onPanelInvoke("anywhere.control", { action: "start" });
    await waitUntil(async () => {
      const snap = await half.plugin.onPanelInvoke("anywhere.snapshot");
      return typeof snap.state?.error === "string" && snap.state.error.length > 0;
    }, 6000, "错误提示");
    const snap = await half.plugin.onPanelInvoke("anywhere.snapshot");
    assert.match(snap.state.error, /会话/);
    assert.equal(snap.state.running, false);
  } finally {
    delete globalThis.pi;
    await rm(root, { recursive: true, force: true });
  }
});
