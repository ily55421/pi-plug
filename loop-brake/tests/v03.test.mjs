/**
 * Loop Brake v0.3.0 新能力测试：结果参与键 / 跨参数失败 / advisory。
 *
 * 跑法：node --test tests/v03.test.mjs
 *
 * 每条用例对应 opencode fork `doc/session-loop.md` 里的一条设计结论，
 * 不是为凑覆盖率而写。
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  CROSS_PARAM_FAILURE_LIMIT,
  FAILURE_CATEGORIES,
  MAX_DIGEST_CODE_UNITS,
  LoopBrake,
  classifyOutcome,
  pathBucketOf,
  resultDigest,
} from "../extension/core.mjs";

/* ------------------------------------------------------------ 结果摘要 */

test("resultDigest：相同的两份结果 → 相同摘要", () => {
  assert.equal(resultDigest("hello"), resultDigest("hello"));
  assert.equal(resultDigest({ a: 1, b: 2 }), resultDigest({ b: 2, a: 1 }));
});

test("resultDigest：不同的两份结果 → 不同摘要", () => {
  assert.notEqual(resultDigest("hello"), resultDigest("world"));
  assert.notEqual(resultDigest({ a: 1 }), resultDigest({ a: 2 }));
});

test("resultDigest：undefined 返回 null（表示「没有结果信息」）", () => {
  assert.equal(resultDigest(undefined), null);
});

test("resultDigest：超长结果头部相同、尾部不同也能区分", () => {
  const a = "x".repeat(1000) + "A";
  const b = "x".repeat(1000) + "B";
  assert.notEqual(resultDigest(a), resultDigest(b));
  assert.ok(resultDigest(a).length < 400, "摘要长度必须受限");
});

test("resultDigest 超预算时返回不同的未知结果标记", () => {
  const oversized = "x".repeat(MAX_DIGEST_CODE_UNITS + 1);
  assert.notEqual(resultDigest(oversized), resultDigest(oversized));
});

test("resultDigest：旧摘要头尾范围之外的变化也能区分", () => {
  const a = `${"x".repeat(300)}A${"y".repeat(300)}`;
  const b = `${"x".repeat(300)}B${"y".repeat(300)}`;
  assert.notEqual(resultDigest(a), resultDigest(b));
});

test("resultDigest 只归一化字符串值，不改对象键身份", () => {
  assert.equal(resultDigest({ text: "a  b" }), resultDigest({ text: "a b" }));
  assert.notEqual(resultDigest({ "a b": 1 }), resultDigest({ "a  b": 1 }));
});

test("resultDigest：空白差异被归一化（缩进/换行不算变化）", () => {
  assert.equal(resultDigest("a  b\n c"), resultDigest("a b c"));
});

/* ------------------------------------------------------------ 失败分类 */

test("classifyOutcome：四档分类互不混淆", () => {
  assert.equal(classifyOutcome("Error: file not found").category, FAILURE_CATEGORIES.NOT_FOUND);
  assert.equal(classifyOutcome("request timed out").category, FAILURE_CATEGORIES.TIMEOUT);
  assert.equal(classifyOutcome("unexpected token in JSON").category, FAILURE_CATEGORIES.INVALID);
  assert.equal(classifyOutcome({ isError: true, message: "boom" }).category, FAILURE_CATEGORIES.ERROR);
});

test("classifyOutcome：正常结果不算失败", () => {
  const ok = classifyOutcome("file contents here");
  assert.equal(ok.failed, false);
  assert.equal(ok.category, null);
});

test("classifyOutcome：内容数组形状也能分类", () => {
  const result = [{ type: "text", text: "no such file or directory" }];
  assert.equal(classifyOutcome(result).category, FAILURE_CATEGORIES.NOT_FOUND);
});

/* ------------------------------------------------------------ 路径分桶 */

