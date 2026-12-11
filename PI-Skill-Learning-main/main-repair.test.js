"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

function loadSample() {
  const candidates = [
    path.join(__dirname, "src", "skill-repair.test.js"),
    path.join(__dirname, "skill-repair.test.js"),
  ];
  const src = candidates.find((file) => fs.existsSync(file));
  if (!src) throw new Error("sample fixture not found");
  const m = fs.readFileSync(src, "utf8").match(/const SAMPLE = `([\s\S]*?)`;\n/);
  if (!m) throw new Error("sample fixture not found");
  return m[1].replace(/\\`/g, "`").replace(/\\\\/g, "\\");
}
const SAMPLE = loadSample();

/**
 * 走真实 processJob：桩掉 agent.complete，验证修复模式的提示选择、
 * 目标约束与写盘结果。不访问真实模型，也不碰真实技能库。
 */
function setup(t, reply) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-learning-job-"));
  const realHome = os.homedir;
  const realPi = global.pi;
  os.homedir = () => home;

  for (const id of ["./main.js", "./src/skill-store.js", "./src/skill-audit.js", "./src/review-prompt.js", "./src/review-apply.js"]) {
    try {
      delete require.cache[require.resolve(id)];
    } catch {
      /* ignore */
    }
  }
  const store = require("./src/skill-store.js");
  const plugin = require("./main.js");

  const calls = [];
  global.pi = {
    agent: {
      complete: async (request) => {
        calls.push(request);
        return { text: reply(request) };
      },
    },
    models: { list: async () => [{ key: "test/model" }] },
    plugin: { getSettings: async () => ({}) },
    ui: { showToast: async () => {} },
    workspace: { get: async () => ({ path: path.join(home, "workspace") }) },
  };

  t.after(() => {
    os.homedir = realHome;
    if (realPi === undefined) delete global.pi;
    else global.pi = realPi;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const root = store.learnedRoot({ scope: "global" });
  store.saveConfig(root, {
    enabled: true,
    reviewEnabled: true,
    writeApproval: "off",
    modelKey: "test/model",
  });
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  const qdir = store.queueDir(root);
  store.ensureDir(qdir);
  const jobFile = path.join(qdir, "job-1.json");
  const job = {
    v: 2,
    id: "job-1",
    reviewMode: "repair",
    root: path.resolve(root),
    scope: "global",
    workspace: home,
    toolCallCount: 3,
    maxSkills: 80,
    createdAt: new Date().toISOString(),
    repairTargets: [
      {
        root: path.resolve(root),
        name: "deploy-staging",
        path: created.path,
        digest: store.fileDigest(created.path),
        description: "",
        scope: "global",
        content: SAMPLE,
      },
    ],
    auditFindings: [],
    driftHints: ["Bash: ENOENT E:/old-repo/config.json"],
    evidence: [{ tool: "Bash", ok: false, excerpt: "ENOENT" }],
    messages: [{ role: "tool", content: "Bash Get-Item" }],
  };
  fs.writeFileSync(jobFile, `${JSON.stringify(job)}\n`, "utf8");
  return { home, store, plugin, root, jobFile, created, calls };
}

test("后台修复任务用修复提示并带上目标版本摘要", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "old path is gone",
      ops: [
        {
          action: "patch",
          name: "deploy-staging",
          old_string: "HTTP 200",
          new_string: "HTTP 204",
          reason: "endpoint changed",
          evidence: "E:/old-repo/config.json -> ENOENT",
        },
      ],
    }),
  );

  await ctx.plugin.processJob(ctx.jobFile);

  assert.equal(ctx.calls.length, 1);
  assert.match(ctx.calls[0].system, /You repair existing PI-Desktop skills/);
  assert.match(ctx.calls[0].messages[0].content, /expected_hash/);
  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/);

  const done = JSON.parse(fs.readFileSync(ctx.jobFile.replace(/\.json$/, ".done.json"), "utf8"));
  assert.equal(done.reviewMode, "repair");
  assert.deepEqual(done.targets, ["deploy-staging"]);
  assert.equal(done.droppedOps, 0);
  assert.equal(done.applied[0].result.ok, true);

  const repairs = ctx.store.repairLog(ctx.root, 5);
  assert.equal(repairs[0].source, "repair");
  assert.equal(repairs[0].reason, "endpoint changed");
});

test("修复任务里越界或新建的操作会被丢弃，目标技能保持不变", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "tries to touch another skill",
      ops: [
        { action: "patch", name: "other-skill", old_string: "a", new_string: "b" },
        { action: "create", name: "deploy-staging", content: "should not exist" },
      ],
    }),
  );
  const before = ctx.store.fileDigest(ctx.created.path);

  await ctx.plugin.processJob(ctx.jobFile);

  assert.equal(ctx.store.fileDigest(ctx.created.path), before);
  const done = JSON.parse(fs.readFileSync(ctx.jobFile.replace(/\.json$/, ".done.json"), "utf8"));
  assert.equal(done.droppedOps, 2);
  assert.equal(done.applied.length, 0);
  assert.equal(done.decision, "skip");
});

test("并发改动过的目标技能不会被修复任务覆盖", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "stale",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    }),
  );
  // 模拟前台模型在任务创建后改了同一文件
  fs.writeFileSync(ctx.created.path, `${SAMPLE}\n<!-- edited elsewhere -->\n`, "utf8");

  await ctx.plugin.processJob(ctx.jobFile);

  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 200/);
  const done = JSON.parse(fs.readFileSync(ctx.jobFile.replace(/\.json$/, ".done.json"), "utf8"));
  assert.equal(done.applied[0].result, undefined);
  assert.match(done.applied[0].error, /concurrent modification/);
});

test("修复任务里的多条 patch 会一起落盘", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "two fixes",
      ops: [
        {
          action: "patch",
          name: "deploy-staging",
          old_string: "Deploys the staging app the way this repo ships.",
          new_string: "Deploys the staging app from the repo root.",
        },
        { action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" },
      ],
    }),
  );

  await ctx.plugin.processJob(ctx.jobFile);

  const done = JSON.parse(fs.readFileSync(ctx.jobFile.replace(/\.json$/, ".done.json"), "utf8"));
  assert.equal(done.applied.filter((r) => r.error).length, 0, JSON.stringify(done.applied));
  const body = ctx.store.readSkill(ctx.root, "deploy-staging");
  assert.match(body, /from the repo root/);
  assert.match(body, /HTTP 204/);
  // 只备份一次原始版本，两条修复记录
  const backups = fs.readdirSync(ctx.store.historyDir(ctx.root, "deploy-staging"));
  assert.equal(backups.length, 1);
});

