import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import core from "../workflow/core.cjs";
const { transform, PRESETS, presetBody, blocksOf } = core;
const preset = (id) => ({ type: "preset", id });
const snippet = (overrides = {}) => ({ type: "snippet", snippet: { id: "example", title: "常用", text: "继续当前工作", ...overrides } });

test("四预设：任意切换、重复选择、清除，逐字保留需求和引用", () => {
  const original = "  请修改 @src/a.ts\r\n\n[附件](attachment:test)\n\n";
  for (const from of PRESETS) for (const to of PRESETS) {
    const first = transform(original, preset(from.id));
    const changed = transform(first, preset(to.id));
    assert.equal(blocksOf(changed).length, 1);
    assert.equal(blocksOf(changed)[0].id, to.id);
    assert.equal(transform(changed, preset(to.id)), changed);
    assert.equal(transform(changed, { type: "clear" }), original);
    assert.equal((changed.match(/独立只读查询可合并/g) || []).length, 1);
    assert.ok(presetBody(to.id).length <= 300);
  }
});

test("空草稿、用户后续输入、工作流与快捷消息交错仍可分别清除", () => {
  for (const original of ["", "需求", "需求\n", "需求\n\n"]) {
    let value = transform(original, preset("fix"));
    value = transform(value, snippet());
    value = transform(value, preset("review"));
    value += "\n用户补充";
    value = transform(value, { type: "clearSnippets" });
    assert.equal(blocksOf(value).length, 1);
    value = transform(value, { type: "clear" });
    assert.equal(value, original + "\n用户补充");
  }
});

test("快捷消息以稳定id更新，改名及正文更新不重复，其他消息保留", () => {
  let value = transform("需求", snippet());
  assert.equal(transform(value, snippet()), value);
  value = transform(value, snippet({ id: "other" }));
  value = transform(value, snippet({ title: "新名称", text: "更新正文" }));
  assert.equal(blocksOf(value).length, 2);
  assert.ok(value.includes("更新正文"));
  assert.ok(value.includes("继续当前工作"));
  assert.equal(transform(value, { type: "clearSnippets" }), "需求");
});

test("重复的完整插件块合并，用户同义文字不去重", () => {
  const first = transform("需求", preset("analyze"));
  const second = transform("需求", preset("implement")).slice("需求".length);
  const value = transform(first + second, preset("fix"));
  assert.equal(blocksOf(value).length, 1);
  assert.equal(transform(value, { type: "clear" }), "需求");
  assert.ok(transform("继续当前工作", snippet()).startsWith("继续当前工作"));
});

test("代码围栏、引用和缩进示例不会被当作插件块", () => {
  const example = transform("", preset("review"));
  for (const original of ["```html\n" + example + "\n```", "~~~~\n" + example + "\n~~~~", example.split("\n").map((line) => "> " + line).join("\n"), example.split("\n").map((line) => "    " + line).join("\n")]) {
    assert.equal(blocksOf(original).length, 0);
    assert.equal(transform(transform(original, preset("fix")), { type: "clear" }), original);
  }
});

test("已手工改动、未知版本、残缺块：拒绝转换且保留原文", () => {
  const value = transform("需求", preset("fix"));
  for (const broken of [value.replace("本次工作流", "手动更改"), value.replace(":v1:", ":v2:"), value.replace("<!-- /task-center:workflow -->", ""), value.replace("\n\n<!--", "\n<!--")]) {
    assert.throws(() => transform(broken, preset("implement")), { code: /WORKFLOW_BLOCK_/ });
  }
});

test("拒绝非法操作、保留标记和输入/输出超限", () => {
  assert.throws(() => transform("需求", preset("missing")), { code: "WORKFLOW_UNKNOWN_PRESET" });
  assert.throws(() => transform(null, preset("fix")), { code: "WORKFLOW_DRAFT_LIMIT" });
  assert.throws(() => transform("x".repeat(100001), preset("fix")), { code: "WORKFLOW_DRAFT_LIMIT" });
  assert.throws(() => transform("x".repeat(99999), preset("fix")), { code: "WORKFLOW_DRAFT_LIMIT" });
  for (const change of [{ id: "../bad" }, { title: "a\nb" }, { text: " " }, { text: "<!-- task-center:fake -->" }, { text: "x".repeat(501) }]) {
    assert.throws(() => transform("需求", snippet(change)), { code: "WORKFLOW_INVALID_SNIPPET" });
  }
});

test("一万字符草稿转换的本地耗时记录", (t) => {
  const original = "任务内容".repeat(2500);
  const start = performance.now();
  for (let i = 0; i < 100; i++) transform(original, preset("implement"));
  t.diagnostic(`100 次转换耗时 ${(performance.now() - start).toFixed(2)} ms；不含宿主 IPC 与模型耗时`);
});

test("未闭合代码围栏不插入要求，清除仍保留用户草稿", () => {
  for (const original of ["```js\nconst value = 1;", "说明\n~~~text\n示例"]) {
    assert.throws(() => transform(original, preset("fix")), { code: "WORKFLOW_OPEN_FENCE" });
    assert.equal(transform(original, { type: "clear" }), original);
  }
});
