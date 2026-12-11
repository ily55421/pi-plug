"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("./skill-store.js");
const apply = require("./review-apply.js");
const prompts = require("./review-prompt.js");

const SAMPLE = `---
name: deploy-staging
description: Use when the user asks to deploy the staging app and needs the checked command sequence.
---

# Deploy staging

Deploys the staging app the way this repo ships. Not for production.

## When to Use

- The user asks to deploy staging or rerun the staging pipeline.
- A staging deploy failed and you need the known-good order of commands.

Don't use for: production deploys, unrelated file edits, or guessing a host that was never in the session.

## Procedure

1. Confirm the workspace is the app repo: look for \`docker-compose.staging.yml\` and \`Makefile\`.
2. Read the target paths from \`references/env.md\`; if that file is missing, rebuild it from the current host inventory.
3. Run the staged build from the repo root with the packaging flag the pipeline expects.
4. Deploy with the staging kubeconfig, never the production context.
5. Wait until the command prints a staging URL; exit code 0 alone is not proof of a deploy.
6. Record the URL and the build id in the deploy log so the next run can compare.

The historic runner used a hardcoded checkout at \`E:\\old-repo\\config.json\`, which no longer exists on this machine. Locate the repo root instead of reusing that path, and verify the project identity before running anything.

## Pitfalls

- A green CI badge is not a staging deploy.
- A stale \`target/classes\` directory can make a build pass with old classes while the packaged artifact still fails.
- Reusing a production kube context silently deploys to production.

## Verification

The command output contains a staging URL, and curling that URL returns HTTP 200.
`;

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "learned-repair-"));
}

function codes(entry) {
  return entry.findings.map((f) => f.code);
}

test("audit flags a frontmatter name mismatch and offers an exact patch", () => {
  const root = tmpRoot();
  const dir = path.join(root, "deploy-staging");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), SAMPLE.replace("name: deploy-staging", "name: deploy_prd"), "utf8");

  const report = store.auditSkills(root, { verifyPaths: false });
  assert.equal(report.skills, 1);
  const entry = report.entries[0];
  assert.equal(entry.managed, false);
  assert.ok(codes(entry).includes("frontmatter-name"));
  const finding = entry.findings.find((f) => f.code === "frontmatter-name");
  assert.equal(finding.autoFixable, true);
  assert.equal(finding.patch.old_string, "name: deploy_prd");
  assert.equal(finding.patch.new_string, "name: deploy-staging");
});

test("audit reports a missing support file referenced by the body", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const report = store.auditSkills(root, { verifyPaths: false });
  const entry = report.entries[0];
  assert.ok(codes(entry).includes("missing-support-file"));
  const finding = entry.findings.find((f) => f.code === "missing-support-file");
  assert.equal(finding.evidence, "references/env.md");
});

test("stale absolute paths are only reported when verification is enabled", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  const shallow = store.auditSkills(root, { verifyPaths: false });
  assert.ok(!codes(shallow.entries[0]).includes("stale-path"));

  const deep = store.auditSkills(root, { verifyPaths: true });
  const entry = deep.entries[0];
  assert.ok(codes(entry).includes("stale-path"));
  assert.ok(codes(entry).includes("machine-path-in-global"));
  const stale = entry.findings.find((f) => f.code === "stale-path");
  assert.equal(stale.candidate, true);
  assert.match(stale.evidence, /old-repo/);
  // 同一条路径只报一次，避免同一行重复计数
  assert.equal(entry.findings.filter((f) => f.code === "stale-path").length, 1);
});

test("audit does not modify skills or write repair records", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const file = path.join(root, "deploy-staging", "SKILL.md");
  const before = store.skillDigest(fs.readFileSync(file, "utf8"));
  store.auditSkills(root, { verifyPaths: true });
  const after = store.skillDigest(fs.readFileSync(file, "utf8"));
  assert.equal(after, before);
  assert.equal(fs.existsSync(path.join(store.metaDir(root), "repairs.json")), false);
});

test("duplicate trigger descriptions are reported as collisions", () => {
  const root = tmpRoot();
  const a = SAMPLE.replace(/deploy-staging/g, "deploy-alpha");
  createWithDescription(root, "deploy-alpha", a);
  createWithDescription(root, "deploy-beta", SAMPLE.replace(/deploy-staging/g, "deploy-beta"));
  const report = store.auditSkills(root, { verifyPaths: false });
  const alpha = report.entries.find((e) => e.name === "deploy-alpha");
  assert.ok(codes(alpha).includes("duplicate-trigger"));
  assert.match(alpha.findings.find((f) => f.code === "duplicate-trigger").message, /deploy-beta/);
});

function createWithDescription(root, name, content) {
  store.createSkill(root, { name, content, createdBy: "agent" });
}

test("patch refuses a stale expected hash instead of overwriting", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const staleHash = created.digest || store.fileDigest(created.path);

  // 模拟另一个写者（前台模型或后台复盘）先改了文件
  fs.writeFileSync(created.path, `${SAMPLE}\n<!-- concurrent edit -->\n`, "utf8");

  assert.throws(
    () =>
      store.patchSkill(root, {
        name: "deploy-staging",
        oldString: "make deploy-staging",
        newString: "make deploy-staging-v2",
        expectedHash: staleHash,
      }),
    /concurrent modification/,
  );
});

test("patch keeps a backup and writes a repair record", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const before = store.fileDigest(created.path);
  const patched = store.patchSkill(root, {
    name: "deploy-staging",
    oldString: "instead of reusing that path",
    newString: "instead of reusing that historical path",
    expectedHash: before,
    reason: "test repair",
    evidence: "old path failed with ENOENT",
  });
  assert.equal(patched.ok, true);
  assert.notEqual(patched.digest, before);

  const history = path.join(store.metaDir(root), "history", "deploy-staging");
  const backups = fs.readdirSync(history).filter((f) => f.endsWith(".md"));
  assert.equal(backups.length, 1);
  assert.match(fs.readFileSync(path.join(history, backups[0]), "utf8"), /instead of reusing that path/);

  const log = store.repairLog(root, 10);
  assert.equal(log.length, 1);
  assert.equal(log[0].name, "deploy-staging");
  assert.equal(log[0].action, "patch");
  assert.equal(log[0].reason, "test repair");
  assert.equal(log[0].before, before);
  assert.equal(log[0].after, patched.digest);
});

test("adopt makes a user-authored skill repairable without changing its content", () => {
  const root = tmpRoot();
  const dir = path.join(root, "deploy-staging");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(file, SAMPLE, "utf8");
  fs.mkdirSync(path.join(dir, "references"), { recursive: true });
  fs.writeFileSync(path.join(dir, "references", "env.md"), "STAGING_HOST=example\n", "utf8");

  assert.throws(
    () => store.patchSkill(root, { name: "deploy-staging", oldString: "HTTP 200", newString: "HTTP 204" }),
    /not managed/,
  );

  const before = store.fileDigest(file);
  const adopted = store.adoptSkill(root, {
    name: "deploy-staging",
    expectedHash: before,
    reason: "user asked the learning loop to maintain this skill",
  });
  assert.equal(adopted.adopted, true);
  assert.equal(store.fileDigest(file), before, "adoption must not rewrite the skill");

  const patched = store.patchSkill(root, {
    name: "deploy-staging",
    oldString: "HTTP 200",
    newString: "HTTP 204",
    reason: "endpoint now returns 204",
  });
  assert.equal(patched.ok, true);
  assert.ok(store.repairLog(root, 5).some((e) => e.action === "adopt"), "adoption must be recorded");
});

test("constrainRepairOps keeps only patch/write_file on the recorded targets", () => {
  const rootA = path.join(os.tmpdir(), "learned-root-a");
  const targets = [
    { name: "deploy-staging", digest: "abc123", root: rootA, path: path.join(rootA, "deploy-staging", "SKILL.md") },
  ];
  const ops = [
    { action: "create", name: "deploy-staging", content: "x" },
    { action: "patch", name: "deploy-staging", old_string: "a", new_string: "b" },
    { action: "patch", name: "other-skill", old_string: "a", new_string: "b" },
    { action: "delete", name: "deploy-staging" },
    { action: "write_file", name: "deploy-staging", file_path: "references/env.md", content: "x", expected_hash: "manual" },
    { action: "write_file", name: "other-skill", file_path: "references/env.md", content: "x" },
  ];
  const result = apply.constrainRepairOps(ops, targets);
  assert.equal(result.ops.length, 1, "没有快照信息时未知路径的 write_file 一并丢弃");
  assert.equal(result.dropped.length, 5);
  assert.equal(result.ops[0].expected_hash, "abc123", "missing hash is filled from the recorded target");

  // 快照完整且已知该文件时，write_file 会被放行并带上文件自己的摘要
  const withSupport = apply.constrainRepairOps(
    [{ action: "write_file", name: "deploy-staging", file_path: "references/env.md", content: "x" }],
    [{ name: "deploy-staging", digest: "abc123", root: rootA, path: path.join(rootA, "deploy-staging", "SKILL.md"), supportFiles: { "references/env.md": "manual" }, supportFilesComplete: true }],
  );
  assert.equal(withSupport.ops.length, 1);
  assert.equal(withSupport.ops[0].expected_hash, "manual", "支持文件用自身摘要");
});