test("队列根目录漂移后不写入另一个同名技能", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "root drifted",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    }),
  );
  const job = JSON.parse(fs.readFileSync(ctx.jobFile, "utf8"));
  job.repairTargets[0].root = path.join(ctx.home, "another-root");
  fs.writeFileSync(ctx.jobFile, `${JSON.stringify(job)}\n`, "utf8");
  const before = ctx.store.fileDigest(ctx.created.path);

  await ctx.plugin.processJob(ctx.jobFile);

  assert.equal(ctx.store.fileDigest(ctx.created.path), before);
  const done = JSON.parse(fs.readFileSync(ctx.jobFile.replace(/\.json$/, ".done.json"), "utf8"));
  assert.equal(done.droppedOps, 1);
  assert.equal(done.decision, "skip");
  assert.equal(done.applied.length, 0);
});

test("修复任务里更新已有支持文件用该文件自己的摘要", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "support file reroute",
      ops: [
        {
          action: "write_file",
          name: "deploy-staging",
          file_path: "references/env.md",
          content: "STAGING_HOST=new-host",
          reason: "host moved",
        },
      ],
    }),
  );
  const skillDir = path.dirname(ctx.created.path);
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.writeFileSync(path.join(skillDir, "references", "env.md"), "STAGING_HOST=old-host\n", "utf8");

  // 让任务带上记录时的支持文件摘要，模拟真实入队逻辑
  const job = JSON.parse(fs.readFileSync(ctx.jobFile, "utf8"));
  const snapshot = ctx.store.listSupportFiles(ctx.root, "deploy-staging");
  job.repairTargets[0].supportFiles = snapshot.files;
  job.repairTargets[0].supportFilesComplete = snapshot.complete;
  fs.writeFileSync(ctx.jobFile, `${JSON.stringify(job)}\n`, "utf8");

  await ctx.plugin.processJob(ctx.jobFile);

  const done = JSON.parse(fs.readFileSync(ctx.jobFile.replace(/\.json$/, ".done.json"), "utf8"));
  assert.equal(done.applied[0].error, undefined, done.applied[0].error);
  assert.equal(
    fs.readFileSync(path.join(skillDir, "references", "env.md"), "utf8").trim(),
    "STAGING_HOST=new-host",
  );
});

test("修复任务不会覆盖入队后才出现的支持文件", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "add host file",
      ops: [
        { action: "write_file", name: "deploy-staging", file_path: "references/env.md", content: "STAGING_HOST=mine" },
      ],
    }),
  );
  // 入队时快照是完整的，且 references/env.md 不存在
  const job = JSON.parse(fs.readFileSync(ctx.jobFile, "utf8"));
  const snapshot = ctx.store.listSupportFiles(ctx.root, "deploy-staging");
  job.repairTargets[0].supportFiles = snapshot.files;
  job.repairTargets[0].supportFilesComplete = snapshot.complete;
  fs.writeFileSync(ctx.jobFile, `${JSON.stringify(job)}\n`, "utf8");

  // 处理前，别的进程创建了这个文件
  const skillDir = path.dirname(ctx.created.path);
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.writeFileSync(path.join(skillDir, "references", "env.md"), "STAGING_HOST=other\n", "utf8");

  await ctx.plugin.processJob(ctx.jobFile);

  const done = JSON.parse(fs.readFileSync(ctx.jobFile.replace(/\.json$/, ".done.json"), "utf8"));
  assert.match(String(done.applied[0].error || ""), /concurrent creation/);
  assert.equal(fs.readFileSync(path.join(skillDir, "references", "env.md"), "utf8").trim(), "STAGING_HOST=other");
});

test("rootForJob 钉死任务 root：配置切换后旧任务不迁移，与队列位置矛盾时返回 null", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const job = JSON.parse(fs.readFileSync(ctx.jobFile, "utf8"));
  const projectRoot = ctx.store.learnedRoot({ scope: "project" }, path.join(ctx.home, "workspace"));
  ctx.store.saveConfig(ctx.root, {
    enabled: true,
    reviewEnabled: true,
    writeApproval: "off",
    modelKey: "test/model",
    scope: "project",
  });
  assert.equal(ctx.plugin.rootForJob(job, ctx.jobFile), path.resolve(ctx.root));
  const legacy = { ...job };
  delete legacy.root;
  delete legacy.scope;
  assert.equal(ctx.plugin.rootForJob(legacy, ctx.jobFile), path.resolve(ctx.root), "旧任务按队列位置兜底");
  assert.equal(ctx.plugin.rootForJob({ ...job, root: projectRoot }, ctx.jobFile), null);
});

test("切换 global/project 后旧修复任务仍写原作用域的技能", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "old path is gone",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    }),
  );
  const ws = path.join(ctx.home, "workspace");
  const projectRoot = ctx.store.learnedRoot({ scope: "project" }, ws);
  const projectDir = path.join(projectRoot, "deploy-staging");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, "SKILL.md"), SAMPLE.replace("HTTP 200", "HTTP 299"), "utf8");
  ctx.store.saveConfig(ctx.root, {
    enabled: true,
    reviewEnabled: true,
    writeApproval: "off",
    modelKey: "test/model",
    scope: "project",
  });
  await ctx.plugin.processJob(ctx.jobFile);
  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/, "应修全局技能");
  assert.match(fs.readFileSync(path.join(projectDir, "SKILL.md"), "utf8"), /HTTP 299/, "项目同名技能不能被改");
});

test("claimJobFile 原子认领：第二个 worker 拿不到同一任务", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const claimed = ctx.plugin.claimJobFile(ctx.jobFile);
  assert.ok(claimed && claimed.includes(".claimed-"));
  assert.equal(fs.existsSync(ctx.jobFile), false);
  assert.ok(fs.existsSync(claimed));
  assert.equal(ctx.plugin.claimJobFile(ctx.jobFile), null);
});

test("模型回传当前文件摘要也不能绕过队列基线", async (t) => {
  let ref = null;
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "try to bypass with current hash",
      ops: [
        {
          action: "patch",
          name: "deploy-staging",
          old_string: "HTTP 200",
          new_string: "HTTP 204",
          expected_hash: ref.store.fileDigest(ref.created.path),
        },
      ],
    }),
  );
  ref = ctx;
  fs.writeFileSync(ctx.created.path, `${SAMPLE}\n<!-- edited elsewhere -->\n`, "utf8");
  await ctx.plugin.processJob(ctx.jobFile);
  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 200/);
  assert.doesNotMatch(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/);
  const done = JSON.parse(fs.readFileSync(ctx.jobFile.replace(/\.json$/, ".done.json"), "utf8"));
  assert.match(String(done.applied[0].error || ""), /concurrent modification/);
});