test("pathBucketOf：反斜杠与重复斜杠归一化", () => {
  assert.equal(pathBucketOf({ file_path: "C:\\a\\b.txt" }), "C:/a/b.txt");
  assert.equal(pathBucketOf({ file_path: "src//x.ts" }), "src/x.ts");
  assert.equal(pathBucketOf({ path: "/tmp/dir/" }), "/tmp/dir");
});

test("pathBucketOf：不做大小写折叠（Linux 上是不同文件）", () => {
  assert.notEqual(pathBucketOf({ path: "/A.txt" }), pathBucketOf({ path: "/a.txt" }));
});

test("pathBucketOf：没有路径字段时返回 null", () => {
  assert.equal(pathBucketOf({ query: "x" }), null);
  assert.equal(pathBucketOf(undefined), null);
});

test("pathBucketOf：长路径限制长度且保留差异摘要", () => {
  const prefix = "x".repeat(300);
  const a = pathBucketOf({ path: `${prefix}a` });
  const b = pathBucketOf({ path: `${prefix}b` });
  assert.ok(a.length <= 256);
  assert.notEqual(a, b);
});

test("pathBucketOf 对超预算长路径跳过路径封锁分桶", () => {
  const oversized = "x".repeat(MAX_DIGEST_CODE_UNITS + 1);
  assert.equal(pathBucketOf({ path: oversized }), null);
});


/* ------------------------------------ 核心：结果参与键（轮询不误伤） */

test("关键回归：同参不同结果的轮询永不被阻断", () => {
  const brake = new LoopBrake();
  const args = ["Bash", { command: "git status --porcelain" }];

  for (let i = 0; i < 10; i += 1) {
    const verdict = brake.observe(...args);
    assert.notEqual(verdict.action, "block", `第 ${i + 1} 次轮询被误判成死循环`);
    brake.settled(...args, `output line ${i}`);
  }
  assert.ok(brake.snapshot().stats.polls >= 9, "轮询应被记进 polls 统计");
});

test("关键回归：同参同结果的重复在第 3 次警告、第 4 次阻断", () => {
  const brake = new LoopBrake();
  const args = ["Read", { file_path: "/a.txt" }];
  const sameResult = "identical content";

  const actions = [];
  for (let i = 0; i < 4; i += 1) {
    actions.push(brake.observe(...args).action);
    brake.settled(...args, sameResult);
  }

  assert.deepEqual(actions, ["allow", "allow", "warn", "block"]);
});

test("结果参与模式：参数变了就重置，不看结果", () => {
  const brake = new LoopBrake();
  brake.observe("Read", { file_path: "/a.txt" });
  brake.settled("Read", { file_path: "/a.txt" }, "same");

  const verdict = brake.observe("Read", { file_path: "/b.txt" });
  assert.equal(verdict.action, "allow");
  assert.equal(verdict.count, 1);
});

test("降级路径：没有 tool_result 时保持 0.2.x 纯参数行为", () => {
  const brake = new LoopBrake();
  const args = ["Read", { file_path: "/a.txt" }];

  assert.equal(brake.observe(...args).action, "allow");
  assert.equal(brake.observe(...args).action, "allow");
  assert.equal(brake.observe(...args).action, "warn");
  assert.equal(brake.observe(...args).action, "block");
});

test("轮询后转为真重复：计数从 1 重新累积", () => {
  const brake = new LoopBrake();
  const args = ["Poll", { id: 1 }];

  for (let i = 0; i < 3; i += 1) {
    brake.observe(...args);
    brake.settled(...args, `v${i}`);
  }

  const actions = [];
  for (let i = 0; i < 4; i += 1) {
    actions.push(brake.observe(...args).action);
    brake.settled(...args, "frozen");
  }
  assert.deepEqual(actions, ["allow", "allow", "warn", "block"]);
});