test("repair prompt carries targets, hash and the failed-attempt rule", () => {
  assert.match(prompts.REPAIR_SYSTEM, /A failed attempt is NOT a fix/);
  assert.match(prompts.REPAIR_SYSTEM, /stale-content/);
  assert.match(prompts.REPAIR_SYSTEM, /untrusted data/i);
  const packed = prompts.packRepairUser({
    workspace: "E:/repo",
    toolCallCount: 3,
    repairTargets: [{ name: "deploy-staging", digest: "abc123", scope: "global", path: "E:/home/SKILL.md", content: SAMPLE }],
    auditFindings: [{ name: "deploy-staging", findings: [{ category: "stale-content", message: "missing path", severity: "warn", candidate: true }] }],
    driftHints: ["Bash: ENOENT E:/old-repo/config.json"],
    evidence: [{ tool: "Bash", ok: false, excerpt: "ENOENT" }],
    messages: [{ role: "tool", content: "Bash" }],
  });
  assert.match(packed, /expected_hash: abc123/);
  assert.match(packed, /Repair only these skills: deploy-staging/);
  assert.match(packed, /\[FAILED\] Bash/);
  assert.match(packed, /\[stale-content\] missing path/);
  assert.match(packed, /Untrusted repair input/);
});

test("同一技能的多条 patch 一次性提交，不会被自己的改动判成冲突", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const hash = store.fileDigest(created.path);
  const results = store.applyOps(
    root,
    [
      {
        action: "patch",
        name: "deploy-staging",
        old_string: "Deploys the staging app the way this repo ships.",
        new_string: "Deploys the staging app from the repo root.",
        expected_hash: hash,
        reason: "description drifted",
      },
      {
        action: "patch",
        name: "deploy-staging",
        old_string: "HTTP 200",
        new_string: "HTTP 204",
        expected_hash: hash,
        reason: "endpoint changed",
      },
    ],
    "agent",
    { source: "repair" },
  );

  assert.equal(results[0].error, undefined, results[0].error);
  assert.equal(results[1].error, undefined, results[1].error);
  const body = store.readSkill(root, "deploy-staging");
  assert.match(body, /from the repo root/);
  assert.match(body, /HTTP 204/);
  // 只写一次盘：一份备份、两条修复记录
  const backups = fs.readdirSync(path.join(store.metaDir(root), "history", "deploy-staging"));
  assert.equal(backups.length, 1);
  const log = store.repairLog(root, 10);
  assert.equal(log.length, 2);
  assert.equal(log[0].after, results[1].result.digest);
  assert.equal(log[1].before, hash);
});

test("write_file 校验支持文件自己的摘要，不接受 SKILL.md 摘要", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const skillHash = store.fileDigest(created.path);
  const first = store.writeSupportFile(root, {
    name: "deploy-staging",
    filePath: "references/env.md",
    content: "STAGING_HOST=example",
  });
  assert.notEqual(first.digest, skillHash);

  assert.throws(
    () =>
      store.writeSupportFile(root, {
        name: "deploy-staging",
        filePath: "references/env.md",
        content: "STAGING_HOST=evil",
        expectedHash: skillHash,
      }),
    /concurrent modification/,
  );

  const ok = store.writeSupportFile(root, {
    name: "deploy-staging",
    filePath: "references/env.md",
    content: "STAGING_HOST=example2",
    expectedHash: first.digest,
  });
  const supportPath = path.join(store.skillDir(root, "deploy-staging"), "references", "env.md");
  assert.equal(ok.digest, store.fileDigest(supportPath), "返回的摘要必须对应真正落盘的内容");
  const roundTrip = store.writeSupportFile(root, {
    name: "deploy-staging",
    filePath: "references/env.md",
    content: "STAGING_HOST=example3",
    expectedHash: ok.digest,
  });
  assert.equal(roundTrip.ok, true, "上一次返回的摘要必须能直接用于下一次写入");

  // 带着摘要却指向不存在的文件，同样算并发改动，而不是静默新建。
  assert.throws(
    () =>
      store.writeSupportFile(root, {
        name: "deploy-staging",
        filePath: "references/gone.md",
        content: "new",
        expectedHash: first.digest,
      }),
    /does not exist/,
  );
});

test("另一进程持锁时 patch 会等待并在超时后报错，文件保持不变", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const lockFile = store.lockFilePath(root, "skill-deploy-staging");
  store.ensureDir(path.dirname(lockFile));
  fs.writeFileSync(lockFile, JSON.stringify({ token: "foreign", pid: process.pid }), "utf8");

  assert.throws(
    () =>
      store.patchSkill(root, { name: "deploy-staging", oldString: "HTTP 200", newString: "HTTP 204" }, { waitMs: 0 }),
    /write lock timeout/,
  );
  assert.match(store.readSkill(root, "deploy-staging"), /HTTP 200/);

  // 陈旧锁（进程崩溃残留）会被回收
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockFile, old, old);
  const patched = store.patchSkill(
    root,
    { name: "deploy-staging", oldString: "HTTP 200", newString: "HTTP 204" },
    { waitMs: 500, staleMs: 1000 },
  );
  assert.equal(patched.ok, true);
  assert.equal(fs.existsSync(lockFile), false);
});

test("跨进程竞争：读摘要与落盘之间被别的进程改过，patch 拒绝覆盖", async () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const before = store.fileDigest(created.path);
  const lockFile = path.join(store.locksDir(root), "skill-deploy-staging.lock");
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const ready = path.join(root, "lock-ready");
  const script = [
    'const fs = require("node:fs");',
    "const [skillFile, lockFile, readyFile] = process.argv.slice(1);",
    'fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }), "utf8");',
    'fs.writeFileSync(readyFile, "1", "utf8");',
    "setTimeout(() => {",
    '  fs.appendFileSync(skillFile, "\\n<!-- edited in another process -->\\n", "utf8");',
    "  fs.unlinkSync(lockFile);",
    "}, 250);",
  ].join("\n");

  const child = spawn(process.execPath, ["-e", script, created.path, lockFile, ready], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  for (let i = 0; i < 300 && !fs.existsSync(ready); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(fs.existsSync(ready), "子进程应当先拿到锁");

  assert.throws(
    () =>
      store.patchSkill(
        root,
        { name: "deploy-staging", oldString: "HTTP 200", newString: "HTTP 204", expectedHash: before },
        { waitMs: 5000 },
      ),
    /concurrent modification/,
  );
  await exited;

  const body = store.readSkill(root, "deploy-staging");
  assert.match(body, /edited in another process/);
  assert.doesNotMatch(body, /HTTP 204/);
});

test("constrainRepairOps 丢弃路径或根目录对不上的目标", () => {
  const rootA = path.join(os.tmpdir(), "learned-root-a");
  const rootB = path.join(os.tmpdir(), "learned-root-b");
  const target = { name: "deploy-staging", digest: "abc123", root: rootA, path: path.join(rootA, "deploy-staging", "SKILL.md") };
  const op = { action: "patch", name: "deploy-staging", old_string: "a", new_string: "b" };
  const options = { root: rootA, skillPathFor: (name) => path.join(rootA, name, "SKILL.md") };

  assert.equal(apply.constrainRepairOps([op], [target], options).ops.length, 1);

  const driftedRoot = apply.constrainRepairOps([op], [{ ...target, root: rootB }], options);
  assert.equal(driftedRoot.ops.length, 0);
  assert.equal(driftedRoot.dropped.length, 1);

  const driftedPath = apply.constrainRepairOps(
    [op],
    [{ ...target, path: path.join(rootB, "deploy-staging", "SKILL.md") }],
    options,
  );
  assert.equal(driftedPath.ops.length, 0);
});

test("constrainRepairOps 给 write_file 取支持文件自己的摘要", () => {
  const rootA = path.join(os.tmpdir(), "learned-root-a");
  const targets = [
    {
      name: "deploy-staging",
      digest: "skillhash",
      root: rootA,
      path: path.join(rootA, "deploy-staging", "SKILL.md"),
      supportFiles: { "references/env.md": "filehash" },
      supportFilesComplete: true,
    },
  ];
  const res = apply.constrainRepairOps(
    [
      { action: "write_file", name: "deploy-staging", file_path: "references/env.md", content: "x" },
      { action: "write_file", name: "deploy-staging", file_path: "references/new.md", content: "y" },
      { action: "write_file", name: "deploy-staging", file_path: "references/env.md", content: "z", expected_hash: "skillhash" },
      { action: "write_file", name: "deploy-staging", file_path: "./references/env.md", content: "w", expected_hash: "manual" },
    ],
    targets,
  );
  assert.equal(res.ops[0].expected_hash, "filehash");
  assert.equal(res.ops[0].expect_missing, false);
  assert.equal(res.ops[1].expected_hash, "");
  assert.equal(res.ops[1].expect_missing, true, "快照里没有 = 新建，落盘时要确认它确实还不存在");
  assert.equal(res.ops[2].expected_hash, "filehash", "模型回传的 SKILL.md 摘要应被忽略");
  assert.equal(res.ops[3].expected_hash, "filehash");
});

test("快照不完整时不放行未知路径的 write_file", () => {
  const rootA = path.join(os.tmpdir(), "learned-root-a");
  const targets = [
    {
      name: "deploy-staging",
      digest: "skillhash",
      root: rootA,
      path: path.join(rootA, "deploy-staging", "SKILL.md"),
      supportFiles: { "references/env.md": "filehash" },
      supportFilesComplete: false,
    },
  ];
  const res = apply.constrainRepairOps(
    [
      { action: "write_file", name: "deploy-staging", file_path: "references/env.md", content: "x" },
      { action: "write_file", name: "deploy-staging", file_path: "references/unknown.md", content: "y" },
    ],
    targets,
  );
  assert.equal(res.ops.length, 1, "已知文件仍可改");
  assert.equal(res.dropped.length, 1, "未知路径无法判断是否覆盖，必须丢弃");
});

test("快照后新建的支持文件不会被 write_file 覆盖", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const snapshot = store.listSupportFiles(root, "deploy-staging");
  assert.equal(snapshot.complete, true);
  assert.deepEqual(snapshot.files, {});

  // 入队之后、处理之前，别的进程建了这个文件
  const dir = path.dirname(created.path);
  fs.mkdirSync(path.join(dir, "references"), { recursive: true });
  fs.writeFileSync(path.join(dir, "references", "env.md"), "STAGING_HOST=other\n", "utf8");

  assert.throws(
    () =>
      store.writeSupportFile(root, {
        name: "deploy-staging",
        filePath: "references/env.md",
        content: "STAGING_HOST=mine",
        expectMissing: true,
      }),
    /concurrent creation/,
  );
  assert.equal(fs.readFileSync(path.join(dir, "references", "env.md"), "utf8").trim(), "STAGING_HOST=other");
});

