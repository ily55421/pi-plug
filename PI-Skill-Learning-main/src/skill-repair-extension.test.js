"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

// 复用同一份示例技能，避免两处正文漂移。
function loadSample() {
  const src = fs.readFileSync(path.join(__dirname, "skill-repair.test.js"), "utf8");
  const m = src.match(/const SAMPLE = `([\s\S]*?)`;\n/);
  if (!m) throw new Error("sample fixture not found");
  return m[1].replace(/\\`/g, "`").replace(/\\\\/g, "\\");
}

const SAMPLE = loadSample();

/**
 * 假宿主：注册真实的 extension 与 store，使用临时 home，不接触真实技能库。
 * 每个用例重新加载模块，隔离 turn 状态与复盘冷却。
 */
function makeHost(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-learning-ext-"));
  const realHome = os.homedir;
  os.homedir = () => home;
  t.after(() => {
    os.homedir = realHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  for (const id of ["./extension.js", "./skill-store.js", "./skill-audit.js", "./review-prompt.js", "./review-apply.js"]) {
    try {
      delete require.cache[require.resolve(id)];
    } catch {
      /* ignore */
    }
  }
  const store = require("./skill-store.js");
  const extension = require("./extension.js");

  const handlers = new Map();
  let tool;
  const cwd = path.join(home, "workspace");
  fs.mkdirSync(cwd, { recursive: true });
  extension({
    registerTool(def) {
      tool = def;
    },
    registerCommand() {},
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
  });

  const ctx = { cwd };
  async function emit(name, event) {
    for (const fn of handlers.get(name) || []) await fn(event, ctx);
  }
  async function toolCall(toolName, id, input, result, isError = false) {
    await emit("tool_call", { toolName, toolCallId: id, input });
    await emit("tool_execution_end", { toolName, toolCallId: id, input, result, isError });
  }
  /**
   * 真实 PI-Desktop 形状：参数只在 tool_call 上，tool_execution_end 只带 result/isError
   * （runtime.ts 原样转发 pi-agent-core 的 tool_execution_end，ADR 0279 §3）。
   */
  async function toolCallRealHost(toolName, id, input, result, isError = false) {
    await emit("tool_call", { type: "tool_call", toolName, toolCallId: id, input });
    await emit("tool_execution_end", {
      type: "tool_execution_end",
      toolName,
      toolCallId: id,
      result,
      isError,
    });
  }
  return { home, cwd, store, emit, toolCall, toolCallRealHost, tool: () => tool };
}

function queuedJobs(store, root) {
  const qdir = store.queueDir(root);
  if (!fs.existsSync(qdir)) return [];
  return fs
    .readdirSync(qdir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(qdir, f), "utf8")));
}

function textPayload(result) {
  return JSON.parse(result.content[0].text);
}

test("加载技能后即可 patch，不需要额外 Read", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Skill", "s1", { id: "deploy-staging" }, { content: [{ type: "text", text: SAMPLE }] });

  const res = await host.tool().execute("p1", {
    action: "patch",
    name: "deploy-staging",
    old_string: "HTTP 200",
    new_string: "HTTP 204",
    reason: "staging endpoint now returns 204",
  });
  const payload = textPayload(res);
  assert.equal(payload.ok, true, payload.error);
  assert.match(host.store.readSkill(root, "deploy-staging"), /HTTP 204/);
});

test("短回合的环境纠错会入队定向修复任务并保留失败证据", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.saveConfig(root, { reviewAfterToolCalls: 10, minReviewIntervalSec: 1 });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Skill", "s1", { id: "deploy-staging" }, { content: [{ type: "text", text: SAMPLE }] });
  await host.toolCall(
    "Bash",
    "b1",
    { command: "Get-Item E:\\old-repo\\config.json" },
    { content: [{ type: "text", text: "ENOENT: no such file or directory E:\\old-repo\\config.json" }] },
    true,
  );
  await host.emit("agent_end", { messages: [] });

  const jobs = queuedJobs(host.store, root);
  assert.equal(jobs.length, 1, "低于 minToolCalls 的纠错回合也必须入队");
  const job = jobs[0];
  assert.equal(job.reviewMode, "repair");
  assert.deepEqual(
    job.repairTargets.map((x) => x.name),
    ["deploy-staging"],
  );
  assert.equal(job.repairTargets[0].digest, host.store.fileDigest(job.repairTargets[0].path));
  assert.ok(job.driftHints.length >= 1);
  assert.match(JSON.stringify(job.driftHints), /ENOENT/);
  assert.ok(
    job.evidence.some((e) => e.tool === "Bash" && e.ok === false),
    "失败的工具结果必须进入证据",
  );
  assert.ok(
    job.auditFindings[0].findings.some((f) => f.code === "stale-path"),
    "修复任务应带上确定性审计结果",
  );
});

