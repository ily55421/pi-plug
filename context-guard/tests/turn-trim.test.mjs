import test from "node:test";
import assert from "node:assert/strict";
import { trimActiveTurnMessages, TRIM_NOTE_PREFIX } from "../extension/in-turn-trim.mjs";

function toolResult(id, chars, asArray = false) {
  const text = "x".repeat(chars);
  return { role: "toolResult", toolCallId: id, toolName: "Read", content: asArray ? [{ type: "text", text }] : text };
}
function textOf(content) {
  return typeof content === "string" ? content : content.map(block => block.text || "").join("\n");
}
test("未到占用率阈值或无估算时原样返回 null", () => {
  const messages = [{ role: "user", content: "hi" }, toolResult("t1", 5000)];
  assert.equal(trimActiveTurnMessages(messages, { tokens: 500, hardLimit: 1000, contextThreshold: 80 }), null);
  assert.equal(trimActiveTurnMessages(messages, {}), null);
  assert.equal(trimActiveTurnMessages(null, { tokens: 900, hardLimit: 1000 }), null);
});
test("达到阈值时把较早的工具结果换成说明（保留内容类型），够用即停", () => {
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "任务" },
    ...["t1", "t2", "t3", "t4", "t5", "t6"].map((id, index) => toolResult(id, 100000, index === 1)),
  ];
  const snapshot = JSON.stringify(messages);
  const trimmed = trimActiveTurnMessages(messages, { tokens: 170000, hardLimit: 190000, contextThreshold: 80 });
  assert.ok(Array.isArray(trimmed) && trimmed.length === messages.length, "只替换内容，不增删消息");
  assert.equal(JSON.stringify(messages), snapshot, "不得修改调用方传入的原始对象");
  // need = 170000 - 55% * 190000 = 65500；ASCII 约 4.5 字符/token，每条 100000 字符≈22172 token，前三条即够。
  for (const id of ["t1", "t2", "t3"]) {
    assert.ok(textOf(trimmed.find(item => item.toolCallId === id).content).includes(TRIM_NOTE_PREFIX), `${id} 应换成裁剪说明`);
  }
  assert.ok(Array.isArray(trimmed.find(item => item.toolCallId === "t2").content), "数组内容保持数组形状");
  for (const id of ["t4", "t5", "t6"]) {
    assert.equal(textOf(trimmed.find(item => item.toolCallId === id).content), "x".repeat(100000), "够用后不再裁剪后续结果");
  }
  assert.equal(trimmed[0].content, "sys"); assert.equal(trimmed[1].content, "任务");
});
test("按估算够用就停，只裁最旧的必要结果", () => {
  const messages = ["t1", "t2", "t3", "t4", "t5"].map(id => toolResult(id, 5000));
  // 触发线 800；目标 550；需要 300 token；单个 5000 字符结果约 1064 token，足够。
  const trimmed = trimActiveTurnMessages(messages, { tokens: 850, hardLimit: 1000, contextThreshold: 80 });
  assert.ok(textOf(trimmed[0].content).includes(TRIM_NOTE_PREFIX));
  for (const index of [1, 2, 3, 4]) assert.equal(trimmed[index].content, "x".repeat(5000));
});
test("较早结果不足时，对最近两条超长结果做截断并保留头部", () => {
  const messages = [toolResult("t1", 100), toolResult("t2", 8000), toolResult("t3", 30000)];
  // 需要 350 token；t1 太小(<200)跳过；t2 截到 6000 字符(约省 435 token)即满足。
  const trimmed = trimActiveTurnMessages(messages, { tokens: 900, hardLimit: 1000, contextThreshold: 80 });
  assert.equal(trimmed[0].content, "x".repeat(100), "过小的结果不动");
  const second = textOf(trimmed[1].content);
  assert.ok(second.includes("已截断"), "较近的超长结果被截断");
  assert.ok(second.startsWith("x".repeat(1000)), "保留头部内容");
  assert.equal(trimmed[2].content, "x".repeat(30000), "够用后不再继续截断");
});
test("工具结果都很小时，按最旧优先成对丢弃旧工具交换并保留最近两组，不产生孤立 toolResult", () => {
  const messages = [{ role: "system", content: "sys" }, { role: "user", content: "任务" }];
  for (let index = 1; index <= 5; index++) {
    messages.push({ role: "assistant", content: [{ type: "toolCall", id: `call-${index}`, name: "Write", arguments: { content: "y".repeat(20000) } }] });
    messages.push(toolResult(`call-${index}`, 50));
  }
  // 触发线 16000；目标 11000；需要 9000 token；每对约 4458 token，前 3 对足够。
  const trimmed = trimActiveTurnMessages(messages, { tokens: 20000, hardLimit: 20000, contextThreshold: 80 });
  const ids = trimmed.filter(item => item.role === "assistant").map(item => item.content[0].id);
  assert.deepEqual(ids, ["call-4", "call-5"], "只保留最近两组工具交换");
  assert.deepEqual(trimmed.filter(item => item.role === "toolResult").map(item => item.toolCallId), ["call-4", "call-5"]);
  assert.equal(trimmed[0].content, "sys"); assert.equal(trimmed[1].content, "任务");
});
test("过长的工具调用参数替换为占位对象，不丢弃工具调用或结果", () => {
  const orphan = [
    { role: "user", content: "任务" },
    { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "Write", arguments: { content: "z".repeat(30000) } }] },
    // 缺少 call-1 的结果：不完整，绝不能整对丢弃，否则会产生无结果的 toolCall。
    { role: "assistant", content: [{ type: "toolCall", id: "call-2", name: "Write", arguments: { content: "z".repeat(30000) } }] },
    toolResult("call-2", 50),
  ];
  const trimmed = trimActiveTurnMessages(orphan, { tokens: 20000, hardLimit: 20000, contextThreshold: 80 });
  assert.ok(trimmed, "参数裁剪足以满足预算");
  assert.equal(trimmed.length, orphan.length, "不完整的一对不会被丢弃");
  const calls = trimmed.filter(item => item.role === "assistant").map(item => item.content[0]);
  assert.deepEqual(calls.map(call => call.id), ["call-1", "call-2"]);
  for (const call of calls) assert.equal(call.arguments._trimmed, "参数已裁剪");
  assert.equal(trimmed.filter(item => item.role === "toolResult").map(item => item.toolCallId).join(), "call-2");
});
test("较早的用户消息与过长助手正文在需要时被裁剪，最近一条用户消息保留", () => {
  const messages = [
    { role: "user", content: "x".repeat(10000) },
    { role: "assistant", content: [{ type: "text", text: "y".repeat(6000) }] },
    { role: "user", content: "最后一句用户要求" },
  ];
  // 需要 450 token；旧用户消息约 2222 token，足够只裁它。
  const trimmed = trimActiveTurnMessages(messages, { tokens: 1000, hardLimit: 1000, contextThreshold: 80 });
  assert.ok(textOf(trimmed[0].content).includes("较早的用户消息已裁剪"));
  assert.equal(textOf(trimmed[1].content), "y".repeat(6000), "够用后不再裁剪助手正文");
  assert.equal(trimmed[2].content, "最后一句用户要求", "最近一条用户消息不裁");
  // 需要更多时：旧消息已裁仍不够，则助手正文按 1200 字符截断。
  const heavy = [
    { role: "user", content: "x".repeat(10000) },
    { role: "assistant", content: [{ type: "text", text: "y".repeat(30000) }] },
    { role: "user", content: "最后一句用户要求" },
  ];
  const trimmedHeavy = trimActiveTurnMessages(heavy, { tokens: 19000, hardLimit: 20000, contextThreshold: 80 });
  assert.ok(textOf(trimmedHeavy[0].content).includes("较早的用户消息已裁剪"));
  const assistantText = trimmedHeavy[1].content[0].text;
  assert.ok(assistantText.includes("正文已截断") && assistantText.length < 30000);
  assert.equal(trimmedHeavy[2].content, "最后一句用户要求");
});
test("只剩最后一条超长用户消息时保留头尾截断兜底，不抛错也不返回原样", () => {
  const messages = [{ role: "system", content: "sys" }, { role: "user", content: "z".repeat(50000) }];
  const trimmed = trimActiveTurnMessages(messages, { tokens: 19000, hardLimit: 20000, contextThreshold: 80 });
  const text = textOf(trimmed[1].content);
  assert.ok(text.includes("用户消息中部已裁剪"));
  assert.ok(text.startsWith("z".repeat(100)));
  assert.ok(text.endsWith("z".repeat(100)));
  assert.ok(text.length < 50000);
  assert.equal(trimmed[0].content, "sys");
});
test("triggerPercent/targetPercent 覆盖：普通模型 100%/85% 应急策略", () => {
  const messages = ["t1", "t2", "t3"].map(id => toolResult(id, 5000));
  assert.equal(trimActiveTurnMessages(messages, { tokens: 900, hardLimit: 1000, triggerPercent: 100, targetPercent: 85 }), null, "未超出硬上限不裁剪");
  const trimmed = trimActiveTurnMessages(messages, { tokens: 1100, hardLimit: 1000, triggerPercent: 100, targetPercent: 85 });
  assert.ok(textOf(trimmed[0].content).includes(TRIM_NOTE_PREFIX));
  assert.equal(trimmed[1].content, "x".repeat(5000));
});
test("没有工具结果但旧消息可裁剪时先裁旧消息；真的无可裁剪内容才返回 null", () => {
  assert.equal(trimActiveTurnMessages([{ role: "user", content: "短" }], { tokens: 1000, hardLimit: 1000 }), null);
  assert.equal(trimActiveTurnMessages([{ role: "system", content: "x".repeat(20000) }], { tokens: 1000, hardLimit: 1000 }), null, "system 消息绝不改动");
});