test("普通复盘任务按入队快照摘要写入 patch 与已有支持文件", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "review learning",
      ops: [
        { action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" },
        {
          action: "write_file",
          name: "deploy-staging",
          file_path: "references/env.md",
          content: "STAGING_HOST=new-host",
        },
      ],
    }),
  );
  const skillDir = path.dirname(ctx.created.path);
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.writeFileSync(path.join(skillDir, "references", "env.md"), "STAGING_HOST=old-host\n", "utf8");
  const picked = ctx.store.selectReviewBodies(ctx.root, "deploy-staging");
  const qdir = ctx.store.queueDir(ctx.root);
  const jobFile = path.join(qdir, "job-review.json");
  const job = {
    v: 2,
    id: "job-review",
    reviewMode: "review",
    root: path.resolve(ctx.root),
    scope: "global",
    workspace: ctx.home,
    toolCallCount: 12,
    maxSkills: 80,
    createdAt: new Date().toISOString(),
    learnedCatalog: picked.catalog.map((s) => ({ name: s.name, description: s.description })),
    skillBodies: picked.skillBodies,
    repairTargets: [],
    auditFindings: [],
    driftHints: [],
    evidence: [],
    messages: [{ role: "tool", content: "Bash deploy-staging" }],
  };
  fs.writeFileSync(jobFile, `${JSON.stringify(job)}\n`, "utf8");
  await ctx.plugin.processJob(jobFile);
  const done = JSON.parse(fs.readFileSync(jobFile.replace(/\.json$/, ".done.json"), "utf8"));
  assert.equal(done.droppedOps, 0, JSON.stringify(done));
  assert.equal(done.applied.filter((r) => r.error).length, 0, JSON.stringify(done.applied));
  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/);
  assert.equal(fs.readFileSync(path.join(skillDir, "references", "env.md"), "utf8").trim(), "STAGING_HOST=new-host");
});

test("项目作用域审计命令读工作区技能并把报告写到项目元目录", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const ws = path.join(ctx.home, "workspace");
  fs.mkdirSync(ws, { recursive: true });
  const projectRoot = ctx.store.learnedRoot({ scope: "project" }, ws);
  ctx.store.createSkill(projectRoot, {
    name: "project-alpha",
    content: SAMPLE.replace(/deploy-staging/g, "project-alpha"),
    createdBy: "agent",
  });
  ctx.store.createSkill(projectRoot, {
    name: "project-beta",
    content: SAMPLE.replace(/deploy-staging/g, "project-beta"),
    createdBy: "agent",
  });
  const handlers = {};
  const toasts = [];
  global.pi = {
    agent: { complete: async () => ({ text: "{}" }) },
    models: { list: async () => [{ key: "test/model" }] },
    plugin: {
      getSettings: async () => ({ enabled: true, reviewEnabled: true, scope: "project", writeApproval: "off", modelKey: "test/model" }),
    },
    commands: {
      register: async (def) => {
        handlers[def.id] = def;
      },
      unregister: async () => {},
    },
    services: { register: () => {} },
    ui: {
      showToast: async (m) => {
        toasts.push(m);
      },
    },
    workspace: { get: async () => ({ path: ws }) },
    events: { on: () => {}, off: () => {} },
  };
  await ctx.plugin.onLoad();
  await handlers["skill-learning.audit"].run();
  assert.match(toasts[toasts.length - 1], /2 skill\(s\)/, "应审计项目技能而不是全局的 1 个");
  const reportPath = path.join(ctx.store.metaDir(projectRoot), "last-audit.json");
  assert.ok(fs.existsSync(reportPath), "报告应写到项目元目录");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  assert.equal(report.root, projectRoot);
  assert.equal(report.scope, "project");
  await ctx.plugin.onUnload();
});

test("崩溃搁置的 claimed 文件超过时限会被回收，刚认领的不动", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const qdir = ctx.store.queueDir(ctx.root);
  const stale = path.join(qdir, "job-stale.claimed-9999-deadbeef.json");
  fs.writeFileSync(stale, "{}\n", "utf8");
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);
  const fresh = path.join(qdir, "job-fresh.claimed-9999-cafe.json");
  fs.writeFileSync(fresh, "{}\n", "utf8");
  const restored = ctx.plugin.reclaimStaleClaims(qdir);
  assert.deepEqual(restored, [path.join(qdir, "job-stale.json")]);
  assert.ok(fs.existsSync(path.join(qdir, "job-stale.json")));
  assert.ok(fs.existsSync(fresh), "刚认领的文件不能被回收");
});

test("pollQueue 认领处理后结果文件使用逻辑名且不残留 claimed 文件", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "old path is gone",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    }),
  );
  await ctx.plugin.pollQueue();
  const qdir = ctx.store.queueDir(ctx.root);
  assert.ok(fs.existsSync(path.join(qdir, "job-1.done.json")), "done 文件应使用逻辑名");
  assert.deepEqual(
    fs.readdirSync(qdir).filter((f) => f.includes(".claimed-")),
    [],
    "处理完成后不应残留 claimed 文件",
  );
  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/);
});

test("pollQueue 处理失败时错误文件使用逻辑名且认领文件清理", async (t) => {
  const ctx = setup(t, () => {
    throw new Error("boom permanent failure");
  });
  await ctx.plugin.pollQueue();
  const qdir = ctx.store.queueDir(ctx.root);
  const errFile = path.join(qdir, "job-1.err.json");
  assert.ok(fs.existsSync(errFile), "err 文件应使用逻辑名");
  assert.match(JSON.parse(fs.readFileSync(errFile, "utf8")).error, /boom permanent/);
  assert.deepEqual(
    fs.readdirSync(qdir).filter((f) => f.includes(".claimed-")),
    [],
  );
});

test("认领心跳保活期间不会被回收，停跳超过时限后才回收", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = path.join(qdir, "job-live.claimed-9999-abcd1234.json");
  fs.writeFileSync(claimed, "{}\n", "utf8");
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(claimed, old, old);
  const stop = ctx.plugin.startClaimHeartbeat(claimed, 20);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(ctx.plugin.reclaimStaleClaims(qdir, 120), [], "心跳保活中不能回收");
  stop();
  await new Promise((r) => setTimeout(r, 180));
  assert.deepEqual(ctx.plugin.reclaimStaleClaims(qdir, 120), [path.join(qdir, "job-live.json")]);
});