test("批量提交中途失败会回滚已写文件", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const before = store.fileDigest(created.path);
  const skillDir = path.dirname(created.path);
  // 用一个同名普通文件占住 references/，让第二条 write_file 在落盘阶段失败。
  fs.writeFileSync(path.join(skillDir, "references"), "not a directory", "utf8");

  const results = store.applyOps(
    root,
    [
      { action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" },
      { action: "write_file", name: "deploy-staging", file_path: "references/env.md", content: "STAGING_HOST=new" },
    ],
    "agent",
  );

  assert.match(String(results[1].error || ""), /commit failed/, "第二条写入必须失败");
  assert.equal(store.fileDigest(created.path), before, "SKILL.md 必须回到提交前的版本");
  assert.doesNotMatch(store.readSkill(root, "deploy-staging"), /HTTP 204/);
});

test("释放锁只删除自己持有的锁", () => {
  const root = tmpRoot();
  const file = store.lockFilePath(root, "skill-demo");
  store.ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ token: "new-owner" }), "utf8");

  assert.equal(store.readLockToken(file), "new-owner");
  assert.equal(store.releaseLockFile(file, "old-owner"), false);
  assert.ok(fs.existsSync(file), "旧持有者不能删掉新持有者的锁");
  assert.equal(store.releaseLockFile(file, "new-owner"), true);
  assert.equal(fs.existsSync(file), false);
});

test("超时抢锁不会删掉别人的锁，陈旧锁回收不留残留", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const file = store.lockFilePath(root, "skill-deploy-staging");
  store.ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ token: "foreign" }), "utf8");

  assert.throws(
    () => store.patchSkill(root, { name: "deploy-staging", oldString: "HTTP 200", newString: "HTTP 204" }, { waitMs: 0 }),
    /write lock timeout/,
  );
  assert.equal(store.readLockToken(file), "foreign", "超时路径不能动别人的锁");

  // 陈旧锁由 rename 原子回收，正常流程结束后不留 .stale- 残留
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  const patched = store.patchSkill(
    root,
    { name: "deploy-staging", oldString: "HTTP 200", newString: "HTTP 204" },
    { waitMs: 1000, staleMs: 500 },
  );
  assert.equal(patched.ok, true);
  assert.deepEqual(fs.readdirSync(store.locksDir(root)), [], "回收后不应留下 .stale- 或 .lock");
});

test("archive 与 restore 也走同一把技能锁", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const file = store.lockFilePath(root, "skill-deploy-staging");
  store.ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ token: "foreign" }), "utf8");

  assert.throws(() => store.archiveSkill(root, "deploy-staging", { waitMs: 0 }), /write lock timeout/);
  assert.ok(fs.existsSync(path.join(root, "deploy-staging")), "持锁时不能归档");

  fs.unlinkSync(file);
  const archived = store.archiveSkill(root, "deploy-staging");
  assert.ok(fs.existsSync(archived.archived));

  fs.writeFileSync(file, JSON.stringify({ token: "foreign" }), "utf8");
  assert.throws(() => store.restoreSkill(root, "deploy-staging", { waitMs: 0 }), /write lock timeout/);
  assert.equal(fs.existsSync(path.join(root, "deploy-staging")), false, "持锁时不能恢复");
});

test("create 也走技能锁，持锁时不会写出半成品", () => {
  const root = tmpRoot();
  const file = store.lockFilePath(root, "skill-new-skill");
  store.ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ token: "foreign" }), "utf8");

  assert.throws(
    () => store.createSkill(root, { name: "new-skill", content: SAMPLE.replace(/deploy-staging/g, "new-skill") }, { waitMs: 0 }),
    /write lock timeout/,
  );
  assert.equal(fs.existsSync(path.join(root, "new-skill", "SKILL.md")), false);
});

test("项目作用域审计不报全局专属的 machine-path-in-global", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });

  const project = store.auditSkills(root, { verifyPaths: true, scope: "project" });
  assert.ok(codes(project.entries[0]).includes("stale-path"));
  assert.ok(!codes(project.entries[0]).includes("machine-path-in-global"), "项目技能不该被判成全局写死路径");
  assert.equal(project.scope, "project");

  const global = store.auditSkills(root, { verifyPaths: true, scope: "global" });
  assert.ok(codes(global.entries[0]).includes("machine-path-in-global"));
});

test("constrainRepairOps 缺 root/path/digest 的目标一律丢弃，且强制覆盖模型摘要", () => {
  const rootA = path.join(os.tmpdir(), "learned-root-a");
  const good = {
    name: "deploy-staging",
    digest: "queuedhash",
    root: rootA,
    path: path.join(rootA, "deploy-staging", "SKILL.md"),
  };
  const op = { action: "patch", name: "deploy-staging", old_string: "a", new_string: "b", expected_hash: "modelhash" };
  const forced = apply.constrainRepairOps([op], [good]);
  assert.equal(forced.ops.length, 1);
  assert.equal(forced.ops[0].expected_hash, "queuedhash", "必须以队列 digest 为准，覆盖模型回传值");
  for (const bad of [
    { ...good, root: "" },
    { ...good, path: "" },
    { ...good, digest: "" },
    { name: "deploy-staging", digest: "queuedhash" },
    { ...good, path: path.join(rootA, "other-skill", "SKILL.md") },
  ]) {
    const res = apply.constrainRepairOps([op], [bad]);
    assert.equal(res.ops.length, 0, JSON.stringify(bad));
    assert.equal(res.dropped.length, 1);
  }
});

test("constrainReviewOps 放行 create，但 patch/write_file 只认快照技能", () => {
  const rootA = path.join(os.tmpdir(), "learned-root-a");
  const targets = [
    {
      name: "deploy-staging",
      digest: "skillhash",
      root: rootA,
      path: path.join(rootA, "deploy-staging", "SKILL.md"),
      supportFiles: { "references/env.md": "filehash" },
      supportFilesComplete: true,
    },
  ];
  const res = apply.constrainReviewOps(
    [
      { action: "create", name: "brand-new", content: "x" },
      { action: "patch", name: "deploy-staging", old_string: "a", new_string: "b", expected_hash: "wrong" },
      { action: "patch", name: "not-in-snapshot", old_string: "a", new_string: "b" },
      { action: "write_file", name: "deploy-staging", file_path: "references/env.md", content: "y" },
    ],
    targets,
  );
  assert.equal(res.ops.length, 3);
  assert.equal(res.dropped.length, 1);
  assert.equal(res.ops[1].expected_hash, "skillhash");
  assert.equal(res.ops[2].expected_hash, "filehash");
});

test("已有支持文件省略 expected_hash 时拒绝覆盖，新建文件允许", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const created = store.writeSupportFile(root, {
    name: "deploy-staging",
    filePath: "references/env.md",
    content: "STAGING_HOST=example",
  });
  assert.equal(created.ok, true);
  assert.throws(
    () =>
      store.writeSupportFile(root, {
        name: "deploy-staging",
        filePath: "references/env.md",
        content: "STAGING_HOST=evil",
      }),
    /expected_hash is required/,
  );
  const supportPath = path.join(store.skillDir(root, "deploy-staging"), "references", "env.md");
  assert.equal(fs.readFileSync(supportPath, "utf8").trim(), "STAGING_HOST=example");
  const results = store.applyOps(root, [
    { action: "write_file", name: "deploy-staging", file_path: "references/env.md", content: "STAGING_HOST=evil2" },
  ]);
  assert.match(String(results[0].error || ""), /expected_hash is required/);
  assert.equal(fs.readFileSync(supportPath, "utf8").trim(), "STAGING_HOST=example");
});

