"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const plugin = require("./main.js");

test("unload removes the settings event listener", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-learning-plugin-"));
  const originalHomedir = os.homedir;
  const originalPi = global.pi;
  os.homedir = () => home;
  const subscriptions = new Map();
  const removals = [];
  global.pi = {
    plugin: { getSettings: async () => ({}) },
    commands: {
      register: async () => {},
      unregister: async () => {},
    },
    ui: { showToast: async () => {} },
    events: {
      on(event, handler) {
        subscriptions.set(event, handler);
      },
      off(event, handler) {
        removals.push([event, handler]);
      },
    },
    services: { register: () => {} },
  };
  t.after(() => {
    os.homedir = originalHomedir;
    if (originalPi === undefined) delete global.pi;
    else global.pi = originalPi;
    fs.rmSync(home, { recursive: true, force: true });
  });

  await plugin.onLoad();
  const handler = subscriptions.get("plugin:settingsChanged");
  assert.equal(typeof handler, "function");
  await plugin.onUnload();
  assert.deepEqual(removals, [["plugin:settingsChanged", handler]]);
});