test("logicalJobPath 把 claimed 结果文件还原为逻辑名", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  assert.equal(ctx.plugin.logicalJobPath("job-1.claimed-1-ab.done.json"), "job-1.done.json");
  assert.equal(ctx.plugin.logicalJobPath("job-1.claimed-1-ab.err.json"), "job-1.err.json");
  assert.equal(ctx.plugin.logicalJobPath("job-1.claimed-1-ab.skip.json"), "job-1.skip.json");
  assert.equal(ctx.plugin.logicalJobPath("job-1.claimed-1-ab.json"), "job-1.json");
  assert.equal(ctx.plugin.logicalJobPath("job-1.json"), "job-1.json");
});

test("reclaimStaleClaims 把旧 claimed 结果文件改回逻辑名而不是重入队", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const qdir = ctx.store.queueDir(ctx.root);
  const legacy = path.join(qdir, "job-old.claimed-9999-deadbeef.done.json");
  fs.writeFileSync(legacy, "{}\n", "utf8");
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(legacy, old, old);
  const restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
  assert.deepEqual(restored, [path.join(qdir, "job-old.done.json")]);
  assert.ok(fs.existsSync(path.join(qdir, "job-old.done.json")));
});

test("回收判定后心跳落盘时不会搬走活跃 claimed 任务", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = path.join(qdir, "job-race.claimed-9999-abcd1234.json");
  fs.writeFileSync(claimed, "{}\n", "utf8");
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(claimed, old, old);
  const origRename = fs.renameSync;
  let injected = false;
  fs.renameSync = (src, dest, ...rest) => {
    if (!injected && String(src) === claimed) {
      injected = true;
      // 模拟回收方读完旧 mtime 后、rename 落地前，活跃 worker 的心跳刚好落盘。
      const now = new Date();
      fs.utimesSync(claimed, now, now);
    }
    return origRename(src, dest, ...rest);
  };
  let restored;
  try {
    restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
  } finally {
    fs.renameSync = origRename;
  }
  assert.deepEqual(restored, [], "心跳已落盘的任务不能被回收");
  assert.ok(fs.existsSync(claimed), "活跃任务应被恢复回 claimed 路径");
  assert.equal(fs.existsSync(path.join(qdir, "job-race.json")), false, "不能复制出原名任务被重复认领");
  assert.deepEqual(
    fs.readdirSync(qdir).filter((f) => f.includes(".reclaim-")),
    [],
    "回收失败不能留隔离临时文件",
  );
});

test("回收方完成 claimed 文件 rename 后触发 worker 心跳不会重新入队", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "ok",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    }),
  );
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = ctx.plugin.claimJobFile(ctx.jobFile);
  assert.ok(claimed);
  const leaseFile = ctx.plugin.leasePathFor(claimed);
  assert.ok(fs.existsSync(leaseFile), "认领应创建独立 .lease 文件");
  const stop = ctx.plugin.startClaimHeartbeat(claimed, 60000);
  t.after(() => stop());

  // 把 claimed 与 .lease 的 mtime 调旧，模拟刚到陈旧判定线。
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(claimed, old, old);
  fs.utimesSync(leaseFile, old, old);

  const origRename = fs.renameSync;
  let injected = false;
  fs.renameSync = (src, dest, ...rest) => {
    const res = origRename(src, dest, ...rest);
    if (!injected && String(src) === claimed && String(dest).includes(".reclaim-")) {
      injected = true;
      // 回收方已完成 claimed -> aside 的 rename 后，worker 的心跳落盘刷新独立 .lease。
      stop.beat();
    }
    return res;
  };
  let restored;
  try {
    restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
  } finally {
    fs.renameSync = origRename;
  }

  assert.equal(injected, true);
  assert.deepEqual(restored, [], "独立 lease 被心跳刷新后，任务绝不能重新入队");
  assert.equal(fs.existsSync(ctx.jobFile), false, "原逻辑任务文件不能出现");
  assert.ok(fs.existsSync(claimed), "claimed 文件应被恢复");
  assert.ok(fs.existsSync(leaseFile), "lease 文件应保留");
  assert.equal(ctx.plugin.isClaimLeaseIntact(claimed), true, "原 worker 租约应依然有效");
  await ctx.plugin.processJob(claimed);
  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/);
  assert.equal(fs.existsSync(leaseFile), false, "完成后应释放 .lease");
});

test("租约被撤销并重新入队后，原 worker 心跳与完成前校验会中止且不重复写入", async (t) => {
  let modelCalls = 0;
  const ctx = setup(t, () => {
    modelCalls += 1;
    return JSON.stringify({
      decision: "update",
      reason: "model output",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    });
  });
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = ctx.plugin.claimJobFile(ctx.jobFile);
  const leaseFile = ctx.plugin.leasePathFor(claimed);
  const stop = ctx.plugin.startClaimHeartbeat(claimed, 60000);
  t.after(() => stop());

  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(claimed, old, old);
  fs.utimesSync(leaseFile, old, old);

  let worker1Finished = null;
  const realComplete = global.pi.agent.complete;
  let reclaimedMidCall = false;
  global.pi.agent.complete = async (req) => {
    const res = await realComplete(req);
    if (!reclaimedMidCall) {
      reclaimedMidCall = true;
      // 模型调用期间，另一回收方撤销 lease 并把任务重新入队。
      const restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
      assert.deepEqual(restored, [ctx.jobFile]);
      // 此时原 worker 即使再触发心跳，也只能检测到 lease 丢失并标记 lost。
      stop.beat();
    }
    return res;
  };

  try {
    await ctx.plugin.processJob(claimed);
  } catch (err) {
    worker1Finished = err;
  } finally {
    global.pi.agent.complete = realComplete;
  }

  assert.ok(worker1Finished, "租约丢失后原 worker 必须中止");
  assert.equal(worker1Finished.code, "CLAIM_LEASE_LOST");
  assert.doesNotMatch(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/, "失租 worker 不能改写技能");
  assert.equal(fs.existsSync(path.join(qdir, "job-1.done.json")), false, "失租 worker 不能写出 .done.json");
  assert.equal(fs.existsSync(path.join(qdir, "job-1.err.json")), false, "失租 worker 不能写出 .err.json");

  // 新 worker 正常扫队列，仅执行一次并成功落盘。
  await ctx.plugin.pollQueue();
  assert.equal(modelCalls, 2);
  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/);
  assert.ok(fs.existsSync(path.join(qdir, "job-1.done.json")));
});