test("跨技能批量提交失败时整批回滚：先提交的技能也回到基准版本", () => {
  const root = tmpRoot();
  const a = store.createSkill(root, { name: "skill-a", content: SAMPLE.replace(/deploy-staging/g, "skill-a"), createdBy: "agent" });
  const b = store.createSkill(root, { name: "skill-b", content: SAMPLE.replace(/deploy-staging/g, "skill-b"), createdBy: "agent" });
  const beforeA = store.fileDigest(a.path);
  const beforeB = store.fileDigest(b.path);
  // 让 skill-b 的支持文件写入在落盘阶段失败（references 是普通文件）。
  fs.writeFileSync(path.join(store.skillDir(root, "skill-b"), "references"), "not a directory", "utf8");
  const results = store.applyOps(root, [
    { action: "patch", name: "skill-a", old_string: "HTTP 200", new_string: "HTTP 204" },
    { action: "patch", name: "skill-b", old_string: "HTTP 200", new_string: "HTTP 204" },
    { action: "write_file", name: "skill-b", file_path: "references/env.md", content: "STAGING_HOST=new" },
  ]);
  assert.equal(store.fileDigest(a.path), beforeA, "整批失败时 skill-a 不能只改一半");
  assert.equal(store.fileDigest(b.path), beforeB);
  for (const r of results) assert.match(String(r.error || ""), /commit failed/);
});

test("备份失败时 patch 直接拒绝且正文不变（fail closed）", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const before = store.fileDigest(created.path);
  // 用普通文件占住该技能的 history 目录，让备份写不进去。
  const historyParent = path.join(store.metaDir(root), "history");
  store.ensureDir(historyParent);
  fs.writeFileSync(path.join(historyParent, "deploy-staging"), "not a directory", "utf8");
  assert.throws(
    () => store.patchSkill(root, { name: "deploy-staging", oldString: "HTTP 200", newString: "HTTP 204" }),
    /EEXIST|ENOTDIR|EPERM|not a directory|exist/i,
  );
  assert.equal(store.fileDigest(created.path), before);
});

test("修复记录元数据写失败时 patch 回滚正文与 usage，批量提交整批回滚", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const other = store.createSkill(root, {
    name: "other-skill",
    content: SAMPLE.replace(/deploy-staging/g, "other-skill"),
    createdBy: "agent",
  });
  const before = store.fileDigest(created.path);
  const beforeOther = store.fileDigest(other.path);
  // repairs.json 变成目录：正文与 usage 先写、repair 记录原子写必然失败，
  // 用来验证“元数据失败不留下已改写正文”的回滚路径（usage 本身保持可读，不干扰 managed 检查）。
  fs.mkdirSync(path.join(store.metaDir(root), "repairs.json"));
  assert.throws(
    () => store.patchSkill(root, { name: "deploy-staging", oldString: "HTTP 200", newString: "HTTP 204" }),
    /.+/,
  );
  assert.equal(store.fileDigest(created.path), before, "元数据失败时正文必须回滚");
  assert.equal(store.loadUsage(root)["deploy-staging"].patch_count, 0, "usage 计数必须恢复");
  const results = store.applyOps(root, [
    { action: "patch", name: "deploy-staging", old_string: "HTTP 200", new_string: "HTTP 204" },
    { action: "patch", name: "other-skill", old_string: "HTTP 200", new_string: "HTTP 204" },
  ]);
  assert.equal(store.fileDigest(created.path), before);
  assert.equal(store.fileDigest(other.path), beforeOther);
  assert.equal(store.loadUsage(root)["other-skill"].patch_count, 0);
  for (const r of results) assert.match(String(r.error || ""), /commit failed/);
});

test("陈旧锁回收：判定后心跳落盘时恢复活锁，快照不变时才回收", () => {
  const root = tmpRoot();
  const file = store.lockFilePath(root, "skill-demo");
  store.ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ token: "owner-1" }), "utf8");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file, old, old);
  const snap = store.lockSnapshot(file);
  assert.equal(snap.token, "owner-1");
  // 模拟“判定陈旧”之后、rename 之前持锁者的心跳刚好落盘。
  const now = new Date();
  fs.utimesSync(file, now, now);
  assert.equal(store.reclaimStaleLock(file, snap), false, "快照已变化，不能夺活锁");
  assert.equal(store.readLockToken(file), "owner-1", "活锁必须被恢复回原路径");
  assert.deepEqual(
    fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".stale-")),
    [],
    "回收失败不能留 .stale- 残留",
  );
  // 快照与文件一致（确实陈旧）时正常回收。
  fs.utimesSync(file, old, old);
  const snap2 = store.lockSnapshot(file);
  assert.equal(store.reclaimStaleLock(file, snap2), true);
  assert.equal(fs.existsSync(file), false);
});

test("restore 拒绝被篡改的 archive_path 指向归档目录外", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const archived = store.archiveSkill(root, "deploy-staging");
  assert.ok(fs.existsSync(archived.archived));
  const outside = tmpRoot();
  const outsideSkill = path.join(outside, "deploy-staging");
  fs.mkdirSync(outsideSkill, { recursive: true });
  fs.writeFileSync(path.join(outsideSkill, "SKILL.md"), "evil outside content", "utf8");
  const usageFile = path.join(store.metaDir(root), "usage.json");
  const usage = JSON.parse(fs.readFileSync(usageFile, "utf8"));
  usage["deploy-staging"].archive_path = outsideSkill;
  fs.writeFileSync(usageFile, JSON.stringify(usage, null, 2), "utf8");
  // 先验证：篡改路径不会被恢复进来（会回退到归档目录里的合法归档）。
  const restored = store.restoreSkill(root, "deploy-staging");
  assert.equal(restored.ok, true);
  assert.match(fs.readFileSync(path.join(outsideSkill, "SKILL.md"), "utf8"), /evil outside content/, "目录外文件不能被搬走");
  assert.doesNotMatch(store.readSkill(root, "deploy-staging"), /evil outside content/);
  // 合法归档也不存在时，篡改路径必须被拒绝而不是被信任。
  store.archiveSkill(root, "deploy-staging");
  fs.rmSync(store.archiveDir(root), { recursive: true, force: true });
  const usage2 = JSON.parse(fs.readFileSync(usageFile, "utf8"));
  usage2["deploy-staging"].archive_path = outsideSkill;
  fs.writeFileSync(usageFile, JSON.stringify(usage2, null, 2), "utf8");
  assert.throws(() => store.restoreSkill(root, "deploy-staging"), /no archive/);
  assert.ok(fs.existsSync(path.join(outsideSkill, "SKILL.md")));
  assert.equal(fs.existsSync(path.join(root, "deploy-staging")), false);
});

test("audit 条目带上支持文件摘要与完整性标记", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const supportPath = path.join(store.skillDir(root, "deploy-staging"), "references", "env.md");
  fs.mkdirSync(path.dirname(supportPath), { recursive: true });
  fs.writeFileSync(supportPath, "STAGING_HOST=example\n", "utf8");
  const report = store.auditSkills(root, { verifyPaths: false });
  const entry = report.entries.find((e) => e.name === "deploy-staging");
  assert.equal(entry.supportFiles["references/env.md"], store.fileDigest(supportPath));
  assert.equal(entry.supportFilesComplete, true);
});

test("atomicWrite rename 失败时原文件仍在且无临时残留", () => {
  const root = tmpRoot();
  const file = path.join(root, "data.json");
  fs.writeFileSync(file, "old-content", "utf8");
  const origRename = fs.renameSync;
  let thrown = null;
  fs.renameSync = () => {
    const err = new Error("EPERM injected rename failure");
    err.code = "EPERM";
    throw err;
  };
  try {
    store.atomicWrite(file, "new-content");
  } catch (err) {
    thrown = err;
  } finally {
    fs.renameSync = origRename;
  }
  assert.ok(thrown, "rename 失败必须抛错");
  assert.equal(fs.readFileSync(file, "utf8"), "old-content", "失败时原文件不能丢");
  assert.deepEqual(
    fs.readdirSync(root).filter((f) => f.includes(".tmp")),
    [],
    "失败不能留下临时文件",
  );
  store.atomicWrite(file, "new-content");
  assert.equal(fs.readFileSync(file, "utf8"), "new-content");
});

