const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } = require("node:fs");
const tempRoot = process.env.PI_SCRATCH_DIR || path.resolve(__dirname, "..", "..", "Temp", "tests");
mkdirSync(tempRoot, { recursive: true });
const dataPath = mkdtempSync(path.join(tempRoot, "doc-index-data-"));
let files = Object.create(null);
let currentWorkspace = { path: "E:\\code\\doc-index-integration", name: "integration" };
let switchDuringGlob = false;
let largeReadCount = 0;
const registered = new Map();

globalThis.pi = {
  plugin: { getDataPath: async () => dataPath },
  workspace: { get: async () => currentWorkspace ? structuredClone(currentWorkspace) : null },
  fs: {
    glob: async () => {
      const result = Object.keys(files);
      if (switchDuringGlob) {
        switchDuringGlob = false;
        currentWorkspace = { path: "E:\\code\\doc-index-switched", name: "switched" };
      }
      return result;
    },
    stat: async (filePath) => {
      if (!(filePath in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { size: Buffer.byteLength(files[filePath], "utf8") };
    },
    readText: async (filePath) => {
      if (!(filePath in files)) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
      if (filePath === "huge.md") largeReadCount++;
      return files[filePath];
    },
  },
  agent: {
    registerTool: async (definition) => registered.set(definition.name, definition),
    unregisterTool: async (name) => registered.delete(name),
  },
};

const plugin = require("../main.js");
const call = (name, args = {}) => registered.get(name).execute(args, {});

test("doc-index integration and safety regressions", async (t) => {
  try {
    await plugin.onLoad();
    await t.test("registers tools and requires an indexed workspace", async () => {
      assert.equal(registered.size, 4);
      assert.equal((await call("doc_search", { query: "anything" })).code, "DOC_NOT_INDEXED");
      currentWorkspace = null;
      assert.equal((await call("doc_status")).code, "WORKSPACE_SCOPE_UNAVAILABLE");
      currentWorkspace = { path: "E:\\code\\doc-index-integration", name: "integration" };
    });

    files = {
      "README.md": "# Project\n\n本项目使用 pnpm 管理依赖，测试用 node --test 运行。\n\n缓存层用 Redis。",
      "docs/api.md": "# API\n\n所有接口都需要 Bearer token 认证。\n\n列表接口支持 cursor 分页。",
      "config.json": '{"database":"postgresql","cache":"redis"}',
      ".env.json": '{"password":"not-to-index"}',
      "credentials.json": '{"token":"not-to-index"}',
      "service.log": "not indexed by default",
      "dist/generated.md": "built artifact",
      "image.png": "binary fixture",
    };

    await t.test("workspace scan excludes generated, log and credential files", async () => {
      const result = await call("doc_index");
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.status, "ready");
      assert.equal(result.sources, 3);
      const searchSecret = await call("doc_search", { query: "not-to-index" });
      assert.equal(searchSecret.status, "not_found");
      assert.deepEqual(readdirSync(dataPath).filter((name) => name.endsWith(".tmp")), []);
    });
    await t.test("custom excludes follow host glob semantics", async () => {
      files["root-note.txt"] = "rootexclusivemarker";
      files["docs/a.txt"] = "singleonlytoken";
      files["docs/ab.txt"] = "doubleonlytoken";
      const result = await call("doc_index", { exclude: ["**/*.md", "docs\\?.txt"] });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.sources, 3, JSON.stringify(result));
      assert.equal((await call("doc_search", { query: "Project" })).status, "not_found");
      assert.equal((await call("doc_search", { query: "Bearer" })).status, "not_found");
      assert.equal((await call("doc_search", { query: "singleonlytoken" })).status, "not_found");
      const included = await call("doc_search", { query: "doubleonlytoken" });
      assert.equal(included.status, "found");
      assert.equal(included.hits[0].path, "docs/ab.txt");
      delete files["root-note.txt"];
      delete files["docs/a.txt"];
      delete files["docs/ab.txt"];
      await call("doc_index");
    });

    await t.test("BM25 returns Chinese and English hits with precise locations", async () => {
      const zh = await call("doc_search", { query: "缓存" });
      assert.equal(zh.status, "found");
      assert.ok(zh.hits.some((hit) => hit.path === "README.md"));
      assert.equal(zh.offsetUnit, "utf16_code_units");
      const en = await call("doc_search", { query: "cursor" });
      assert.equal(en.hits[0].path, "docs/api.md");
      assert.equal(en.hits[0].text, files[en.hits[0].path].slice(en.hits[0].start, en.hits[0].end));
    });

    await t.test("reports changed and newly added files stale", async () => {
      files["README.md"] += "\n\n内容已更新。";
      let result = await call("doc_search", { query: "pnpm" });
      assert.equal(result.code, "DOC_INDEX_STALE");
      assert.ok(result.staleFiles.includes("README.md"));
      await call("doc_index");
      files["new.md"] = "新增文档中唯一的内容。";
      result = await call("doc_search", { query: "唯一" });
      assert.equal(result.code, "DOC_INDEX_STALE");
      assert.ok(result.staleFiles.includes("new.md"));
      const status = await call("doc_status");
      assert.equal(status.status, "stale");
      assert.ok(status.staleFiles.includes("new.md"));
    });

    await t.test("detects removed files and explicit indexing ignores unrelated additions", async () => {
      await call("doc_index");
      delete files["config.json"];
      assert.ok((await call("doc_status")).staleFiles.includes("config.json"));
      const indexed = await call("doc_index", { paths: ["docs/api.md"] });
      assert.equal(indexed.scanMode, "explicit");
      files["unrelated.md"] = "unrelated file addition";
      const result = await call("doc_search", { query: "Bearer" });
      assert.equal(result.status, "found");
      assert.ok(result.hits.every((hit) => hit.path === "docs/api.md"));
    });
    await t.test("excluded explicit paths do not create stale results when deleted", async () => {
      files["docs/hidden/info.md"] = "excluded-explicit-marker";
      files["docs/public.md"] = "public-explicit-marker";
      const indexed = await call("doc_index", {
        paths: ["docs/hidden/info.md", "docs/public.md"],
        exclude: ["docs\\hidden\\**"],
      });
      assert.equal(indexed.ok, true, JSON.stringify(indexed));
      assert.equal(indexed.sources, 1, JSON.stringify(indexed));
      delete files["docs/hidden/info.md"];
      const result = await call("doc_search", { query: "public-explicit-marker" });
      assert.equal(result.status, "found", JSON.stringify(result));
      assert.equal(result.hits[0].path, "docs/public.md");
      delete files["docs/public.md"];
      delete files["new.md"];
      delete files["unrelated.md"];
      await call("doc_index");
    });

    await t.test("rejects traversal and sensitive explicit paths", async () => {
      assert.equal((await call("doc_index", { paths: ["../outside.md"] })).code, "DOC_INVALID_PATH");
      assert.equal((await call("doc_index", { paths: ["secrets.json"] })).code, "DOC_SENSITIVE_PATH");
      assert.equal((await call("doc_index", { paths: [".env.json"] })).code, "DOC_SENSITIVE_PATH");
    });

    await t.test("reports partial indexing and uses UTF-8 byte limits before reading", async () => {
      files["huge.md"] = "文".repeat(400_000);
      largeReadCount = 0;
      const result = await call("doc_index", { paths: ["docs/api.md", "huge.md"] });
      assert.equal(result.status, "partial");
      assert.ok(result.skipped.some((item) => item.path === "huge.md" && item.reason === "too-large"));
      assert.equal(largeReadCount, 0, "oversize file should be skipped using stat without reading contents");
      assert.equal((await call("doc_status")).status, "partial");
      delete files["huge.md"];
    });

    await t.test("serializes concurrent reindex operations per workspace", async () => {
      const [first, second] = await Promise.all([call("doc_index", { paths: ["docs/api.md"] }), call("doc_index", { paths: ["docs/api.md"] })]);
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(second.ok, true, JSON.stringify(second));
      assert.equal(second.generation, first.generation + 1);
      const stored = JSON.parse(readFileSync(path.join(dataPath, readdirSync(dataPath).find((name) => name.endsWith(".json"))), "utf8"));
      assert.ok(stored.prepared?.base?.postings);
      assert.ok(stored.prepared?.hybrid?.postings);
    });

    await t.test("cancels a build if workspace changes during the operation", async () => {
      currentWorkspace = { path: "E:\\code\\doc-index-integration", name: "integration" };
      switchDuringGlob = true;
      const result = await call("doc_index");
      assert.equal(result.code, "WORKSPACE_SCOPE_CHANGED");
      currentWorkspace = { path: "E:\\code\\doc-index-integration", name: "integration" };
    });

    await t.test("clear removes valid or corrupt index data and unload unregisters tools", async () => {
      let result = await call("doc_clear");
      assert.equal(result.status, "cleared");
      assert.equal((await call("doc_search", { query: "cursor" })).code, "DOC_NOT_INDEXED");
      await call("doc_index", { paths: ["docs/api.md"] });
      const indexFile = path.join(dataPath, readdirSync(dataPath).find((name) => name.endsWith(".json")));
      writeFileSync(indexFile, "{ invalid json", "utf8");
      assert.equal((await call("doc_search", { query: "cursor" })).code, "DOC_INDEX_CORRUPT");
      result = await call("doc_clear");
      assert.equal(result.status, "cleared");
      assert.equal(result.discardedCorruptIndex, true);
      assert.equal((await call("doc_search", { query: "cursor" })).code, "DOC_NOT_INDEXED");
      await plugin.onUnload();
      assert.equal(registered.size, 0);
    });
  } finally {
    await plugin.onUnload();
    rmSync(dataPath, { recursive: true, force: true });
  }
});