test("reclaim 清理 .reclaim-* 临时文件失败时保留状态并在下次扫描安全清理", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = ctx.plugin.claimJobFile(ctx.jobFile);
  const leaseFile = ctx.plugin.leasePathFor(claimed);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(claimed, old, old);
  fs.utimesSync(leaseFile, old, old);

  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = (p, ...rest) => {
    if (String(p).includes(".reclaim-")) {
      const err = new Error("EPERM injected reclaim unlink failure");
      err.code = "EPERM";
      throw err;
    }
    return origUnlink(p, ...rest);
  };
  let restored;
  try {
    restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
  } finally {
    fs.unlinkSync = origUnlink;
  }
  assert.deepEqual(restored, [ctx.jobFile]);
  assert.ok(
    ctx.plugin.getPendingReclaimCleanups().some((p) => p.includes(".lease.reclaim-")),
    "清理失败应记录待清理状态",
  );
  assert.ok(
    fs.readdirSync(qdir).some((f) => f.includes(".reclaim-")),
    "此时磁盘上确实存在孤儿临时文件",
  );

  // 下次扫描/启动时自动安全清理遗留孤儿临时文件。
  ctx.plugin.cleanupOrphanReclaims(qdir, 1000);
  assert.deepEqual(
    fs.readdirSync(qdir).filter((f) => f.includes(".reclaim-")),
    [],
    "孤儿 .reclaim-* 应已被清理干净",
  );
  assert.deepEqual(
    ctx.plugin.getPendingReclaimCleanups().filter((p) => p.startsWith(path.resolve(qdir))),
    [],
  );
});

test("完成结果写入后、claimed 删除前崩溃：下次扫描只清理冗余 claimed 与租约，绝不重新入队重跑", async (t) => {
  let modelCalls = 0;
  const ctx = setup(t, () => {
    modelCalls += 1;
    return JSON.stringify({
      decision: "update",
      reason: "done first time",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    });
  });
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = ctx.plugin.claimJobFile(ctx.jobFile);
  const leaseFile = ctx.plugin.leasePathFor(claimed);
  const doneFile = path.join(qdir, "job-1.done.json");

  // 模拟进程刚写完 .done.json 后崩溃（拦截 fs.unlinkSync 对 claimed 的删除抛出错误，使 claimed 与 .lease 残留）。
  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = (p, ...rest) => {
    if (String(p) === claimed) {
      const err = new Error("simulated crash before unlinking claimed");
      err.code = "EIO";
      throw err;
    }
    return origUnlink(p, ...rest);
  };
  try {
    await ctx.plugin.processJob(claimed);
  } finally {
    fs.unlinkSync = origUnlink;
  }

  // 模拟崩溃后：终态结果已存在，但残余 claimed 与未释放 .lease（或超期状态）留在队列目录。
  assert.ok(fs.existsSync(doneFile), "终态 .done.json 应已落盘");
  assert.ok(fs.existsSync(claimed), "模拟崩溃时 claimed 仍残留");
  assert.equal(modelCalls, 1);
  const beforeSkill = ctx.store.readSkill(ctx.root, "deploy-staging");
  const beforeDoneRaw = fs.readFileSync(doneFile, "utf8");

  // 验证超过陈旧时限后，reclaimStaleClaims 清理残余 claimed 与 .lease，但绝不恢复成 job-1.json。
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(claimed, old, old);
  if (fs.existsSync(leaseFile)) fs.utimesSync(leaseFile, old, old);
  const restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
  assert.deepEqual(restored, [], "已有终态结果时绝不能重新入队");
  assert.equal(fs.existsSync(ctx.jobFile), false, "不能生成 job-1.json");
  assert.equal(fs.existsSync(claimed), false, "冗余 claimed 应被清理");
  assert.equal(fs.existsSync(leaseFile), false, "冗余 lease 应被清理");

  // 若同时模拟 .err.json / .skip.json 终态写入后崩溃，也同样不得重入队。
  const jobErrFile = path.join(qdir, "job-2.json");
  fs.writeFileSync(jobErrFile, fs.readFileSync(doneFile, "utf8"), "utf8");
  const claimedErr = ctx.plugin.claimJobFile(jobErrFile);
  const leaseErr = ctx.plugin.leasePathFor(claimedErr);
  fs.writeFileSync(path.join(qdir, "job-2.err.json"), JSON.stringify({ error: "boom" }), "utf8");
  fs.utimesSync(claimedErr, old, old);
  fs.utimesSync(leaseErr, old, old);
  assert.deepEqual(ctx.plugin.reclaimStaleClaims(qdir, 1000), []);
  assert.equal(fs.existsSync(jobErrFile), false);
  assert.equal(fs.existsSync(claimedErr), false);
  assert.equal(fs.existsSync(leaseErr), false);

  // 下次 pollQueue 扫描不得重新调用模型或覆盖第一次结果。
  await ctx.plugin.pollQueue();
  assert.equal(modelCalls, 1, "下次扫描绝不能重新调用模型");
  assert.equal(ctx.store.readSkill(ctx.root, "deploy-staging"), beforeSkill);
  assert.equal(fs.readFileSync(doneFile, "utf8"), beforeDoneRaw);
});

