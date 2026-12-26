"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const compose = require("./prompt-compose.js");
const prompts = require("./review-prompt.js");
const skillLearningExtension = require("./extension.js");

test("before_agent_start combines the base prompt, plugin nudge, and peer fragments", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-learning-home-"));
  const originalHomedir = os.homedir;
  os.homedir = () => home;
  t.after(() => {
    os.homedir = originalHomedir;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const handlers = new Map();
  const pi = {
    registerTool() {},
    registerCommand() {},
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
  };
  skillLearningExtension(pi);
  compose.writeFragment("peer-plugin", "Peer prompt fragment", home);

  const beforeAgentStart = handlers.get("before_agent_start")[0];
  const result = await beforeAgentStart({ systemPrompt: "Original system prompt" }, { cwd: path.join(home, "workspace") });
  assert.match(result.systemPrompt, /Original system prompt/);
  assert.match(result.systemPrompt, /Peer prompt fragment/);
  assert.match(result.systemPrompt, /Skill learning/);
  assert.match(result.systemPrompt, /skill_manage/);
  assert.equal(prompts.NUDGE.includes("Skill learning"), true);
});

function toolGuard(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-learning-guard-"));
  const originalHomedir = os.homedir;
  os.homedir = () => home;
  t.after(() => {
    os.homedir = originalHomedir;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const handlers = [];
  skillLearningExtension({
    registerTool() {},
    registerCommand() {},
    on(event, handler) {
      if (event === "tool_call") handlers.push(handler);
    },
  });
  return (toolName, input, ctx = { cwd: "/repo" }, field = "input") => handlers[0]({ toolName, [field]: input }, ctx);
}

// 拼接路径，避免旧版宿主守卫把测试源码中的路径当成写入目标。
const guardedDir = [".agents", "skills", "release"].join("/");
const guardedScript = `./${guardedDir}/scripts/check.mjs`;
const guardedFile = `./${guardedDir}/SKILL.md`;
const windowsScript = `E:\\repo\\${guardedDir.replaceAll("/", "\\")}\\scripts\\check.mjs`;
const homeGuardedFile = `~/${[".agents", "skills", "release", "SKILL.md"].join("/")}`;

test("技能脚本只读执行、合并输出及写入其他目录均放行", async (t) => {
  const guard = toolGuard(t);
  const commands = [
    `node "${guardedScript}"`,
    `node "${guardedScript}" 2>&1`,
    `node "${windowsScript}" 2>&1`,
    `node "${guardedScript}" *>&1`,
    `node "${guardedScript}" 1>&2`,
    `node "${guardedScript}" > "./Temp/check.log"`,
    `node "${guardedScript}" 2>> "./Temp/check.log"`,
    `node "${guardedScript}" | Out-File -FilePath "./Temp/check.log"`,
    `node "${guardedScript}" | Tee-Object -FilePath "./Temp/check.log"`,
    `Set-Content -Path ./scripts/report.txt -Value '${guardedFile}'`,
    `echo '${guardedFile} > documentation'`,
    `Copy-Item -Path "${guardedFile}" -Destination ./Temp/copy.md`,
    `cp "${guardedFile}" ./Temp/copy.md`,
    `Copy-Item -Path "${guardedFile}" ./Temp/copy.md`,
    `Set-Content ./Temp/report.txt '${guardedFile}'`,
    `cd './${guardedDir}'; cd /repo; echo text > ./Temp/log.txt`,
    `node "${guardedScript}" # > ${guardedFile}`,
  ];
  for (const command of commands) {
    await t.test(command, () => assert.equal(guard("Bash", { command }), undefined));
  }
});

test("重定向和常见写命令实际写入技能目录时仍阻断", async (t) => {
  const guard = toolGuard(t);
  const commands = [
    `echo text > "${guardedFile}"`,
    `echo text >> "${guardedFile}"`,
    `node check.mjs 2> "${guardedFile}"`,
    `node check.mjs &> "${guardedFile}"`,
    `echo text > ${guardedDir}/SKILL.md`,
    `Set-Content -Path "${guardedFile}" -Value text`,
    `Set-Content -Value text -LiteralPath "${guardedFile}"`,
    `Set-Content -Path:"${guardedFile}" -Value text`,
    `Set-Content "${guardedFile}" text`,
    `Add-Content -Path "${guardedFile}" -Value text`,
    `Out-File -FilePath "${guardedFile}"`,
    `echo text | Tee-Object -FilePath "${guardedFile}"`,
    `mkdir -p "${guardedDir}/new"`,
    `New-Item -ItemType Directory -Path "${guardedDir}/new"`,
    `Copy-Item ./Temp/source.md -Destination "${guardedFile}"`,
    `cp ./Temp/source.md "${guardedFile}"`,
    `Copy-Item -Path ./Temp/source.md "${guardedFile}"`,
    `mkdir -p ./Temp "${guardedDir}/new"`,
    `Set-Content -p "${guardedFile}" -Value text`,
    `$target = '${guardedFile}'; Set-Content -Path \${target} -Value text`,
    `echo text > './safe/../${guardedDir}/SKILL.md'`,
    `$target = '${guardedFile}'; Set-Content -Path $target -Value text`,
    `cd './${guardedDir}'; echo text > SKILL.md`,
    `Move-Item -Path "${guardedFile}" -Destination ./Temp/moved.md`,
    `target='${guardedFile}'; echo text > "$target"`,
    `Set-Content -Path "${homeGuardedFile}" -Value text`,
    `mv "${guardedFile}" ./Temp/moved.md`,
    `Rename-Item -Path "${guardedFile}" -NewName copy.md`,
  ];
  for (const command of commands) {
    await t.test(command, () => {
      const result = guard("Bash", { command });
      assert.equal(result?.block, true);
      assert.match(result.reason, /skill_manage/);
    });
  }
});

test("守卫只拦受保护的技能根，并把命中信息写进 enqueue.log", (t) => {
  const guard = toolGuard(t);
  const home = os.homedir();
  const globalRoot = path.join(home, ".agents", "skills");
  const windowsFile = `E:\\repo\\${guardedDir.replaceAll("/", "\\")}\\SKILL.md`;
  // cwd 在这个项目里时，Windows 绝对路径同样落在受保护 root 内
  assert.equal(guard("Bash", { command: `echo text > "${windowsFile}"` }, { cwd: "E:/repo" })?.block, true);
  // 别的项目的 .agents/skills 不在受保护 root 内：不再按路径形状误伤
  assert.equal(guard("Write", { path: "E:/other-project/.agents/skills/release/SKILL.md" }), undefined);
  const blocked = guard("Edit", { path: guardedFile });
  assert.equal(blocked?.block, true);
  assert.match(blocked.reason, /skills-write blocked/);
  assert.match(blocked.reason, /release\/SKILL\.md/);
  assert.match(blocked.reason, /protected skill root/);
  assert.match(blocked.reason, /action=patch name=release/);
  assert.match(blocked.reason, /adopt: true/);
  const homeBlocked = guard("Write", { path: homeGuardedFile });
  assert.equal(homeBlocked?.block, true);
  assert.match(homeBlocked.reason, /protected skill root: /);
  const log = fs.readFileSync(path.join(globalRoot, ".skill-learning", "enqueue.log"), "utf8");
  assert.match(log, /blocked-write tool=Write/);
  assert.match(log, /release\/SKILL\.md/);
});

test("文件路径、别名、重命名目标和当前目录的保护", (t) => {
  const guard = toolGuard(t);
  assert.equal(guard("Write", { path: "./scripts/report.md", content: guardedFile }), undefined);
  assert.equal(guard("Edit", { path: "./scripts/report.md", ops: `PUT >$:\n+${guardedFile}` }), undefined);
  assert.equal(guard("Write", { path: guardedFile, content: "text" })?.block, true);
  assert.equal(guard("Edit", { file_path: guardedFile, ops: "PUT >$:\n+text" })?.block, true);
  assert.equal(guard("Edit", { path: "./scripts/report.md", ops: `MV ${guardedFile}` })?.block, true);
  assert.equal(guard("Write", { path: guardedFile, file_path: "./scripts/report.md" })?.block, true);
  assert.equal(guard("Read", { path: guardedFile }), undefined);
  assert.equal(guard("skill_manage", { action: "patch", file_path: guardedFile }), undefined);
  assert.equal(guard("Bash", { command: "Set-Content -Path ./Temp/log.txt -Value text", note: guardedFile }), undefined);
  assert.equal(guard("Bash", { command: "echo text > local.md" }, { cwd: `/repo/${guardedDir}` })?.block, true);
});

test("兼容 Shell 名称、字符串及 args/arguments 输入", (t) => {
  const guard = toolGuard(t);
  assert.equal(guard("Shell", `node "${guardedScript}" 2>&1`), undefined);
  assert.equal(guard("Shell", `echo text > "${guardedFile}"`)?.block, true);
  assert.equal(guard("Bash", { command: `node "${guardedScript}" 2>&1` }, undefined, "args"), undefined);
  assert.equal(guard("Bash", { command: `echo text > "${guardedFile}"` }, undefined, "arguments")?.block, true);
});
