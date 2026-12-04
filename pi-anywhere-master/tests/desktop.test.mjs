/**
 * PI-Desktop 适配的集成验证。
 *
 * 加载方式照搬宿主 packages/agent-runtime/src/extensions/loader.ts：
 *   createJiti(..., { moduleCache:false, tryNative:false, virtualModules }) + jiti.import(entry, {default:true})
 * 这样验证的是「打包产物能被宿主取出并执行」，而不是直接 import 源码。
 *
 * 假 pi / 假 ctx 的形态取自 runner.ts 的 createApi/createContext 与
 * createCommandContext：事件回调第二参是 ctx，命令 ctx 额外有 newSession/sendUserMessage，
 * sessionManager 的读接口为空。
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, "..", "dist-desktop", "index.mjs");

async function loadLikeHost() {
  const { createJiti } = await import("jiti/static");
  const jiti = createJiti(import.meta.url, { moduleCache: false, tryNative: false, virtualModules: {} });
  const loaded = await jiti.import(entry, { default: true });
  return loaded;
}

/** 一个会话：假 ctx + 记录事件与命令注册的假 pi */
function makeSession(sessionId, { idle = true } = {}) {
  const handlers = new Map();
  const commands = new Map();
  const sent = [];
  const statuses = [];
  const notices = [];
  const prompts = [];
  let abortCount = 0;
  let compactCount = 0;
  const state = { idle };

  const ctx = {
    ui: {
      notify: (text, kind) => notices.push({ text, kind }),
      confirm: async () => true,
      select: async (title, options) => {
        prompts.push({ title, options });
        return options.includes("完成") ? "完成" : undefined;
      },
      input: async () => undefined,
      setStatus: (key, text) => statuses.push({ key, text }),
      setWorkingMessage: () => {},
    },
    cwd: "C:/work/project",
    sessionManager: {
      getEntries: () => [],
      getBranch: () => [],
      getLeafId: () => null,
      getSessionFile: () => undefined,
      getSessionId: () => sessionId,
      getCwd: () => "C:/work/project",
    },
    modelRegistry: {},
    model: { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
    isIdle: () => state.idle,
    abort: () => {
      abortCount += 1;
      state.idle = true;
    },
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 1200, contextWindow: 200000, percent: 1 }),
    compact: () => {
      compactCount += 1;
    },
    getSystemPrompt: () => "",
    waitForIdle: async () => {},
    newSession: async () => ({ cancelled: false }),
    sendUserMessage: (content) => sent.push(content),
  };

  const pi = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    registerTool: () => {},
    sendUserMessage: (content) => sent.push(content),
  };

  return {
    sessionId,
    pi,
    ctx,
    state,
    sent,
    statuses,
    notices,
    prompts,
    get abortCount() {
      return abortCount;
    },
    get compactCount() {
      return compactCount;
    },
    emit: async (event, payload) => {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    },
    has: (event) => (handlers.get(event)?.length ?? 0) > 0,
    run: (name, args) => commands.get(name)?.handler(args, ctx),
  };
}

function connect(url) {
  const ws = new WebSocket(url);
  const messages = [];
  return new Promise((resolveWs, reject) => {
    ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
    ws.on("open", () =>
      resolveWs({
        ws,
        messages,
        send: (payload) => ws.send(JSON.stringify(payload)),
        /** 等到满足条件的消息出现 */
        waitFor: (predicate, timeoutMs = 4000) =>
          new Promise((resolveMsg, rejectMsg) => {
            const startedAt = Date.now();
            const timer = setInterval(() => {
              const found = messages.find(predicate);
              if (found) {
                clearInterval(timer);
                resolveMsg(found);
              } else if (Date.now() - startedAt > timeoutMs) {
                clearInterval(timer);
                rejectMsg(new Error(`timed out waiting for message; got ${JSON.stringify(messages)}`));
              }
            }, 20);
          }),
        close: () => ws.close(),
      }),
    );
    ws.on("error", reject);
  });
}