test("回收方 rename 到 .reclaim-* 后第二个 worker 并发清理：受 guard 保护不误清、不提前入队且只处理一次", async (t) => {
  let modelCalls = 0;
  const ctx = setup(t, () => {
    modelCalls += 1;
    return JSON.stringify({
      decision: "update",
      reason: "single execution",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    });
  });
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = ctx.plugin.claimJobFile(ctx.jobFile);
  const leaseFile = ctx.plugin.leasePathFor(claimed);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(claimed, old, old);
  fs.utimesSync(leaseFile, old, old);

  // 在回收方刚把 claimed 移到 .reclaim-* 后、尚未撤销 lease 前，模拟第二个 worker 进程并发调用 cleanupOrphanReclaims / reclaimStaleClaims。
  const origRename = fs.renameSync;
  let worker2Ran = false;
  let sawAsideDuringReclaim = false;
  let sawGuardActive = false;
  fs.renameSync = (src, dest, ...rest) => {
    const res = origRename(src, dest, ...rest);
    if (!worker2Ran && String(src) === claimed && String(dest).includes(".reclaim-")) {
      worker2Ran = true;
      sawAsideDuringReclaim = fs.existsSync(dest);
      sawGuardActive = ctx.plugin.isReclaimGuardActive(dest, 1000);

      // 第二个独立 worker 进程此时并发运行 cleanupOrphanReclaims 与 reclaimStaleClaims。
      const script = `
        const plugin = require(${JSON.stringify(path.join(__dirname, "main.js"))});
        plugin.cleanupOrphanReclaims(${JSON.stringify(qdir)}, 1000);
        const r = plugin.reclaimStaleClaims(${JSON.stringify(qdir)}, 1000);
        process.stdout.write(JSON.stringify({ restored: r, jobExists: require("node:fs").existsSync(${JSON.stringify(ctx.jobFile)}) }));
      `;
      const childRes = require("node:child_process").spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
      assert.equal(childRes.status, 0, childRes.stderr);
      const parsed = JSON.parse(childRes.stdout.trim());
      assert.deepEqual(parsed.restored, [], "第二个 worker 不能干预活跃中的回收事务");
      assert.equal(parsed.jobExists, false, "原 lease 撤销前，第二个 worker 不能把 .reclaim-* 提前改回逻辑任务名");
      assert.ok(fs.existsSync(dest), "活跃 .reclaim-* 临时文件绝不能被第二个 worker 删掉");
      assert.ok(fs.existsSync(leaseFile), "原 lease 此时仍应由回收事务接管处理，不得被提前删除");
    }
    return res;
  };

  let restored;
  try {
    restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
  } finally {
    fs.renameSync = origRename;
  }

  assert.equal(worker2Ran, true);
  assert.equal(sawAsideDuringReclaim, true);
  assert.equal(sawGuardActive, true);
  assert.deepEqual(restored, [ctx.jobFile], "仅第一个回收方完成还原");
  assert.ok(fs.existsSync(ctx.jobFile));
  assert.equal(fs.existsSync(leaseFile), false, "原 lease 应已被回收撤销");
  assert.deepEqual(
    fs.readdirSync(qdir).filter((f) => f.includes(".reclaim-")),
    [],
    "回收事务结束后不应残留 .reclaim-* 或 .guard",
  );

  // 最后由 pollQueue 认领并仅处理一次。
  await ctx.plugin.pollQueue();
  assert.equal(modelCalls, 1);
  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/);
  assert.ok(fs.existsSync(path.join(qdir, "job-1.done.json")));
});

test("showToast reject 时已提交任务保留 .done.json 且不生成 .err.json", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "toast will fail",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    }),
  );
  ctx.store.saveConfig(ctx.root, {
    enabled: true,
    reviewEnabled: true,
    writeApproval: "notify",
    modelKey: "test/model",
  });
  let toastCalls = 0;
  global.pi.ui.showToast = async () => {
    toastCalls += 1;
    throw new Error("UI toast unavailable");
  };

  await ctx.plugin.pollQueue();

  const qdir = ctx.store.queueDir(ctx.root);
  assert.equal(toastCalls, 1);
  assert.match(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/);
  assert.ok(fs.existsSync(path.join(qdir, "job-1.done.json")), "成功后必须保留 .done.json");
  assert.equal(fs.existsSync(path.join(qdir, "job-1.err.json")), false, "通知失败绝不能生成 .err.json");
  assert.deepEqual(
    fs.readdirSync(qdir).filter((f) => f.includes(".claimed-") || f.endsWith(".lease")),
    [],
    "不应残留 claimed 或 lease 文件",
  );
});

test("最后一次租约检查后、提交写入前失租：fencing 拦截写入且技能保持不变", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "late lease loss",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    }),
  );
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = ctx.plugin.claimJobFile(ctx.jobFile);
  const leaseFile = ctx.plugin.leasePathFor(claimed);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(claimed, old, old);
  fs.utimesSync(leaseFile, old, old);

  // 模拟前置 leaseFence() 已通过、进入 store.applyOps 提交阶段并落盘正文之前，租约刚好被另一回收方撤销。
  const origMkdir = fs.mkdirSync;
  let reclaimedBeforeCommit = false;
  fs.mkdirSync = (p, ...rest) => {
    const res = origMkdir(p, ...rest);
    if (!reclaimedBeforeCommit && String(p).includes("skill-deploy-staging.lock.d")) {
      reclaimedBeforeCommit = true;
      const restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
      assert.deepEqual(restored, [ctx.jobFile]);
    }
    return res;
  };

  let err = null;
  try {
    await ctx.plugin.processJob(claimed);
  } catch (e) {
    err = e;
  } finally {
    fs.mkdirSync = origMkdir;
  }

  assert.equal(reclaimedBeforeCommit, true);
  assert.ok(err && err.code === "CLAIM_LEASE_LOST", "fencing 必须在写盘前拦截并抛出 CLAIM_LEASE_LOST");
  assert.doesNotMatch(ctx.store.readSkill(ctx.root, "deploy-staging"), /HTTP 204/, "失租 worker 绝不能写入 SKILL.md");
  assert.equal(ctx.store.loadUsage(ctx.root)["deploy-staging"].patch_count, 0, "失租 worker 绝不能改动 usage");
  assert.equal(ctx.store.repairLog(ctx.root, 5).length, 0, "失租 worker 绝不能写入 repairs");
  assert.equal(fs.existsSync(path.join(qdir, "job-1.done.json")), false, "不能生成 .done.json");
  assert.equal(fs.existsSync(path.join(qdir, "job-1.err.json")), false, "不能生成 .err.json");
  assert.ok(fs.existsSync(ctx.jobFile), "重新入队的任务应仍可由新 worker 处理");
});

test("旧版 claimed 结果文件迁移为逻辑名时一并定位并清理对应的原任务 .lease", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const qdir = ctx.store.queueDir(ctx.root);
  const legacyClaimed = "job-legacy.claimed-9999-deadbeef.json";
  const legacyDone = path.join(qdir, "job-legacy.claimed-9999-deadbeef.done.json");
  const legacyLease = path.join(qdir, "job-legacy.lease");
  assert.equal(ctx.plugin.leasePathFor(legacyDone), legacyLease, "leasePathFor 应指向原始任务 job-legacy.lease");

  fs.writeFileSync(legacyDone, "{}\n", "utf8");
  fs.writeFileSync(
    legacyLease,
    `${JSON.stringify({ token: "9999-deadbeef", claimed: legacyClaimed, pid: 9999, at: new Date().toISOString() })}\n`,
    "utf8",
  );
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(legacyDone, old, old);
  fs.utimesSync(legacyLease, old, old);

  const restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
  assert.deepEqual(restored, [path.join(qdir, "job-legacy.done.json")]);
  assert.ok(fs.existsSync(path.join(qdir, "job-legacy.done.json")));
  assert.equal(fs.existsSync(legacyLease), false, "旧版 claimed 结果迁移后不得遗留原任务 .lease");
  assert.equal(fs.existsSync(path.join(qdir, "job-legacy.done.lease")), false);
});

