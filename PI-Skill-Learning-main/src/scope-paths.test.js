"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const scopePaths = require("./scope-paths.js");

// 复用同一份示例技能，避免多处正文漂移。
function loadSample() {
  const src = fs.readFileSync(path.join(__dirname, "skill-repair.test.js"), "utf8");
  const m = src.match(/const SAMPLE = `([\s\S]*?)`;\n/);
  if (!m) throw new Error("sample fixture not found");
  return m[1].replace(/\\`/g, "`").replace(/\\\\/g, "\\");
}

const SAMPLE = loadSample();

function makeProject(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-scope-"));
  const project = path.join(home, "proj");
  const projectSkills = path.join(project, ".agents", "skills");
  const subdir = path.join(project, "src", "nested");
  fs.mkdirSync(subdir, { recursive: true });
  fs.mkdirSync(projectSkills, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, project, projectSkills, subdir };
}

test("findProjectRoot 从子目录向上找到项目根，且不越过 home", (t) => {
  const env = makeProject(t);
  const found = scopePaths.findProjectRoot(env.subdir, { home: env.home });
  assert.equal(scopePaths.samePath(found, env.project), true, `expected ${env.project}, got ${found}`);
  // home 自己的 .agents/skills 是全局根，不能被当作项目根
  fs.mkdirSync(path.join(env.home, ".agents", "skills"), { recursive: true });
  fs.mkdirSync(path.join(env.home, "plain", "dir"), { recursive: true });
  const noProject = path.join(env.home, "plain", "dir");
  assert.equal(scopePaths.samePath(scopePaths.findProjectRoot(noProject, { home: env.home }), noProject), true);
  // .git 也算项目根
  const gitProject = path.join(env.home, "repo");
  fs.mkdirSync(path.join(gitProject, ".git"), { recursive: true });
  fs.mkdirSync(path.join(gitProject, "a", "b"), { recursive: true });
  assert.equal(scopePaths.findProjectRoot(path.join(gitProject, "a", "b"), { home: env.home }), scopePaths.normalizePath(gitProject));
});

test("rootFromSkillFile 只认 <root>/<name>/SKILL.md", () => {
  const root = scopePaths.rootFromSkillFile("/proj/.agents/skills/demo/SKILL.md", "demo");
  assert.equal(scopePaths.samePath(root, "/proj/.agents/skills"), true);
  assert.equal(scopePaths.rootFromSkillFile("/proj/.agents/skills/demo/SKILL.md", "other"), "");
  assert.equal(scopePaths.rootFromSkillFile("/proj/.agents/skills/demo/references/env.md", "demo"), "");
});

test("resolveSkillRoot 按 已加载文件 → 项目根 → 配置根 → 全局根 解析", (t) => {
  const env = makeProject(t);
  const globalRoot = path.join(env.home, ".agents", "skills");
  const projectSkill = path.join(env.projectSkills, "demo");
  fs.mkdirSync(projectSkill, { recursive: true });
  fs.writeFileSync(path.join(projectSkill, "SKILL.md"), SAMPLE, "utf8");

  const auto = scopePaths.resolveSkillRoot({
    name: "demo",
    projectSkillsRoot: env.projectSkills,
    configRoot: globalRoot,
    globalRoot,
    scope: "auto",
  });
  assert.equal(scopePaths.samePath(auto.root, env.projectSkills), true);
  assert.equal(auto.scope, "project");
  assert.equal(auto.source, "project-root");

  // 显式 scope=global 时不看项目副本
  const forced = scopePaths.resolveSkillRoot({
    name: "demo",
    projectSkillsRoot: env.projectSkills,
    configRoot: globalRoot,
    globalRoot,
    scope: "global",
  });
  assert.equal(scopePaths.samePath(forced.root, globalRoot), true);

  // 哪里都不存在时退回配置 root（用于 create）
  const missing = scopePaths.resolveSkillRoot({
    name: "brand-new",
    projectSkillsRoot: env.projectSkills,
    configRoot: globalRoot,
    globalRoot,
    scope: "auto",
  });
  assert.equal(scopePaths.samePath(missing.root, globalRoot), true);
  assert.equal(missing.source, "config-fallback");
});

/** 假宿主：使用临时 home 与临时项目，不接触真实技能库。 */
function makeHost(t) {
  const env = makeProject(t);
  const realHome = os.homedir;
  os.homedir = () => env.home;
  t.after(() => {
    os.homedir = realHome;
  });
  for (const id of ["./extension.js", "./skill-store.js", "./skill-audit.js", "./review-prompt.js", "./review-apply.js", "./scope-paths.js"]) {
    try {
      delete require.cache[require.resolve(id)];
    } catch {
      /* ignore */
    }
  }
  const store = require("./skill-store.js");
  const extension = require("./extension.js");
  const globalRoot = store.learnedRoot({ scope: "global" });
  store.saveConfig(globalRoot, { scope: "project", reviewAfterToolCalls: 10, minReviewIntervalSec: 1 });

  const cwd = env.subdir;
  const handlers = new Map();
  let tool;
  const ctx = { cwd };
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
  async function emit(name, event) {
    for (const fn of handlers.get(name) || []) await fn(event, ctx);
  }
  async function toolCall(toolName, id, input, result, isError = false) {
    await emit("tool_call", { toolName, toolCallId: id, input });
    await emit("tool_execution_end", { toolName, toolCallId: id, input, result, isError });
  }
  const payload = (res) => JSON.parse(res.content[0].text);
  const projectSkillFile = path.join(env.projectSkills, "deploy-staging", "SKILL.md");
  return { env, store, emit, toolCall, payload, tool: () => tool, projectSkillFile, globalRoot };
}

test("子目录会话里 patch 项目技能：未托管返回 NOT_MANAGED + adopt 下一步，再 adopt 后可改", async (t) => {
  const host = makeHost(t);
  fs.mkdirSync(path.dirname(host.projectSkillFile), { recursive: true });
  fs.writeFileSync(host.projectSkillFile, SAMPLE, "utf8");
  const before = host.store.fileDigest(host.projectSkillFile);
  const globalSkill = path.join(host.globalRoot, "deploy-staging", "SKILL.md");
  fs.mkdirSync(path.dirname(globalSkill), { recursive: true });
  fs.writeFileSync(globalSkill, SAMPLE, "utf8");
  const globalBefore = host.store.fileDigest(globalSkill);

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Read", "r1", { path: host.projectSkillFile }, { content: [{ type: "text", text: SAMPLE }] });

  const notManaged = host.payload(
    await host.tool().execute("p1", {
      action: "patch",
      name: "deploy-staging",
      old_string: "HTTP 200",
      new_string: "HTTP 204",
    }),
  );
  assert.equal(notManaged.ok, false);
  assert.equal(notManaged.code, "NOT_MANAGED");
  assert.equal(notManaged.scope, "project");
  assert.equal(notManaged.next.action, "adopt");
  assert.ok(notManaged.next.expected_hash, "NOT_MANAGED 必须带上 adopt 需要的摘要");
  assert.equal(host.store.fileDigest(host.projectSkillFile), before, "未托管时不能改正文");

  const adopted = host.payload(
    await host.tool().execute("a1", { action: "adopt", name: "deploy-staging", reason: "接管项目技能" }),
  );
  assert.equal(adopted.ok, true, adopted.error);
  assert.equal(adopted.adopted, true);

  const patched = host.payload(
    await host.tool().execute("p2", {
      action: "patch",
      name: "deploy-staging",
      old_string: "HTTP 200",
      new_string: "HTTP 204",
      reason: "新端点返回 204",
    }),
  );
  assert.equal(patched.ok, true, patched.error);
  assert.match(fs.readFileSync(host.projectSkillFile, "utf8"), /HTTP 204/);
  assert.equal(host.store.fileDigest(globalSkill), globalBefore, "同名全局技能必须原封不动");
});

test("patch 带 adopt: true 时一次调用完成接管与修改", async (t) => {
  const host = makeHost(t);
  fs.mkdirSync(path.dirname(host.projectSkillFile), { recursive: true });
  fs.writeFileSync(host.projectSkillFile, SAMPLE, "utf8");

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Read", "r1", { path: host.projectSkillFile }, { content: [{ type: "text", text: SAMPLE }] });

  const res = host.payload(
    await host.tool().execute("p1", {
      action: "patch",
      name: "deploy-staging",
      old_string: "HTTP 200",
      new_string: "HTTP 204",
      adopt: true,
      reason: "adopt + patch",
    }),
  );
  assert.equal(res.ok, true, res.error);
  assert.match(fs.readFileSync(host.projectSkillFile, "utf8"), /HTTP 204/);
});

test("scope=global 但只读过项目副本时返回 READ_BEFORE_WRITE 并给出两个路径", async (t) => {
  const host = makeHost(t);
  fs.mkdirSync(path.dirname(host.projectSkillFile), { recursive: true });
  fs.writeFileSync(host.projectSkillFile, SAMPLE, "utf8");
  const globalSkill = path.join(host.globalRoot, "deploy-staging", "SKILL.md");
  fs.mkdirSync(path.dirname(globalSkill), { recursive: true });
  fs.writeFileSync(globalSkill, SAMPLE, "utf8");
  const globalBefore = host.store.fileDigest(globalSkill);

  await host.emit("before_agent_start", { systemPrompt: "base prompt" });
  await host.toolCall("Read", "r1", { path: host.projectSkillFile }, { content: [{ type: "text", text: SAMPLE }] });

  const res = host.payload(
    await host.tool().execute("p1", {
      action: "patch",
      name: "deploy-staging",
      old_string: "HTTP 200",
      new_string: "HTTP 204",
      scope: "global",
    }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, "READ_BEFORE_WRITE");
  assert.match(res.error, /read-before-write/);
  assert.ok(res.loadedPath && res.targetFile, "错误里要同时给出加载路径与目标文件");
  assert.ok(res.next && res.next.hint, "错误里要给出下一步动作");
  assert.equal(host.store.fileDigest(globalSkill), globalBefore);
});