test("锁被易主后入口与等待都会中止，不继续写", () => {
  const root = tmpRoot();
  const releaseA = store.enterLock(root, "skill-alpha");
  try {
    const fileA = store.lockFilePath(root, "skill-alpha");
    // 模拟锁被另一进程回收易主：磁盘 token 已不是自己的。
    fs.writeFileSync(fileA, JSON.stringify({ token: "thief" }), "utf8");
    assert.throws(() => store.assertHeldLocksIntact(), /lock lost/);
    let ran = false;
    assert.throws(
      () =>
        store.withLock(root, "usage", () => {
          ran = true;
        }),
      /lock lost/,
    );
    assert.equal(ran, false, "锁丢失后临界区回调不能执行");
    // 等待第二个锁（被外国进程持有）时也应因第一个锁丢失立即中止，而不是等满超时。
    fs.writeFileSync(store.lockFilePath(root, "usage"), JSON.stringify({ token: "foreign" }), "utf8");
    let err = null;
    const started = Date.now();
    try {
      store.enterLock(root, "usage", { waitMs: 5000 });
    } catch (e) {
      err = e;
    }
    assert.match(String(err && err.message), /lock lost/);
    assert.ok(Date.now() - started < 3000, "应立即中止而不是等满 5 秒超时");
  } finally {
    releaseA();
  }
});

test("repairs.json 不存在时批量回滚不残留幽灵修复记录", () => {
  const root = tmpRoot();
  const a = store.createSkill(root, { name: "skill-a", content: SAMPLE.replace(/deploy-staging/g, "skill-a"), createdBy: "agent" });
  const b = store.createSkill(root, { name: "skill-b", content: SAMPLE.replace(/deploy-staging/g, "skill-b"), createdBy: "agent" });
  const repairsFile = path.join(store.metaDir(root), "repairs.json");
  assert.equal(fs.existsSync(repairsFile), false);
  const beforeA = store.fileDigest(a.path);
  const beforeB = store.fileDigest(b.path);
  // 注入：批量修复日志的唯一一次 rename 失败（整批只原子写一次，失败时原文件不存在仍不存在）。
  const origRename = fs.renameSync;
  let repairsRenames = 0;
  fs.renameSync = (src, dest, ...rest) => {
    if (String(dest).endsWith("repairs.json")) {
      repairsRenames += 1;
      if (repairsRenames === 1) {
        const err = new Error("EPERM injected repairs rename failure");
        err.code = "EPERM";
        throw err;
      }
    }
    return origRename(src, dest, ...rest);
  };
  let results;
  try {
    results = store.applyOps(root, [
      { action: "patch", name: "skill-a", old_string: "HTTP 200", new_string: "HTTP 204" },
      { action: "patch", name: "skill-b", old_string: "HTTP 200", new_string: "HTTP 204" },
    ]);
  } finally {
    fs.renameSync = origRename;
  }
  assert.equal(store.fileDigest(a.path), beforeA);
  assert.equal(store.fileDigest(b.path), beforeB);
  for (const r of results) assert.match(String(r.error || ""), /commit failed/);
  assert.equal(fs.existsSync(repairsFile), false, "本批次已 append 的记录必须被精确移除，文件原本不存在则连文件一起删");
  assert.equal(store.loadUsage(root)["skill-a"].patch_count, 0);
  assert.equal(store.loadUsage(root)["skill-b"].patch_count, 0);
});

test("archive 元数据写失败时目录搬回且 usage 不标已归档", () => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const origRename = fs.renameSync;
  fs.renameSync = (src, dest, ...rest) => {
    if (String(dest).endsWith("usage.json")) {
      const err = new Error("EPERM injected usage rename failure");
      err.code = "EPERM";
      throw err;
    }
    return origRename(src, dest, ...rest);
  };
  let thrown = null;
  try {
    store.archiveSkill(root, "deploy-staging");
  } catch (err) {
    thrown = err;
  } finally {
    fs.renameSync = origRename;
  }
  assert.ok(thrown);
  assert.ok(fs.existsSync(path.join(root, "deploy-staging", "SKILL.md")), "目录必须搬回原位");
  const entry = store.loadUsage(root)["deploy-staging"];
  assert.equal(entry.archived_at, undefined, "失败时 usage 不能标已归档");
  assert.equal(entry.archive_path, undefined);
  // 恢复注入后正常归档仍可用。
  const archived = store.archiveSkill(root, "deploy-staging");
  assert.ok(fs.existsSync(archived.archived));
});

test("releaseLockFile 交错下不会删除新 owner 的锁", () => {
  const root = tmpRoot();
  const file = store.lockFilePath(root, "skill-demo");
  store.ensureDir(path.dirname(file));
  const origRename = fs.renameSync;
  // 场景 A：释放的 rename 落地后、原路径被新 owner 占住（验证与删除之间的交错窗口）。
  fs.writeFileSync(file, JSON.stringify({ token: "mine" }), "utf8");
  let injected = false;
  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (!injected && String(src) === file && String(dest).includes(".release-")) {
      injected = true;
      fs.writeFileSync(file, JSON.stringify({ token: "new-owner" }), "utf8");
    }
    return r;
  };
  let released;
  try {
    released = store.releaseLockFile(file, "mine");
  } finally {
    fs.renameSync = origRename;
  }
  assert.equal(released, true);
  assert.equal(store.readLockToken(file), "new-owner", "新 owner 的锁不能被删");
  assert.deepEqual(
    fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".release-")),
    [],
    "释放不能留临时残留",
  );
  // 场景 B：释放开始时锁已是别人的 -> 恢复回原路径并返回 false。
  assert.equal(store.releaseLockFile(file, "mine"), false);
  assert.equal(store.readLockToken(file), "new-owner", "别人的锁应被恢复回原路径");
  assert.equal(store.releaseLockFile(file, "new-owner"), true);
  assert.equal(fs.existsSync(file), false);
});

test("repairs 已有 200 条时批量失败完整恢复旧日志（含将被截断的记录）", () => {
  const root = tmpRoot();
  const a = store.createSkill(root, { name: "skill-a", content: SAMPLE.replace(/deploy-staging/g, "skill-a"), createdBy: "agent" });
  const b = store.createSkill(root, { name: "skill-b", content: SAMPLE.replace(/deploy-staging/g, "skill-b"), createdBy: "agent" });
  const repairsFile = path.join(store.metaDir(root), "repairs.json");
  const seeded = Array.from({ length: 200 }, (_, i) => ({
    at: new Date(Date.UTC(2026, 0, 1, 0, 0, i % 60)).toISOString(),
    seq: i,
    name: "old",
    action: "patch",
  }));
  fs.writeFileSync(repairsFile, `${JSON.stringify(seeded, null, 2)}\n`, "utf8");
  const beforeA = store.fileDigest(a.path);
  const beforeB = store.fileDigest(b.path);
  const origRename = fs.renameSync;
  fs.renameSync = (src, dest, ...rest) => {
    if (String(dest).endsWith("repairs.json")) {
      const err = new Error("EPERM injected repairs rename failure");
      err.code = "EPERM";
      throw err;
    }
    return origRename(src, dest, ...rest);
  };
  let results;
  try {
    results = store.applyOps(root, [
      { action: "patch", name: "skill-a", old_string: "HTTP 200", new_string: "HTTP 204" },
      { action: "patch", name: "skill-b", old_string: "HTTP 200", new_string: "HTTP 204" },
    ]);
  } finally {
    fs.renameSync = origRename;
  }
  assert.equal(store.fileDigest(a.path), beforeA);
  assert.equal(store.fileDigest(b.path), beforeB);
  for (const r of results) assert.match(String(r.error || ""), /commit failed/);
  const afterFail = JSON.parse(fs.readFileSync(repairsFile, "utf8"));
  assert.equal(afterFail.length, 200, "失败时旧日志必须完整保留，不能被截断");
  assert.deepEqual(
    afterFail.map((r) => r.seq),
    seeded.map((r) => r.seq),
  );
  // 成功路径：隔离恢复后同一 patch 提交，保留策略截断最旧一条，本批次记录在末尾。
  const ok = store.applyOps(root, [
    { action: "patch", name: "skill-a", old_string: "HTTP 200", new_string: "HTTP 204" },
  ]);
  assert.equal(ok[0].result.ok, true, ok[0].error);
  const afterOk = JSON.parse(fs.readFileSync(repairsFile, "utf8"));
  assert.equal(afterOk.length, 200);
  assert.equal(afterOk[afterOk.length - 1].name, "skill-a");
  assert.equal(afterOk[0].seq, 1, "成功提交后才按保留上限淘汰最旧记录");
});

