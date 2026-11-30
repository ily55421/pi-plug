"use strict";

const { createHash } = require("node:crypto");
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function digest(value) { return createHash("sha256").update(value).digest("hex").slice(0, 16); }
// 只识别行首、代码围栏之外的完整块；手工改动过的正文不会被覆盖。
function scan(text) {
  const lines = [];
  let offset = 0;
  for (const value of text.split("\n")) {
    lines.push({ value, start: offset, end: offset + value.length + 1 });
    offset += value.length + 1;
  }
  const blocks = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.value);
    if (fence) {
      if (mark && mark[1][0] === fence.char && mark[1].length >= fence.length && !mark[2].trim()) fence = null;
      continue;
    }
    if (mark && !(mark[1][0] === "`" && mark[2].includes("`"))) {
      fence = { char: mark[1][0], length: mark[1].length }; continue;
    }
    if (!/^<!--\s*\/?task-center:/i.test(line.value)) continue;
    const match = /^<!-- task-center:(workflow|snippet):v1:([a-zA-Z0-9_-]{1,64}):([a-f0-9]{16}):(0|2) -->$/.exec(line.value);
    if (!match) fail("WORKFLOW_BLOCK_INVALID", "草稿包含无法识别的工作流标记，原文未修改；请检查或手动移除该标记后重试。");
    const [, kind, id, hash, prefixText] = match;
    const footer = `<!-- /task-center:${kind} -->`;
    let last = i + 1;
    while (last < lines.length && lines[last].value !== footer) {
      if (/^<!--\s*\/?task-center:/i.test(lines[last].value)) break;
      last++;
    }
    if (last >= lines.length || lines[last].value !== footer) fail("WORKFLOW_BLOCK_INVALID", "工作流块不完整，原文未修改；请检查边界标记后重试。");
    const raw = text.slice(line.end, lines[last].start);
    if (!raw.endsWith("\n") || digest(raw.slice(0, -1)) !== hash) fail("WORKFLOW_BLOCK_EDITED", "插件文本块已被手工编辑，原文未修改；请保留需要的文字并手动移除该块后重试。");
    const prefix = Number(prefixText);
    if (prefix && text.slice(line.start - prefix, line.start) !== "\n\n") fail("WORKFLOW_BLOCK_EDITED", "工作流块分隔符已变更，原文未修改。");
    const start = line.start - prefix;
    if (blocks.length && start < blocks.at(-1).end) fail("WORKFLOW_BLOCK_INVALID", "工作流块边界重叠，原文未修改。");
    blocks.push({ kind, id, body: raw.slice(0, -1), start, end: lines[last].start + footer.length });
    i = last;
  }
  return { blocks, openFence: Boolean(fence) };
}
function removeBlocks(text, blocks) {
  for (const block of [...blocks].reverse()) text = text.slice(0, block.start) + text.slice(block.end);
  return text;
}
function appendBlock(text, kind, id, body) {
  const separator = text ? "\n\n" : "";
  return `${text}${separator}<!-- task-center:${kind}:v1:${id}:${digest(body)}:${separator.length} -->\n${body}\n<!-- /task-center:${kind} -->`;
}
function blocksOf(text) { return scan(text).blocks; }
module.exports = { fail, scan, blocksOf, removeBlocks, appendBlock };