test("已有文件写入后失租、后继 worker 已提交新内容时，旧 worker 回滚不会倒退覆盖新提交", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "old worker stale patch",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    }),
  );
  const skillPath = ctx.created.path;
  const lockFile = ctx.store.lockFilePath(ctx.root, "skill-deploy-staging");
  const origContent = fs.readFileSync(skillPath, "utf8");

  // 先预置一条合法后继提交所需内容：模拟旧 worker 刚写完 SKILL.md 正文后阻塞，存储锁与租约均被回收，
  // 随后后继 worker 抢锁并写入更新版本（"HTTP 206"）以及 usage/repairs。
  let leaseLost = false;
  let successorCommitted = false;
  const origRename = fs.renameSync;
  fs.renameSync = (src, dest, ...rest) => {
    const res = origRename(src, dest, ...rest);
    if (!successorCommitted && String(dest) === skillPath) {
      successorCommitted = true;
      leaseLost = true;
      // 模拟旧 worker 持有的存储锁在写完正文后被另一个独立进程抢占并提交更新版本（"HTTP 206"）。
      const snap = ctx.store.lockSnapshot(lockFile);
      if (snap) ctx.store.reclaimStaleLock(lockFile, snap);
      const succScript = `
        const store = require(${JSON.stringify(path.join(__dirname, "src", "skill-store.js"))});
        const r = store.patchSkill(${JSON.stringify(ctx.root)}, {
          name: "deploy-staging",
          oldString: "HTTP 204",
          newString: "HTTP 206",
          reason: "successor update",
          source: "repair",
        }, { waitMs: 50 });
        if (!r.ok) process.exit(2);
      `;
      const succChild = require("node:child_process").spawnSync(process.execPath, ["-e", succScript], { encoding: "utf8" });
      assert.equal(succChild.status, 0, succChild.stderr);
    }
    return res;
  };

  let outcome;
  try {
    outcome = ctx.store.applyOps(
      ctx.root,
      [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
      "agent",
      {
        fence: () => {
          if (leaseLost) {
            const err = new Error("claim lease lost during commit");
            err.code = "CLAIM_LEASE_LOST";
            throw err;
          }
        },
      },
    );
  } finally {
    fs.renameSync = origRename;
  }

  assert.equal(successorCommitted, true);
  assert.match(String(outcome[0].error || ""), /write lock lost|claim lease lost/);
  // 最关键验证：磁盘正文、usage 与 repairs 必须保留后继 worker 提交的结果，绝不能被旧 worker 倒退回 origContent。
  const finalSkill = ctx.store.readSkill(ctx.root, "deploy-staging");
  assert.notEqual(finalSkill, origContent, "绝不能倒退回旧基线");
  assert.match(finalSkill, /HTTP 206/, "后继 worker 已提交的正文必须完好保留");
  const usage = ctx.store.loadUsage(ctx.root)["deploy-staging"];
  assert.equal(usage.patch_count, 1, "后继 worker 写入的 usage 必须保留");
  const logs = ctx.store.repairLog(ctx.root, 5);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].reason, "successor update", "后继 worker 写入的 repairs 记录必须完好保留");
});

test("终态结果原子替换前注入租约回收：per-job 协调锁互斥且已入队任务不被覆盖", async (t) => {
  let modelCalls = 0;
  const ctx = setup(t, () => {
    modelCalls += 1;
    return JSON.stringify({
      decision: "update",
      reason: "ok",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    });
  });
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = ctx.plugin.claimJobFile(ctx.jobFile);
  const leaseFile = ctx.plugin.leasePathFor(claimed);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(claimed, old, old);
  fs.utimesSync(leaseFile, old, old);

  // 方式 A：在 ops 提交后、进入终态发布 withJobCoord 之前刚好被回收 -> 终态发布在协调锁内检测到失租立即中止，不写 .done.json/.err.json。
  const realApplyOps = ctx.store.applyOps;
  let reclaimedAfterOps = false;
  ctx.store.applyOps = (...args) => {
    const res = realApplyOps(...args);
    if (!reclaimedAfterOps) {
      reclaimedAfterOps = true;
      const restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
      assert.deepEqual(restored, [ctx.jobFile]);
    }
    return res;
  };
  let errA = null;
  try {
    await ctx.plugin.processJob(claimed);
  } catch (e) {
    errA = e;
  } finally {
    ctx.store.applyOps = realApplyOps;
  }
  assert.ok(errA && errA.code === "CLAIM_LEASE_LOST");
  assert.equal(fs.existsSync(path.join(qdir, "job-1.done.json")), false, "失租后绝不能发布 .done.json");
  assert.equal(fs.existsSync(path.join(qdir, "job-1.err.json")), false, "失租后绝不能发布 .err.json");
  assert.ok(fs.existsSync(ctx.jobFile), "重新入队的任务应保留供新 worker 执行");

  // 方式 B：新 worker 认领并进入 withJobCoord 写 .done.json 期间，并发回收（子进程，短 waitMs）被 per-job 锁互斥，无法同时撤销租约或重入队。
  const lockFile = ctx.store.lockFilePath(ctx.root, "job-job-1");
  const doneFile = path.join(qdir, "job-1.done.json");
  const origAtomicWrite = ctx.store.atomicWrite;
  let lockSeenDuringDone = false;
  let childBlockedOrEmpty = false;
  ctx.store.atomicWrite = (target, data, ...rest) => {
    if (String(target) === doneFile) {
      lockSeenDuringDone = fs.existsSync(lockFile);
      const script = `
        const store = require(${JSON.stringify(path.join(__dirname, "src", "skill-store.js"))});
        try {
          const r = store.enterLock(${JSON.stringify(ctx.root)}, "job-job-1", { waitMs: 0 });
          r();
          process.stdout.write("ACQUIRED");
        } catch (e) {
          process.stdout.write(e.message);
        }
      `;
      const childRes = require("node:child_process").spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
      childBlockedOrEmpty = /write lock timeout/.test(childRes.stdout);
    }
    return origAtomicWrite(target, data, ...rest);
  };
  try {
    await ctx.plugin.pollQueue();
  } finally {
    ctx.store.atomicWrite = origAtomicWrite;
  }
  assert.equal(lockSeenDuringDone, true, "发布 .done.json 时必须持有 per-job 协调锁");
  assert.equal(childBlockedOrEmpty, true, "并发回收方在结果发布期间无法拿走 per-job 协调锁");
  assert.ok(fs.existsSync(doneFile));
  assert.equal(fs.existsSync(ctx.jobFile), false);
  assert.equal(modelCalls, 2);
});