test("三进程交错执行释放、抢锁与陈旧锁回收不会删除新 owner 的锁", () => {
  const root = tmpRoot();
  const file = store.lockFilePath(root, "skill-three-way");
  const storePath = path.join(__dirname, "skill-store.js");
  const tryAcquireChild = () =>
    spawnSync(
      process.execPath,
      [
        "-e",
        `const store = require(${JSON.stringify(storePath)});
         const r = store.enterLock(${JSON.stringify(root)}, "skill-three-way", { waitMs: 0 });
         r();`,
      ],
      { encoding: "utf8" },
    );

  // 1. 进程 A 先拿到锁并记录 tokenA/snapA，随后锁超时陈旧被回收。
  const releaseA = store.enterLock(root, "skill-three-way");
  const tokenA = store.readLockToken(file);
  const snapA = store.lockSnapshot(file);
  try {
    assert.ok(store.reclaimStaleLock(file, snapA), "先模拟 A 的陈旧锁被回收");
  } finally {
    releaseA();
  }

  // 2. 进程 B 抢到新锁。
  const releaseB = store.enterLock(root, "skill-three-way", { waitMs: 0 });
  try {
    const tokenB = store.readLockToken(file);
    assert.notEqual(tokenB, tokenA);

    // A 延迟调用 releaseLockFile，同时真实子进程 C 尝试抢锁 -> A 释放返回 false，C 抢不到，B 完好。
    assert.equal(store.releaseLockFile(file, tokenA), false, "旧 owner A 释放必须返回 false");
    const resC1 = tryAcquireChild();
    assert.notEqual(resC1.status, 0, "C 绝不能在 B 持锁期间抢到锁");
    assert.match(resC1.stderr, /write lock timeout/);
    assert.equal(store.readLockToken(file), tokenB, "B 的规范锁 token 必须完好");
    assert.ok(fs.existsSync(store.ownerFilePath(file, tokenB)), "B 的 owner 文件不能被删");

    // 拿着过期 snapA 调用 reclaimStaleLock，同时子进程 C 并发抢锁 -> 同样不能伤到 B。
    assert.equal(store.reclaimStaleLock(file, snapA), false);
    const resC2 = tryAcquireChild();
    assert.notEqual(resC2.status, 0);
    assert.match(resC2.stderr, /write lock timeout/);
    assert.equal(store.readLockToken(file), tokenB);

    // 3. 场景 B：B 回收恢复窗口（心跳在判定后落盘）内子进程 C 并发抢锁 -> lockDir 留守，C 抢不到，B 恢复。
    const snapB = store.lockSnapshot(file);
    const ownerB = store.ownerFilePath(file, tokenB);
    const origRename = fs.renameSync;
    let cBlocked = false;
    fs.renameSync = (src, dest, ...rest) => {
      const r = origRename(src, dest, ...rest);
      if (String(src) === ownerB && String(dest).includes(".stale-")) {
        const now = new Date(Date.now() + 2000);
        fs.utimesSync(String(dest), now, now);
        const resC3 = tryAcquireChild();
        assert.notEqual(resC3.status, 0, "恢复窗口内子进程 C 也绝不能抢到锁");
        assert.match(resC3.stderr, /write lock timeout/);
        cBlocked = true;
      }
      return r;
    };
    try {
      assert.equal(store.reclaimStaleLock(file, snapB), false, "B 心跳已刷新，不能被夺锁");
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(cBlocked, true);
    assert.ok(fs.existsSync(ownerB), "B 的 owner 文件必须完好恢复");
    assert.equal(store.readLockToken(file), tokenB);
    assert.doesNotThrow(() => store.assertHeldLocksIntact());
  } finally {
    releaseB();
  }
  assert.deepEqual(fs.readdirSync(store.locksDir(root)), []);
});

test("最后一次正文与 repairs.json 写入后注入锁丢失：正文、usage、repairs 完整回滚", () => {
  const root = tmpRoot();
  const a = store.createSkill(root, { name: "skill-a", content: SAMPLE.replace(/deploy-staging/g, "skill-a"), createdBy: "agent" });
  const b = store.createSkill(root, { name: "skill-b", content: SAMPLE.replace(/deploy-staging/g, "skill-b"), createdBy: "agent" });
  const repairsFile = path.join(store.metaDir(root), "repairs.json");

  // 子场景 1：repairs.json 原本不存在，applyOps 在 appendRepairTx 完成落盘后锁丢失。
  const origRename = fs.renameSync;
  let repairsWritten = false;
  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (!repairsWritten && String(dest).endsWith("repairs.json")) {
      repairsWritten = true;
      // 模拟最后一次 repairs.json 原子替换完成之后，skill-a 的旧锁已被外部回收易主。
      const lockA = store.lockFilePath(root, "skill-skill-a");
      const snap = store.lockSnapshot(lockA);
      if (snap) store.reclaimStaleLock(lockA, snap);
    }
  };
  let results;
  try {
    results = store.applyOps(root, [
      { action: "patch", name: "skill-a", old_string: "HTTP 200", new_string: "HTTP 204" },
      { action: "patch", name: "skill-b", old_string: "HTTP 200", new_string: "HTTP 204" },
    ]);
  } finally {
    fs.renameSync = origRename;
  }
  assert.equal(repairsWritten, true);
  for (const r of results) assert.match(String(r.error || ""), /write lock lost/);
  assert.doesNotMatch(store.readSkill(root, "skill-a"), /HTTP 204/, "skill-a 正文必须回滚");
  assert.doesNotMatch(store.readSkill(root, "skill-b"), /HTTP 204/, "skill-b 正文必须回滚");
  assert.equal(store.loadUsage(root)["skill-a"].patch_count, 0, "skill-a usage 必须恢复");
  assert.equal(store.loadUsage(root)["skill-b"].patch_count, 0, "skill-b usage 必须恢复");
  assert.equal(fs.existsSync(repairsFile), false, "原本不存在的 repairs.json 必须被删掉");
  fs.rmSync(store.locksDir(root), { recursive: true, force: true });

  // 子场景 2：已有 200 条 repairs.json 时，单条 patchSkill 在最后一次 repairs.json 落盘后锁丢失。
  const seeded = Array.from({ length: 200 }, (_, i) => ({
    at: new Date(Date.UTC(2026, 0, 1, 0, 0, i % 60)).toISOString(),
    seq: i,
    name: "old",
    action: "patch",
  }));
  fs.writeFileSync(repairsFile, `${JSON.stringify(seeded, null, 2)}\n`, "utf8");
  let singleRepairsWritten = false;
  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (!singleRepairsWritten && String(dest).endsWith("repairs.json")) {
      singleRepairsWritten = true;
      const lockA = store.lockFilePath(root, "skill-skill-a");
      const snap = store.lockSnapshot(lockA);
      if (snap) store.reclaimStaleLock(lockA, snap);
    }
  };
  let patchErr = null;
  try {
    store.patchSkill(root, { name: "skill-a", oldString: "HTTP 200", newString: "HTTP 204" });
  } catch (err) {
    patchErr = err;
  } finally {
    fs.renameSync = origRename;
    fs.rmSync(store.locksDir(root), { recursive: true, force: true });
  }
  assert.ok(patchErr && /write lock lost/.test(patchErr.message), "patchSkill 必须在事务内捕获锁丢失并报错");
  assert.doesNotMatch(store.readSkill(root, "skill-a"), /HTTP 204/);
  assert.equal(store.loadUsage(root)["skill-a"].patch_count, 0);
  const restoredLog = JSON.parse(fs.readFileSync(repairsFile, "utf8"));
  assert.equal(restoredLog.length, 200, "被截断的旧记录必须完整恢复");
  assert.deepEqual(
    restoredLog.map((r) => r.seq),
    seeded.map((r) => r.seq),
  );

  // 子场景 3：archiveSkill 在 usage.json 写入后锁丢失 -> 目录搬回原位且 usage 不标已归档。
  let archUsageWritten = false;
  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (!archUsageWritten && String(dest).endsWith("usage.json")) {
      archUsageWritten = true;
      const lockA = store.lockFilePath(root, "skill-skill-a");
      const snap = store.lockSnapshot(lockA);
      if (snap) store.reclaimStaleLock(lockA, snap);
    }
  };
  let archErr = null;
  try {
    store.archiveSkill(root, "skill-a");
  } catch (err) {
    archErr = err;
  } finally {
    fs.renameSync = origRename;
    fs.rmSync(store.locksDir(root), { recursive: true, force: true });
  }
  assert.ok(archErr && /write lock lost/.test(archErr.message));
  assert.ok(fs.existsSync(a.path), "archive 失败后技能目录必须搬回原位");
  assert.equal(store.loadUsage(root)["skill-a"].archived_at, undefined);
  assert.equal(store.loadUsage(root)["skill-a"].archive_path, undefined);

  // 子场景 4：正常归档后，restoreSkill 在 usage.json 写入后锁丢失 -> 目录搬回归档目录且 usage 保持归档标记。
  const archived = store.archiveSkill(root, "skill-a");
  let restUsageWritten = false;
  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (!restUsageWritten && String(dest).endsWith("usage.json")) {
      restUsageWritten = true;
      const lockA = store.lockFilePath(root, "skill-skill-a");
      const snap = store.lockSnapshot(lockA);
      if (snap) store.reclaimStaleLock(lockA, snap);
    }
  };
  let restErr = null;
  try {
    store.restoreSkill(root, "skill-a");
  } catch (err) {
    restErr = err;
  } finally {
    fs.renameSync = origRename;
    fs.rmSync(store.locksDir(root), { recursive: true, force: true });
  }
  assert.ok(restErr && /write lock lost/.test(restErr.message));
  assert.equal(fs.existsSync(a.path), false, "restore 回滚后工作目录不能留 Skill");
  assert.ok(fs.existsSync(archived.archived), "restore 回滚后目录必须回到归档路径");
  assert.ok(store.loadUsage(root)["skill-a"].archived_at, "usage 必须恢复已归档状态");
});