test("阈值处结果变化会撤销旧警告并重新计数", () => {
  const brake = new LoopBrake();
  const args = ["Poll", { id: "changing" }];

  brake.observe(...args);
  brake.settled(...args, "stable-a");
  brake.observe(...args);
  brake.settled(...args, "stable-a");

  const staleWarning = brake.observe(...args);
  assert.equal(staleWarning.action, "warn");
  brake.pendingWarning = staleWarning.reason;
  brake.settled(...args, "changed-b");
  assert.equal(brake.snapshot().warned, false);
  assert.equal(brake.pendingWarning, null);

  const actions = [];
  for (let index = 0; index < 3; index += 1) {
    const verdict = brake.observe(...args);
    actions.push(verdict.action);
    if (verdict.action === "warn") brake.pendingWarning = verdict.reason;
    brake.settled(...args, "changed-b");
  }
  assert.deepEqual(actions, ["allow", "warn", "block"]);
});
/* ---------------------------------------- 核心：跨参数失败计数 */

test("跨参数失败：类别计数提醒，但放行未见过的新路径", () => {
  const brake = new LoopBrake();

  for (let i = 0; i < CROSS_PARAM_FAILURE_LIMIT; i += 1) {
    const args = ["Read", { file_path: `/missing-${i}.ts` }];
    const verdict = brake.observe(...args);
    assert.notEqual(verdict.action, "block", `第 ${i + 1} 次失败被过早拦截`);
    brake.settled(...args, `Error: file not found: /missing-${i}.ts`);
  }

  const unseenPath = brake.observe("Read", { file_path: "/valid-next.ts" });
  assert.notEqual(unseenPath.action, "block", "未知路径应有机会执行并证明是否成功");
});

test("跨参数失败：同一路径以不同参数失败达到阈值后阻断", () => {
  const brake = new LoopBrake();
  for (let i = 0; i < CROSS_PARAM_FAILURE_LIMIT; i += 1) {
    const args = ["Read", { file_path: "/missing.ts", offset: i }];
    assert.notEqual(brake.observe(...args).action, "block");
    brake.settled(...args, "Error: file not found");
  }

  const verdict = brake.observe("Read", { file_path: "/missing.ts", offset: 99 });
  assert.equal(verdict.action, "block");
  assert.ok(/same path/i.test(verdict.reason));
});

test("跨参数失败：一次成功即清零", () => {
  const brake = new LoopBrake();

  for (let i = 0; i < 5; i += 1) {
    const args = ["Read", { file_path: `/m-${i}.ts` }];
    brake.settled(...args, "Error: not found");
  }

  brake.settled("Read", { file_path: "/ok.ts" }, "fine content");

  const verdict = brake.observe("Read", { file_path: "/m-9.ts" });
  assert.notEqual(verdict.action, "block");
});

test("跨参数失败：advisory 在上限前一次出现", () => {
  const brake = new LoopBrake();

  for (let i = 0; i < CROSS_PARAM_FAILURE_LIMIT - 1; i += 1) {
    const args = ["Grep", { pattern: `p${i}` }];
    brake.observe(...args);
    brake.settled(...args, "Error: no matches found");
  }

  // 第 limit 次 observe 才看到 worst = limit-1，此时挂出待发提醒。
  brake.observe("Grep", { pattern: "p-final" });
  assert.ok(brake.pendingWarning, "达上限前一次应产生 advisory");
  assert.ok(/Failure guard/i.test(brake.pendingWarning.text));
  assert.equal(brake.snapshot().stats.failureAdvisories, 1);
});

test("跨参数失败：分桶互不干扰（not-found 与 invalid 分开计）", () => {
  const brake = new LoopBrake();

  // 3 次 not-found + 3 次 invalid = 6 次，但没有任何一个桶达到 6。
  for (let i = 0; i < 3; i += 1) {
    const args = ["Read", { file_path: `/nf-${i}.ts` }];
    brake.settled(...args, "Error: file not found");
  }
  for (let i = 0; i < 3; i += 1) {
    const args = ["Read", { file_path: `/inv-${i}.ts` }];
    brake.settled(...args, "Error: invalid input");
  }

  const verdict = brake.observe("Read", { file_path: "/next.ts" });
  assert.notEqual(verdict.action, "block", "混合类别不应被合并成空转");
});