test("旧版 claimed 结果已改名为逻辑名、lease 尚未释放即崩溃：后续扫描安全清理过期 lease", async (t) => {
  const ctx = setup(t, () => JSON.stringify({ decision: "skip", reason: "x", ops: [] }));
  const qdir = ctx.store.queueDir(ctx.root);
  const legacyClaimed = "job-crash.claimed-9999-cafe1234.json";
  const legacyDone = path.join(qdir, "job-crash.claimed-9999-cafe1234.done.json");
  const logicalDone = path.join(qdir, "job-crash.done.json");
  const legacyLease = path.join(qdir, "job-crash.lease");

  fs.writeFileSync(legacyDone, "{}\n", "utf8");
  fs.writeFileSync(
    legacyLease,
    `${JSON.stringify({ token: "9999-cafe1234", claimed: legacyClaimed, pid: 9999, at: new Date().toISOString() })}\n`,
    "utf8",
  );
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(legacyDone, old, old);
  fs.utimesSync(legacyLease, old, old);

  // 场景 A：正常顺序下 reclaimStaleClaims 先清理租约再改名（即使改名失败或改名后崩溃也不会遗留 lease）。
  // 为直接模拟“结果已改名但 lease 未释放即崩溃”的历史/极端磁盘状态：直接把 legacyDone 改名为 logicalDone 而留下过期的 legacyLease。
  fs.renameSync(legacyDone, logicalDone);
  assert.ok(fs.existsSync(logicalDone));
  assert.ok(fs.existsSync(legacyLease));

  // 后续扫描调用 reclaimStaleClaims / cleanupOrphanReclaims，即使目录里已没有任何 .claimed-* 文件，仍能清理无主过期 .lease。
  const restored = ctx.plugin.reclaimStaleClaims(qdir, 1000);
  assert.deepEqual(restored, []);
  assert.ok(fs.existsSync(logicalDone), "逻辑终态结果必须保留");
  assert.equal(fs.existsSync(legacyLease), false, "无活跃 claim 对应的过期 .lease 必须被清理");
});

test("job 协调锁过期易主后，暂停的旧 worker 恢复发布终态文件前被 fencing 拦截", async (t) => {
  const ctx = setup(t, () =>
    JSON.stringify({
      decision: "update",
      reason: "paused worker",
      ops: [{ action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" }],
    }),
  );
  const qdir = ctx.store.queueDir(ctx.root);
  const claimed = ctx.plugin.claimJobFile(ctx.jobFile);
  const leaseFile = ctx.plugin.leasePathFor(claimed);
  const doneFile = path.join(qdir, "job-1.done.json");
  const coordLockFile = ctx.store.lockFilePath(ctx.root, "job-job-1");

  // 让旧 worker 顺利通过前置 lease 检查、applyOps 与 withJobCoord 开头的 publishFence()，
  // 在 atomicWrite 写完临时文件（fsyncSync）之后、fence() 与 renameSync 落盘之前暂停。
  const origFsync = fs.fsyncSync;
  const origOpen = fs.openSync;
  let tmpFd = -1;
  let pausedAndStolen = false;
  fs.openSync = (p, flags, ...rest) => {
    const fd = origOpen(p, flags, ...rest);
    if (String(p).startsWith(`${doneFile}.`) && String(p).endsWith(".tmp")) {
      tmpFd = fd;
    }
    return fd;
  };
  fs.fsyncSync = (fd, ...rest) => {
    const res = origFsync(fd, ...rest);
    if (!pausedAndStolen && fd === tmpFd) {
      pausedAndStolen = true;
      // 模拟旧回调已通过写前检查、在这里暂停超过协调锁 staleMs (50ms) 与任务租约过期时限，
      // 另一独立进程先观察过期并回收协调锁，接着撤销租约把任务重新入队。
      const coordOwnerFile = ctx.store.ownerFilePath(coordLockFile, ctx.store.readLockToken(coordLockFile));
      const old = new Date(Date.now() - 60_000);
      if (fs.existsSync(coordOwnerFile)) fs.utimesSync(coordOwnerFile, old, old);
      if (fs.existsSync(coordLockFile)) fs.utimesSync(coordLockFile, old, old);
      fs.utimesSync(claimed, old, old);
      fs.utimesSync(leaseFile, old, old);

      const childScript = `
        const store = require(${JSON.stringify(path.join(__dirname, "src", "skill-store.js"))});
        const plugin = require(${JSON.stringify(path.join(__dirname, "main.js"))});
        const snap = store.lockSnapshot(${JSON.stringify(coordLockFile)});
        if (!snap || !store.reclaimStaleLock(${JSON.stringify(coordLockFile)}, snap)) process.exit(2);
        const restored = plugin.reclaimStaleClaims(${JSON.stringify(qdir)}, 50, { coordLockStaleMs: 50 });
        if (!restored.length) process.exit(3);
      `;
      const childRes = require("node:child_process").spawnSync(process.execPath, ["-e", childScript], {
        encoding: "utf8",
      });
      assert.equal(childRes.status, 0, childRes.stderr);
    }
    return res;
  };

  let err = null;
  try {
    await ctx.plugin.processJob(claimed, { coordLockStaleMs: 50 });
  } catch (e) {
    err = e;
  } finally {
    fs.fsyncSync = origFsync;
    fs.openSync = origOpen;
  }
  assert.equal(pausedAndStolen, true);
  assert.ok(
    err && (err.code === "JOB_COORD_LOCK_LOST" || err.code === "CLAIM_LEASE_LOST" || /write lock lost/.test(err.message)),
    `旧 worker 恢复后必须被 fencing 拦截，实际: ${err && err.message}`,
  );
  assert.equal(fs.existsSync(doneFile), false, "协调锁易主后旧 worker 绝不能发布 .done.json");
  assert.equal(fs.existsSync(path.join(qdir, "job-1.err.json")), false, "绝不能生成 .err.json");
  assert.ok(fs.existsSync(ctx.jobFile), "重新入队的逻辑任务必须完好保留");
  assert.deepEqual(
    fs.readdirSync(qdir).filter((f) => f.includes(".tmp")),
    [],
    "拦截发布后临时文件必须清理干净",
  );
});