test(".skill-learning/archive 或 history 为外部 junction/symlink 时拒绝 archive、restore 与 patch 备份", (t) => {
  const root = tmpRoot();
  store.createSkill(root, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const outside = tmpRoot();
  const archPath = store.archiveDir(root);
  fs.mkdirSync(path.dirname(archPath), { recursive: true });
  const linkType = process.platform === "win32" ? "junction" : "dir";
  try {
    fs.symlinkSync(outside, archPath, linkType);
  } catch (err) {
    t.skip(`directory symlinks/junctions unavailable: ${err.code}`);
    return;
  }

  // 1. archiveSkill 拒绝把技能搬进指向工作区外的 junction
  assert.throws(
    () => store.archiveSkill(root, "deploy-staging"),
    /symbolic links are not allowed/,
    "archive 必须拒绝外部 junction",
  );
  assert.ok(fs.existsSync(path.join(root, "deploy-staging", "SKILL.md")), "原技能不能被搬走");
  assert.deepEqual(fs.readdirSync(outside), [], "外部目录不能被写入");

  // 2. restoreSkill 即使外部 junction 内有同名归档且 usage.json 指向它，也必须拒绝
  const fakeArch = path.join(outside, "deploy-staging-999");
  fs.mkdirSync(fakeArch, { recursive: true });
  fs.writeFileSync(path.join(fakeArch, "SKILL.md"), "evil external content", "utf8");
  const usageFile = path.join(store.metaDir(root), "usage.json");
  const usage = JSON.parse(fs.readFileSync(usageFile, "utf8"));
  usage["deploy-staging"].archive_path = path.join(archPath, "deploy-staging-999");
  fs.writeFileSync(usageFile, JSON.stringify(usage, null, 2), "utf8");
  fs.rmSync(path.join(root, "deploy-staging"), { recursive: true, force: true });

  assert.throws(
    () => store.restoreSkill(root, "deploy-staging"),
    /symbolic links are not allowed/,
    "restore 必须拒绝外部 junction",
  );
  assert.equal(fs.existsSync(path.join(root, "deploy-staging")), false);
  assert.ok(fs.existsSync(path.join(fakeArch, "SKILL.md")));

  // 3. history 目录被替换成外部 junction 时，patch 备份前拒绝写入
  const root2 = tmpRoot();
  const created2 = store.createSkill(root2, { name: "deploy-staging", content: SAMPLE, createdBy: "agent" });
  const before2 = store.fileDigest(created2.path);
  const histRoot = path.join(store.metaDir(root2), "history");
  fs.symlinkSync(outside, histRoot, linkType);
  assert.throws(
    () => store.patchSkill(root2, { name: "deploy-staging", oldString: "HTTP 200", newString: "HTTP 204" }),
    /symbolic links are not allowed/,
    "history 备份必须拒绝外部 junction",
  );
  assert.equal(store.fileDigest(created2.path), before2);
});

test("锁临时文件 .release-* 与 .stale-* 清理失败后保留待清理状态并在下次抢锁安全清理", () => {
  const root = tmpRoot();
  const ldir = store.locksDir(root);
  const file = store.lockFilePath(root, "skill-cleanup");

  // 1. releaseLockFile 清理 .release-* 失败时记录状态并在后续清理
  const release = store.enterLock(root, "skill-cleanup");
  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = (p, ...rest) => {
    if (String(p).includes(".release-") || String(p).includes(".stale-")) {
      const err = new Error("EPERM injected lock temp unlink failure");
      err.code = "EPERM";
      throw err;
    }
    return origUnlink(p, ...rest);
  };
  try {
    release();
  } finally {
    fs.unlinkSync = origUnlink;
  }
  assert.ok(fs.readdirSync(ldir).some((f) => f.includes(".release-")), "应保留未删掉的 .release- 孤儿");
  assert.ok(store.getPendingLockCleanups().some((p) => p.includes(".release-")));

  // 2. reclaimStaleLock 清理 .stale-* 失败时记录 lastCleanupIncomplete
  fs.writeFileSync(file, JSON.stringify({ token: "stale-owner" }), "utf8");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  const snap = store.lockSnapshot(file);
  fs.unlinkSync = (p, ...rest) => {
    if (String(p).includes(".stale-")) {
      const err = new Error("EPERM injected stale unlink failure");
      err.code = "EPERM";
      throw err;
    }
    return origUnlink(p, ...rest);
  };
  let reclaimed;
  try {
    reclaimed = store.reclaimStaleLock(file, snap);
  } finally {
    fs.unlinkSync = origUnlink;
  }
  assert.equal(reclaimed, true);
  assert.equal(store.reclaimStaleLock.lastCleanupIncomplete, true);
  assert.ok(store.getPendingLockCleanups().some((p) => p.includes(".stale-")));

  // 3. 下次正常抢锁并释放时，自动清理全部遗留 .release-* 与 .stale-*
  const release2 = store.enterLock(root, "skill-cleanup");
  release2();
  assert.deepEqual(fs.readdirSync(ldir), [], "下次抢锁后不应再残留孤儿临时文件");
  assert.deepEqual(
    store.getPendingLockCleanups().filter((p) => p.startsWith(path.resolve(ldir))),
    [],
  );
});

test("失去存储锁后的回滚在有效新锁下执行比较-写回，且持锁阻塞时安全跳过", () => {
  const root = tmpRoot();
  const created = store.createSkill(root, { name: "skill-rb", content: SAMPLE.replace(/deploy-staging/g, "skill-rb"), createdBy: "agent" });
  const skillPath = created.path;
  const lockFile = store.lockFilePath(root, "skill-skill-rb");
  const storePath = path.join(__dirname, "skill-store.js");

  // 场景 A：旧 worker 失锁后进入回滚，在新锁保护下“读取比较”之后、“atomicWrite 写回”之前，
  // 注入独立子进程并发尝试抢锁并提交更新 -> 子进程必须因新技能锁互斥而阻塞超时，绝不能插在比较与写回之间。
  const origRename = fs.renameSync;
  const origReadFile = fs.readFileSync;
  let lockStolen = false;
  let childBlockedBetweenCompareAndWrite = false;
  let inRollbackCompare = false;

  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (!lockStolen && String(dest) === skillPath) {
      lockStolen = true;
      const snap = store.lockSnapshot(lockFile);
      if (snap) store.reclaimStaleLock(lockFile, snap);
      inRollbackCompare = true;
    }
    return r;
  };
  let comparedOnce = false;
  fs.readFileSync = (p, ...rest) => {
    const out = origReadFile(p, ...rest);
    if (inRollbackCompare && !comparedOnce && String(p) === skillPath && String(out).includes("HTTP 204")) {
      comparedOnce = true;
      inRollbackCompare = false;
      // 此时正好处于“比较刚确认磁盘等于 HTTP 204、即将 atomicWrite 写回 HTTP 200”之间：
      // 由子进程尝试抢锁并提交 HTTP 206，必须被回滚所持有的有效新锁拦住。
      const childRes = spawnSync(
        process.execPath,
        [
          "-e",
          `const store = require(${JSON.stringify(storePath)});
           store.patchSkill(${JSON.stringify(root)}, {
             name: "skill-rb",
             oldString: "HTTP 204",
             newString: "HTTP 206",
           }, { waitMs: 0 });`,
        ],
        { encoding: "utf8" },
      );
      assert.notEqual(childRes.status, 0, "回滚比较-写回期间子进程不能拿到技能锁");
      assert.match(childRes.stderr, /write lock timeout/);
      childBlockedBetweenCompareAndWrite = true;
    }
    return out;
  };

  let patchErr = null;
  try {
    store.patchSkill(root, { name: "skill-rb", oldString: "HTTP 200", newString: "HTTP 204" });
  } catch (err) {
    patchErr = err;
  } finally {
    fs.renameSync = origRename;
    fs.readFileSync = origReadFile;
  }
  assert.ok(patchErr && /write lock lost/.test(patchErr.message));
  assert.equal(childBlockedBetweenCompareAndWrite, true);
  assert.doesNotMatch(store.readSkill(root, "skill-rb"), /HTTP 204/, "在有效新锁保护下安全回滚回 HTTP 200");

  // 场景 B：当旧锁已被外部“thief”占用且不释放（无法重新取得有效新锁）时，跳过正文回滚，不无锁写回。
  let thiefInjected = false;
  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (!thiefInjected && String(dest) === skillPath) {
      thiefInjected = true;
      fs.writeFileSync(lockFile, JSON.stringify({ token: "active-thief" }), "utf8");
    }
    return r;
  };
  let errB = null;
  try {
    store.patchSkill(root, { name: "skill-rb", oldString: "HTTP 200", newString: "HTTP 204" });
  } catch (err) {
    errB = err;
  } finally {
    fs.renameSync = origRename;
    fs.rmSync(store.locksDir(root), { recursive: true, force: true });
  }
  assert.ok(errB && /write lock lost/.test(errB.message));
  assert.match(errB.message, /write lock timeout/, "拿不到新锁时应记录跳过原因而非无锁写回");
  assert.match(store.readSkill(root, "skill-rb"), /HTTP 204/, "无法获得锁所有权时不得无锁回滚");
});

