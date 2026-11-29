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