test("已在本轮修过的技能不会再入队修复任务", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.saveConfig(root, { reviewAfterToolCalls: 10, minReviewIntervalSec: 1 });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Skill", "s1", { id: "deploy-staging" }, { content: [{ type: "text", text: SAMPLE }] });
  await host.toolCall(
    "Bash",
    "b1",
    { command: "Get-Item E:\\old-repo\\config.json" },
    { content: [{ type: "text", text: "ENOENT: no such file or directory E:\\old-repo\\config.json" }] },
    true,
  );
  const res = await host.tool().execute("p1", {
    action: "patch",
    name: "deploy-staging",
    old_string: "HTTP 200",
    new_string: "HTTP 204",
  });
  assert.equal(textPayload(res).ok, true);
  await host.emit("agent_end", { messages: [] });

  assert.equal(queuedJobs(host.store, root).length, 0);
  const log = fs.readFileSync(path.join(host.store.metaDir(root), "enqueue.log"), "utf8");
  assert.match(log, /repair-already-handled/);
});

test("审计动作只读，返回问题清单但不写文件", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const file = path.join(root, "deploy-staging", "SKILL.md");
  const before = host.store.fileDigest(file);

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  const res = await host.tool().execute("a1", { action: "audit", name: "deploy-staging" });
  const report = textPayload(res);
  assert.equal(report.skills, 1);
  assert.ok(report.entries[0].findings.some((f) => f.code === "stale-path"));
  assert.equal(host.store.fileDigest(file), before);
});

test("读取 SKILL.md 后即可 patch，并登记实际文件", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  const created = host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Read", "r1", { path: created.path }, { content: [{ type: "text", text: SAMPLE }] });

  const res = await host.tool().execute("p1", {
    action: "patch",
    name: "deploy-staging",
    old_string: "HTTP 200",
    new_string: "HTTP 204",
    reason: "staging endpoint returns 204",
  });
  const payload = textPayload(res);
  assert.equal(payload.ok, true, payload.error);
  assert.match(host.store.readSkill(root, "deploy-staging"), /HTTP 204/);
});

test("只读审计不会挡住后续的定向修复入队", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.saveConfig(root, { reviewAfterToolCalls: 10, minReviewIntervalSec: 1 });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Skill", "s1", { id: "deploy-staging" }, { content: [{ type: "text", text: SAMPLE }] });
  const audit = textPayload(await host.tool().execute("a1", { action: "audit", name: "deploy-staging" }));
  assert.equal(audit.skills, 1);
  await host.toolCall(
    "Bash",
    "b1",
    { command: "Get-Item E:\\old-repo\\config.json" },
    { content: [{ type: "text", text: "ENOENT: no such file or directory" }] },
    true,
  );
  await host.emit("agent_end", { messages: [] });

  const jobs = queuedJobs(host.store, root);
  assert.equal(jobs.length, 1, "审计只是读，不该让技能被当成已修好");
  assert.equal(jobs[0].reviewMode, "repair");
  assert.deepEqual(
    jobs[0].repairTargets.map((x) => x.name),
    ["deploy-staging"],
  );
});

test("失败的 patch 不会让技能被当成已修好", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.saveConfig(root, { reviewAfterToolCalls: 10, minReviewIntervalSec: 1 });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Skill", "s1", { id: "deploy-staging" }, { content: [{ type: "text", text: SAMPLE }] });
  const failed = textPayload(
    await host.tool().execute("p1", {
      action: "patch",
      name: "deploy-staging",
      old_string: "HTTP 200",
      new_string: "HTTP 204",
      expected_hash: "0000000000000000",
    }),
  );
  assert.equal(failed.ok, false);
  assert.match(failed.error, /concurrent modification/);
  await host.toolCall(
    "Bash",
    "b1",
    { command: "Get-Item E:\\old-repo\\config.json" },
    { content: [{ type: "text", text: "ENOENT: no such file or directory" }] },
    true,
  );
  await host.emit("agent_end", { messages: [] });

  const jobs = queuedJobs(host.store, root);
  assert.equal(jobs.length, 1, "写失败之后仍应交给后台修复");
  assert.equal(jobs[0].reviewMode, "repair");
  assert.match(host.store.readSkill(root, "deploy-staging"), /HTTP 200/);
});