async function withService(fn) {
  const mount = await loadLikeHost();
  const session = makeSession("session-A");
  mount(session.pi);
  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await session.run("anywhere", "");

  const status = session.statuses.at(-1);
  assert.ok(status?.text?.startsWith("📱 pi-anywhere：http://"), `状态行应显示访问地址，实际 ${JSON.stringify(status)}`);
  const url = status.text.replace("📱 pi-anywhere：", "");
  assert.match(url, /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/\?token=[0-9a-f]{24}$/);

  try {
    await fn({ session, url, mount });
  } finally {
    await session.run("anywhere", "stop");
    await session.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  }
}

test("打包产物可被宿主 loader 取到并注册 /anywhere 命令与事件", async () => {
  const factory = await loadLikeHost();
  assert.equal(typeof factory, "function");

  const session = makeSession("session-load");
  factory(session.pi);
  assert.ok(session.has("session_start"));
  assert.ok(session.has("session_shutdown"));
  assert.ok(session.has("context"));
  assert.ok(session.has("message_start"));
  assert.ok(session.has("message_end"));
  assert.ok(session.has("tool_call"));
  assert.ok(session.has("tool_result"));
  assert.ok(session.has("tool_execution_end"));
  assert.ok(session.has("agent_settled"));
});

test("/anywhere 启动服务：手机端收到 init（能力开关 + 会话模型 + 说明），token 不符拒绝连接", async () => {
  await withService(async ({ url }) => {
    const client = await connect(url.replace(/^http:/, "ws:"));
    const init = await client.waitFor((m) => m.type === "init");
    assert.equal(init.capabilities.modelSwitch, false);
    assert.equal(init.capabilities.images, false);
    assert.equal(init.capabilities.tree, false);
    assert.equal(init.capabilities.publicUrl, false);
    assert.equal(init.model, "Claude Sonnet 4");
    assert.deepEqual(init.history, []);
    assert.match(init.notice, /PI-Desktop 版/);
    client.close();

    const bad = new WebSocket(url.replace(/^http:/, "ws:").replace(/token=[0-9a-f]+/, "token=deadbeef"));
    const failure = await new Promise((resolveFailure) => {
      bad.on("unexpected-response", (_req, res) => resolveFailure(res.statusCode));
      bad.on("error", () => resolveFailure("error"));
    });
    assert.equal(failure, 401);
  });
});

