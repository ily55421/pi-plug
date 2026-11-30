"use strict";

const { LIMITS, PRESETS, COMMON, DEFAULT_SNIPPETS } = require("./presets.cjs");
const { fail, scan, blocksOf, removeBlocks, appendBlock } = require("./blocks.cjs");
function record(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function validateSnippet(value) {
  if (!record(value) || Object.keys(value).some((key) => !["id", "title", "text"].includes(key)) ||
      typeof value.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.id) ||
      typeof value.title !== "string" || !value.title.trim() || value.title.length > LIMITS.title || /[\r\n]/.test(value.title) ||
      typeof value.text !== "string" || !value.text.trim() || value.text.length > LIMITS.text ||
      /<!--\s*\/?task-center:/i.test(value.title + value.text)) {
    fail("WORKFLOW_INVALID_SNIPPET", "快捷消息格式无效：标题 1–24 字、正文 1–500 字，不能包含插件保留标记。");
  }
  return { id: value.id, title: value.title, text: value.text };
}
function presetBody(id) {
  const preset = PRESETS.find((item) => item.id === id);
  if (!preset) fail("WORKFLOW_UNKNOWN_PRESET", "不支持的工作流预设。");
  return `本次工作流：${preset.title}\n${preset.instruction}${preset.output}\n${COMMON.batch}\n${COMMON.tasks}\n${COMMON.result}`;
}
function validateDraft(text) {
  if (typeof text !== "string" || text.length > LIMITS.draft) fail("WORKFLOW_DRAFT_LIMIT", "草稿必须为文本，且转换前后不超过 100000 字符。");
}
function transform(text, action) {
  validateDraft(text);
  if (!record(action)) fail("WORKFLOW_INVALID_ACTION", "缺少草稿转换操作。");
  const { blocks, openFence } = scan(text);
  let selected, body, kind, id;
  if (action.type === "preset") {
    kind = "workflow"; id = action.id; body = presetBody(id);
    selected = blocks.filter((block) => block.kind === kind);
  } else if (action.type === "snippet") {
    const snippet = validateSnippet(action.snippet);
    kind = "snippet"; id = snippet.id; body = `快捷消息：${snippet.title}\n${snippet.text}`;
    selected = blocks.filter((block) => block.kind === kind && block.id === id);
  } else if (["clear", "clearSnippets"].includes(action.type)) {
    kind = action.type === "clear" ? "workflow" : "snippet";
    return removeBlocks(text, blocks.filter((block) => block.kind === kind));
  } else fail("WORKFLOW_INVALID_ACTION", "不支持的草稿转换操作。");
  if (selected.length === 1 && selected[0].id === id && selected[0].body === body) return text;
  if (openFence) fail("WORKFLOW_OPEN_FENCE", "草稿包含未闭合的代码围栏，原文未修改；请先闭合代码围栏后重试。");
  const result = appendBlock(removeBlocks(text, selected), kind, id, body);
  validateDraft(result);
  return result;
}
module.exports = { PRESETS, COMMON, DEFAULT_SNIPPETS, LIMITS, fail, record, validateSnippet, validateDraft, presetBody, blocksOf, transform };