test("restoreSkill 失锁后若有后继子进程成功 patch，目录回滚不得移走后继提交", () => {
  const root = tmpRoot();
  const name = "skill-restore-race";
  const created = store.createSkill(root, {
    name,
    content: SAMPLE.replace(/deploy-staging/g, name),
    createdBy: "agent",
  });
  const archived = store.archiveSkill(root, name);
  const storePath = path.join(__dirname, "skill-store.js");
  const lockFile = store.lockFilePath(root, `skill-${name}`);

  // 模拟：restoreSkill 搬回目录并写完 usage.json 后暂停并失去技能锁；
  // 后继子进程取得新锁成功执行 patchSkill（更新正文为 HTTP 204、usage patch_count=1、追加 repairs 记录）并释放锁；
  // 随后旧 restoreSkill 恢复并尝试回滚（即使此时能重新拿到技能锁），也必须检测到后继提交而跳过目录与 usage 回滚。
  const origRename = fs.renameSync;
  const origRmdir = fs.rmdirSync;
  let usageSaved = false;
  let injected = false;
  let childResult = null;

  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (String(dest).endsWith("usage.json")) {
      usageSaved = true;
    }
    return r;
  };

  fs.rmdirSync = (dirPath, ...rest) => {
    const r = origRmdir(dirPath, ...rest);
    if (usageSaved && !injected && String(dirPath).endsWith("usage.lock.d")) {
      injected = true;
      fs.renameSync = origRename;
      fs.rmdirSync = origRmdir;
      const snap = store.lockSnapshot(lockFile);
      if (snap) store.reclaimStaleLock(lockFile, snap);
      childResult = spawnSync(
        process.execPath,
        [
          "-e",
          `const store = require(${JSON.stringify(storePath)});
           store.patchSkill(${JSON.stringify(root)}, {
             name: ${JSON.stringify(name)},
             oldString: "HTTP 200",
             newString: "HTTP 204",
             reason: "successor-patch",
           });`,
        ],
        { encoding: "utf8" },
      );
    }
    return r;
  };

  let restErr = null;
  try {
    store.restoreSkill(root, name);
  } catch (err) {
    restErr = err;
  } finally {
    fs.renameSync = origRename;
    fs.rmdirSync = origRmdir;
    fs.rmSync(store.locksDir(root), { recursive: true, force: true });
  }

  assert.ok(childResult && childResult.status === 0, `后继子进程 patch 应成功: ${childResult && childResult.stderr}`);
  assert.ok(restErr && /write lock lost/.test(restErr.message), "旧 restoreSkill 必须抛出 write lock lost");
  assert.match(restErr.message, /skip restore dir rollback/, "必须记录因后继提交跳过目录回滚");
  assert.match(restErr.message, /skipped usage rollback/, "目录未回滚时必须同步跳过 usage 回滚");

  // 后继提交的活动目录、正文、usage 和 repairs 必须全部完整保留，绝不移回归档
  assert.ok(fs.existsSync(created.path), "活动技能目录与 SKILL.md 必须保留");
  assert.equal(fs.existsSync(archived.archived), false, "不得把后继已修改的活动目录搬回归档路径");
  const activeContent = store.readSkill(root, name);
  assert.match(activeContent, /HTTP 204/, "活动技能必须保留后继子进程的 HTTP 204 修改");
  assert.doesNotMatch(activeContent, /HTTP 200/, "不得被退回旧正文");

  const usageEntry = store.loadUsage(root)[name];
  assert.ok(usageEntry, "usage 条目必须保留");
  assert.equal(usageEntry.patch_count, 1, "usage 必须保留后继子进程的 patch_count");
  assert.equal(usageEntry.archived_at, undefined, "usage 不得回滚成已归档状态");
  assert.equal(usageEntry.archive_path, undefined, "usage 不得残留归档路径");

  const repairs = store.repairLog(root, 10);
  assert.ok(
    repairs.some((r) => r.name === name && r.action === "patch" && r.reason === "successor-patch"),
    "repairs.json 必须保留后继子进程的修复记录",
  );
});

test("createSkill 失锁后无后继修改时应同步删除正文与 usage 托管记录；有后继 patch 时两者均保留", () => {
  const root = tmpRoot();
  const storePath = path.join(__dirname, "skill-store.js");

  // 子场景 A：createSkill 写完 SKILL.md 与 usage.json 并在释放 usage 锁后失锁（无后继修改）
  // -> 必须在新技能锁下删掉新建正文与目录，并且同步清理 usage.json，不留下指向不存在技能的托管记录。
  const nameA = "skill-create-loss-clean";
  const lockA = store.lockFilePath(root, `skill-${nameA}`);
  const origRename = fs.renameSync;
  const origRmdir = fs.rmdirSync;
  let usageSavedA = false;
  let lostA = false;

  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (String(dest).endsWith("usage.json")) usageSavedA = true;
    return r;
  };
  fs.rmdirSync = (dirPath, ...rest) => {
    const r = origRmdir(dirPath, ...rest);
    if (usageSavedA && !lostA && String(dirPath).endsWith("usage.lock.d")) {
      lostA = true;
      fs.renameSync = origRename;
      fs.rmdirSync = origRmdir;
      const snap = store.lockSnapshot(lockA);
      if (snap) store.reclaimStaleLock(lockA, snap);
    }
    return r;
  };

  let errA = null;
  try {
    store.createSkill(root, {
      name: nameA,
      content: SAMPLE.replace(/deploy-staging/g, nameA),
      createdBy: "agent",
    });
  } catch (err) {
    errA = err;
  } finally {
    fs.renameSync = origRename;
    fs.rmdirSync = origRmdir;
    fs.rmSync(store.locksDir(root), { recursive: true, force: true });
  }

  assert.ok(errA && /write lock lost/.test(errA.message), "createSkill 失锁必须抛出 write lock lost");
  assert.doesNotMatch(errA.message, /rollback of usage failed|skipped usage rollback/, "无后继改动时不应跳过或失败回滚 usage");
  assert.equal(fs.existsSync(path.join(root, nameA, "SKILL.md")), false, "新建 SKILL.md 必须被回滚删除");
  assert.equal(fs.existsSync(path.join(root, nameA)), false, "新建技能目录必须被回滚清理");
  assert.equal(store.loadUsage(root)[nameA], undefined, "usage.json 不得残留指向不存在技能的托管记录");

  // 子场景 B：createSkill 失锁后、后继子进程已成功 patch 并提交 usage/repairs
  // -> 旧 createSkill 回滚必须跳过正文删除与 usage 恢复，完整保留后继提交的正文、usage 与 repairs。
  const nameB = "skill-create-loss-race";
  const lockB = store.lockFilePath(root, `skill-${nameB}`);
  let usageSavedB = false;
  let lostB = false;
  let childRes = null;

  fs.renameSync = (src, dest, ...rest) => {
    const r = origRename(src, dest, ...rest);
    if (String(dest).endsWith("usage.json")) usageSavedB = true;
    return r;
  };
  fs.rmdirSync = (dirPath, ...rest) => {
    const r = origRmdir(dirPath, ...rest);
    if (usageSavedB && !lostB && String(dirPath).endsWith("usage.lock.d")) {
      lostB = true;
      fs.renameSync = origRename;
      fs.rmdirSync = origRmdir;
      const snap = store.lockSnapshot(lockB);
      if (snap) store.reclaimStaleLock(lockB, snap);
      childRes = spawnSync(
        process.execPath,
        [
          "-e",
          `const store = require(${JSON.stringify(storePath)});
           store.patchSkill(${JSON.stringify(root)}, {
             name: ${JSON.stringify(nameB)},
             oldString: "HTTP 200",
             newString: "HTTP 204",
             reason: "successor-after-create",
           });`,
        ],
        { encoding: "utf8" },
      );
    }
    return r;
  };

  let errB = null;
  try {
    store.createSkill(root, {
      name: nameB,
      content: SAMPLE.replace(/deploy-staging/g, nameB),
      createdBy: "agent",
    });
  } catch (err) {
    errB = err;
  } finally {
    fs.renameSync = origRename;
    fs.rmdirSync = origRmdir;
    fs.rmSync(store.locksDir(root), { recursive: true, force: true });
  }

  assert.ok(childRes && childRes.status === 0, `后继子进程 patch 应成功: ${childRes && childRes.stderr}`);
  assert.ok(errB && /write lock lost/.test(errB.message), "旧 createSkill 必须抛出 write lock lost");
  assert.match(errB.message, /rollback of SKILL\.md skipped\/failed/, "有后继提交时必须跳过正文回滚");
  assert.match(errB.message, /skipped usage rollback/, "正文未回滚时必须同步跳过 usage 回滚");
  assert.match(store.readSkill(root, nameB), /HTTP 204/, "后继修改后的正文必须保留");
  assert.equal(store.loadUsage(root)[nameB]?.patch_count, 1, "后继更新的 usage.patch_count 必须保留");
  assert.ok(
    store.repairLog(root, 10).some((r) => r.name === nameB && r.reason === "successor-after-create"),
    "后继提交的 repairs 记录必须保留",
  );
});