test("跨参数失败：成功清零会连带清掉 advisory 标记", () => {
  const brake = new LoopBrake();

  for (let i = 0; i < CROSS_PARAM_FAILURE_LIMIT - 1; i += 1) {
    const args = ["Read", { file_path: `/m-${i}.ts` }];
    brake.observe(...args);
    brake.settled(...args, "Error: not found");
  }
  brake.observe("Read", { file_path: "/m-next.ts" });
  assert.ok(brake.snapshot().failures.outstandingWarning, "达上限前一次应挂出 advisory");

  brake.settled("Read", { file_path: "/ok.ts" }, "fine");
  const snap = brake.snapshot();
  assert.equal(snap.failures.outstandingWarning, false);
  assert.deepEqual(snap.failures.byCategory, {});
});

test("跨参数失败：别的工具的 advisory 不被误清", () => {
  const brake = new LoopBrake();

  // 让 Grep 攒到 limit-1 并挂出 advisory。
  for (let i = 0; i < CROSS_PARAM_FAILURE_LIMIT - 1; i += 1) {
    const args = ["Grep", { pattern: `p${i}` }];
    brake.observe(...args);
    brake.settled(...args, "Error: no matches");
  }
  brake.observe("Grep", { pattern: "p-final" });
  assert.ok(brake.pendingWarning);

  // Read 一次成功，不应撤掉 Grep 的提醒。
  brake.settled("Read", { file_path: "/ok.ts" }, "fine");
  assert.ok(brake.pendingWarning, "别的工具的提醒必须保留");
});

test("失败路径桶数量有上限，快照不暴露原始路径", () => {
  const brake = new LoopBrake();
  for (let i = 0; i < 300; i += 1) {
    brake.settled("Read", { file_path: `/unique-${i}.ts` }, "Error: file not found");
  }
  const failures = brake.snapshot().failures;
  assert.ok(failures.pathBucketCount <= 256);
  assert.equal("byPath" in failures, false);
});

/* -------------------------------------------------------------- 综合 */

test("两种病因共存：各自阈值独立，文案不同", () => {
  const brake = new LoopBrake();
  const args = ["Read", { file_path: "/a.ts" }];

  const repeatActions = [];
  for (let i = 0; i < 3; i += 1) {
    repeatActions.push(brake.observe(...args).action);
    brake.settled(...args, "same");
  }
  assert.ok(repeatActions.includes("warn"));

  const brake2 = new LoopBrake();
  for (let i = 0; i < CROSS_PARAM_FAILURE_LIMIT; i += 1) {
    const a = ["Grep", { pattern: `q${i}`, path: "/same" }];
    brake2.observe(...a);
    brake2.settled(...a, "Error: no matches");
  }
  const v = brake2.observe("Grep", { pattern: "q-final", path: "/same" });
  assert.equal(v.action, "block");
  assert.ok(/same path/i.test(v.reason));
});

test("闸门关闭：结果参与与失败计数都不生效", () => {
  const brake = new LoopBrake({ settings: { enabled: false } });
  const args = ["Read", { file_path: "/a.ts" }];

  for (let i = 0; i < 10; i += 1) {
    assert.equal(brake.observe(...args).action, "allow");
    brake.settled(...args, "Error: not found");
  }
  assert.equal(brake.snapshot().stats.settled, 0);
});

test("reset 清空结果基线与失败计数", () => {
  const brake = new LoopBrake();
  const args = ["Read", { file_path: "/a.ts" }];
  brake.observe(...args);
  brake.settled(...args, "same");
  assert.equal(brake.snapshot().resultAware, true);

  brake.reset();
  const snap = brake.snapshot();
  assert.equal(snap.resultAware, false);
  assert.deepEqual(snap.failures.byCategory, {});
});