test("/connect 二维码页带 token 才返回，且包含扫码用的网址", async () => {
  await withService(async ({ url }) => {
    const base = url.split("/?")[0];
    const token = new URL(url).searchParams.get("token");
    const page = await fetch(`${base}/connect?token=${token}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<svg[\s\S]*<\/svg>/);
    assert.ok(html.includes(url), "连接页应包含手机访问地址");

    const denied = await fetch(`${base}/connect?token=nope`);
    assert.equal(denied.status, 401);
  });
});

test("手机发消息经 sendUserMessage 进入会话；中止调用 ctx.abort", async () => {
  await withService(async ({ session, url }) => {
    const client = await connect(url.replace(/^http:/, "ws:"));
    await client.waitFor((m) => m.type === "init");

    client.send({ type: "send_message", text: "看一下构建日志" });
    const deadline = Date.now() + 3000;
    while (session.sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(session.sent, ["看一下构建日志"]);

    // 带图片的消息：文本照发，图片被忽略（PI-Desktop 不支持）
    client.send({ type: "send_message", text: "带图", images: [{ data: "AAAA", mimeType: "image/png" }] });
    while (session.sent.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(session.sent[1], "带图");

    session.state.idle = false;
    client.send({ type: "abort" });
    await client.waitFor((m) => m.type === "message_append" && /已请求中止/.test(m.message?.text ?? ""));
    assert.equal(session.abortCount, 1);
    client.close();
  });
});

test("会话事件按绑定转发：user/assistant/tool 事件与 context 快照构成手机端历史", async () => {
  await withService(async ({ session, url }) => {
    const client = await connect(url.replace(/^http:/, "ws:"));
    await client.waitFor((m) => m.type === "init");

    await session.emit("agent_start", { type: "agent_start" });
    await client.waitFor((m) => m.type === "status" && m.status === "thinking");

    await session.emit("message_start", { type: "message_start", message: { role: "user", content: "跑一下测试" } });
    const userBubble = await client.waitFor((m) => m.type === "message_append" && m.message?.role === "user");
    assert.equal(userBubble.message.text, "跑一下测试");

    await session.emit("message_start", { type: "message_start", message: { role: "assistant", content: [] } });
    const assistant = await client.waitFor((m) => m.type === "message_append" && m.message?.role === "assistant");
    await session.emit("message_update", {
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "正在运行" }] },
    });
    await client.waitFor((m) => m.type === "message_update" && m.text === "正在运行");
    await session.emit("message_end", {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "测试通过" }],
        usage: { cost: { total: 0.02 } },
      },
    });
    const end = await client.waitFor((m) => m.type === "message_end");
    assert.equal(end.id, assistant.message.id);
    assert.equal(end.text, "测试通过");
    const cost = await client.waitFor((m) => m.type === "session_cost");
    assert.equal(cost.cost, 0.02);

    await session.emit("tool_call", { type: "tool_call", toolCallId: "t1", toolName: "Bash", input: { command: "npm test" } });
    await client.waitFor((m) => m.type === "tool_call" && m.toolCallId === "t1");
    await session.emit("tool_result", {
      type: "tool_result",
      toolCallId: "t1",
      toolName: "Bash",
      content: [{ type: "text", text: "ok" }],
      isError: false,
    });
    const toolResult = await client.waitFor((m) => m.type === "tool_result" && m.toolCallId === "t1");
    assert.equal(toolResult.result, "ok");

    // 只发 tool_execution_end（被拦截的调用）：兜底补一条 tool_result
    await session.emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "t2", toolName: "Edit", isError: true });
    const fallback = await client.waitFor((m) => m.type === "tool_result" && m.toolCallId === "t2");
    assert.equal(fallback.isError, true);

    // context 事件给出完整消息列表 → 新连接拿到的历史应来自快照
    await session.emit("agent_settled", { type: "agent_settled" });
    await session.emit("context", {
      type: "context",
      messages: [
        { role: "user", content: "跑一下测试" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "测试通过" },
            { type: "toolCall", id: "t1", name: "Bash", arguments: { command: "npm test" } },
          ],
        },
        { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "ok" }], isError: false },
      ],
    });

    const second = await connect(url.replace(/^http:/, "ws:"));
    const init = await second.waitFor((m) => m.type === "init");
    assert.equal(init.history.length, 2, JSON.stringify(init.history));
    assert.equal(init.history[0].text, "跑一下测试");
    assert.equal(init.history[1].text, "测试通过");
    assert.equal(init.history[1].toolCalls[0].result, "ok");
    second.close();
    client.close();
  });
});

test("未绑定会话的事件不广播，也不会串到手机上", async () => {
  await withService(async ({ url, mount }) => {
    const client = await connect(url.replace(/^http:/, "ws:"));
    await client.waitFor((m) => m.type === "init");

    const other = makeSession("session-B");
    mount(other.pi);
    await other.emit("session_start", { type: "session_start", reason: "startup" });
    await other.emit("message_start", { type: "message_start", message: { role: "user", content: "别的会话" } });

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      client.messages.filter((m) => m.type === "message_append").length,
      0,
      "未绑定会话的消息不应出现在手机端",
    );
    client.close();
  });
});

test("runtime 重建（session_shutdown → session_start）后服务保持，换绑会话时推送新 init", async () => {
  await withService(async ({ session, url, mount }) => {
    const client = await connect(url.replace(/^http:/, "ws:"));
    await client.waitFor((m) => m.type === "init");

    // PI-Desktop 在换模型/改配置时会以 reason:"quit" 销毁 runtime：服务不能因此停掉
    await session.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
    const reassembled = makeSession("session-A");
    mount(reassembled.pi);
    await reassembled.emit("session_start", { type: "session_start", reason: "startup" });
    const reinit = await client.waitFor((m) => m.type === "init", 2000);
    assert.equal(reinit.model, "Claude Sonnet 4");

    // 手机发消息应走重建后的句柄
    client.send({ type: "send_message", text: "重建后继续" });
    const deadline = Date.now() + 3000;
    while (reassembled.sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(reassembled.sent, ["重建后继续"]);

    // 另一个会话执行 /anywhere：换绑并推送新会话的 init，端口/token 不变
    const other = makeSession("session-C");
    mount(other.pi);
    await other.emit("session_start", { type: "session_start", reason: "startup" });
    await other.run("anywhere", "");
    const rebound = await client.waitFor((m) => m.type === "init" && m.history?.length === 0, 3000);
    assert.equal(rebound.model, "Claude Sonnet 4");
    client.send({ type: "send_message", text: "现在发给 C" });
    const deadline2 = Date.now() + 3000;
    while (other.sent.length === 0 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(other.sent, ["现在发给 C"]);
    assert.deepEqual(reassembled.sent, ["重建后继续"], "换绑后旧会话不应再收到手机消息");
    client.close();
  });
});

test("不支持的操作回明确错误：切模型/思考等级/会话树/新会话", async () => {
  await withService(async ({ url }) => {
    const client = await connect(url.replace(/^http:/, "ws:"));
    await client.waitFor((m) => m.type === "init");

    client.send({ type: "switch_model", provider: "openai", modelId: "gpt-5" });
    const modelResult = await client.waitFor((m) => m.type === "model_switch_result");
    assert.equal(modelResult.ok, false);
    assert.match(modelResult.error, /暂不支持/);

    client.send({ type: "switch_thinking_level", level: "high" });
    const thinkingResult = await client.waitFor((m) => m.type === "thinking_level_switch_result");
    assert.equal(thinkingResult.ok, false);

    client.send({ type: "new_session" });
    const newSessionResult = await client.waitFor((m) => m.type === "new_session_result");
    assert.equal(newSessionResult.ok, false);

    client.send({ type: "get_tree" });
    const tree = await client.waitFor((m) => m.type === "tree");
    assert.deepEqual(tree.nodes, []);
    client.close();
  });
});

test("压缩：空闲时请求 ctx.compact，思考中返回拒绝", async () => {
  await withService(async ({ session, url }) => {
    const client = await connect(url.replace(/^http:/, "ws:"));
    await client.waitFor((m) => m.type === "init");

    client.send({ type: "compact" });
    const ok = await client.waitFor((m) => m.type === "compact_result");
    assert.equal(ok.ok, true);
    assert.equal(session.compactCount, 1);

    session.state.idle = false;
    client.send({ type: "compact" });
    const denied = await client.waitFor((m) => m.type === "compact_result" && m.ok === false);
    assert.match(denied.error, /正在思考中/);
    client.close();
  });
});

test("/anywhere stop 后服务关闭、状态行清空", async () => {
  const factory = await loadLikeHost();
  const session = makeSession("session-stop");
  factory(session.pi);
  await session.emit("session_start", { type: "session_start", reason: "startup" });
  await session.run("anywhere", "");
  const url = session.statuses.at(-1).text.replace("📱 pi-anywhere：", "");
  const client = await connect(url.replace(/^http:/, "ws:"));
  await client.waitFor((m) => m.type === "init");

  await session.run("anywhere", "stop");
  assert.equal(session.statuses.at(-1).text, undefined);
  await assert.rejects(fetch(url.replace(/\/\?.*$/, "/")));
  client.close();

  await session.run("anywhere", "status");
  assert.match(session.notices.at(-1).text, /未启动/);
});