test("同名但在另一个 scope 的技能不会借用本轮的修复证据", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.saveConfig(root, { reviewAfterToolCalls: 10, minReviewIntervalSec: 1 });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  const projectFile = path.join(host.cwd, ".agents", "skills", "deploy-staging", "SKILL.md");
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });
  fs.writeFileSync(projectFile, SAMPLE.replace("# Deploy staging", "# Deploy staging (project copy)"), "utf8");
  const projectDigest = host.store.fileDigest(projectFile);

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Read", "r1", { path: projectFile }, { content: [{ type: "text", text: "project copy" }] });
  await host.toolCall(
    "Bash",
    "b1",
    { command: "Get-Item E:\\old-repo\\config.json" },
    { content: [{ type: "text", text: "ENOENT: no such file or directory" }] },
    true,
  );
  await host.emit("agent_end", { messages: [] });

  assert.equal(queuedJobs(host.store, root).length, 0, "证据来自项目副本，不能拿去改全局同名技能");
  const log = fs.readFileSync(path.join(host.store.metaDir(root), "enqueue.log"), "utf8");
  assert.match(log, /repair-no-managed-target/);
  assert.equal(host.store.fileDigest(projectFile), projectDigest);
});

test("adopt 只登记归属，不会挡住同轮的后台修复", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.saveConfig(root, { reviewAfterToolCalls: 10, minReviewIntervalSec: 1 });
  // 用户手写的技能：没有 usage 登记，属于“未接管”
  const dir = path.join(root, "deploy-staging");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(file, SAMPLE, "utf8");

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Read", "r1", { path: file }, { content: [{ type: "text", text: SAMPLE }] });
  const adopted = textPayload(
    await host.tool().execute("ad1", { action: "adopt", name: "deploy-staging", reason: "user asked to maintain it" }),
  );
  assert.equal(adopted.adopted, true, adopted.error);
  await host.toolCall(
    "Bash",
    "b1",
    { command: "Get-Item E:\\old-repo\\config.json" },
    { content: [{ type: "text", text: "ENOENT: no such file or directory" }] },
    true,
  );
  await host.emit("agent_end", { messages: [] });

  const jobs = queuedJobs(host.store, root);
  assert.equal(jobs.length, 1, "adopt 只是登记，仍应进入修复队列");
  assert.equal(jobs[0].reviewMode, "repair");
  assert.deepEqual(
    jobs[0].repairTargets.map((x) => x.name),
    ["deploy-staging"],
  );
  const log = fs.readFileSync(path.join(host.store.metaDir(root), "enqueue.log"), "utf8");
  assert.match(log, /adopted=deploy-staging/);
});

test("读了另一个作用域的同名技能不能 patch 当前作用域的技能", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  const created = host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const globalBefore = host.store.fileDigest(created.path);
  const projectFile = path.join(host.cwd, ".agents", "skills", "deploy-staging", "SKILL.md");
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });
  fs.writeFileSync(projectFile, SAMPLE.replace("# Deploy staging", "# Deploy staging (project copy)"), "utf8");
  const projectBefore = host.store.fileDigest(projectFile);

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Read", "r1", { path: projectFile }, { content: [{ type: "text", text: "project copy" }] });
  // 显式指定 scope=global：加载的是项目副本，读前写必须拦住，全局技能不能被改写
  const scoped = await host.tool().execute("p1", {
    action: "patch",
    name: "deploy-staging",
    old_string: "HTTP 200",
    new_string: "HTTP 204",
    scope: "global",
  });
  const scopedPayload = textPayload(scoped);
  assert.equal(scopedPayload.ok, false);
  assert.equal(scopedPayload.code, "READ_BEFORE_WRITE");
  assert.match(scopedPayload.error, /read-before-write/);
  assert.equal(host.store.fileDigest(created.path), globalBefore, "全局技能不能被项目副本的加载证据改写");

  // 不给 scope 时按技能实际位置解析到项目副本；项目副本未托管，返回 NOT_MANAGED 而不是乱写
  const auto = await host.tool().execute("p2", {
    action: "patch",
    name: "deploy-staging",
    old_string: "HTTP 200",
    new_string: "HTTP 204",
  });
  const autoPayload = textPayload(auto);
  assert.equal(autoPayload.ok, false);
  assert.equal(autoPayload.code, "NOT_MANAGED");
  assert.equal(autoPayload.scope, "project");
  assert.equal(autoPayload.next.action, "adopt");
  assert.equal(host.store.fileDigest(projectFile), projectBefore);
});

test("write_file 覆盖已有支持文件必须带摘要：先 Read 登记后再写即可", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const supportPath = path.join(host.store.skillDir(root, "deploy-staging"), "references", "env.md");
  fs.mkdirSync(path.dirname(supportPath), { recursive: true });
  fs.writeFileSync(supportPath, "STAGING_HOST=old\n", "utf8");

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Skill", "s1", { id: "deploy-staging" }, { content: [{ type: "text", text: SAMPLE }] });
  const blind = textPayload(
    await host.tool().execute("w1", {
      action: "write_file",
      name: "deploy-staging",
      file_path: "references/env.md",
      content: "STAGING_HOST=blind",
    }),
  );
  assert.equal(blind.ok, false);
  assert.match(blind.error, /expected_hash is required/);
  assert.equal(fs.readFileSync(supportPath, "utf8").trim(), "STAGING_HOST=old");

  await host.toolCall("Read", "r1", { path: supportPath }, { content: [{ type: "text", text: "STAGING_HOST=old" }] });
  const ok = textPayload(
    await host.tool().execute("w2", {
      action: "write_file",
      name: "deploy-staging",
      file_path: "references/env.md",
      content: "STAGING_HOST=new",
    }),
  );
  assert.equal(ok.ok, true, ok.error);
  assert.equal(fs.readFileSync(supportPath, "utf8").trim(), "STAGING_HOST=new");
});

test("入队 job 记录创建时的 root 与 scope", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.saveConfig(root, { reviewAfterToolCalls: 10, minReviewIntervalSec: 1 });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Skill", "s1", { id: "deploy-staging" }, { content: [{ type: "text", text: SAMPLE }] });
  await host.toolCall(
    "Bash",
    "b1",
    { command: "Get-Item E:\\old-repo\\config.json" },
    { content: [{ type: "text", text: "ENOENT: no such file or directory" }] },
    true,
  );
  await host.emit("agent_end", { messages: [] });
  const jobs = queuedJobs(host.store, root);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].root, path.resolve(root));
  assert.equal(jobs[0].scope, "global");
  assert.equal(jobs[0].repairTargets[0].root, path.resolve(root));
  assert.ok(jobs[0].repairTargets[0].digest);
  assert.ok(jobs[0].repairTargets[0].path);
});

test("真实宿主：tool_execution_end 不带 input，用 tool_call 的参数登记 Read 读到的技能", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  const created = host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCallRealHost("Read", "r1", { path: created.path }, { content: [{ type: "text", text: SAMPLE }] });

  const res = await host.tool().execute("p1", {
    action: "patch",
    name: "deploy-staging",
    old_string: "HTTP 200",
    new_string: "HTTP 204",
  });
  const payload = textPayload(res);
  assert.equal(payload.ok, true, payload.error);
  assert.match(host.store.readSkill(root, "deploy-staging"), /HTTP 204/);
});

test("真实宿主：Skill 工具的参数只在 tool_call 上，加载后仍可 patch", async (t) => {
  const host = makeHost(t);
  const root = host.store.learnedRoot({ scope: "global" });
  host.store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCallRealHost("Skill", "s1", { id: "deploy-staging" }, { content: [{ type: "text", text: SAMPLE }] });

  const res = await host.tool().execute("p1", {
    action: "patch",
    name: "deploy-staging",
    old_string: "HTTP 200",
    new_string: "HTTP 204",
  });
  const payload = textPayload(res);
  assert.equal(payload.ok, true, payload.error);
  assert.match(host.store.readSkill(root, "deploy-staging"), /HTTP 204/);
});

test("真实宿主：项目里手写的技能读到后可以 adopt:true 一次完成接管与 patch", async (t) => {
  const host = makeHost(t);
  const name = "standalone-svg-smil-loop-animation";
  const file = path.join(host.cwd, ".agents", "skills", name, "SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SAMPLE, "utf8");

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCallRealHost("Read", "r1", { path: file }, { content: [{ type: "text", text: SAMPLE }] });

  const res = await host.tool().execute("p1", {
    action: "patch",
    name,
    old_string: "HTTP 200",
    new_string: "HTTP 204",
    adopt: true,
  });
  const payload = textPayload(res);
  assert.equal(payload.ok, true, payload.error);
  assert.match(fs.readFileSync(file, "utf8"), /HTTP 204/);
});
