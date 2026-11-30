"use strict";

const LIMITS = Object.freeze({ snippets: 20, title: 24, text: 500, draft: 100000 });
const COMMON = Object.freeze({
  batch: "独立只读查询可合并，有依赖的步骤顺序执行。搜索和读取限定相关范围，控制返回量。执行结果未知时不自动重放。可恢复的问题自行处理，缺少关键条件时再提问。",
  result: "先说明结果，再给出必要证据或验证；存在未完成项时说明阻塞。未执行的检查明确标注。",
  tasks: "短任务不强制创建清单；多步任务继续使用现有任务中心，并在收尾前复查剩余项。",
});
const PRESETS = Object.freeze([
  { id: "analyze", title: "分析定位", description: "先搜索，再读取相关范围，给出定位证据。", instruction: "先搜索，再读取相关范围，依据证据定位原因，默认完成分析与建议。", output: "说明结论、位置、依据和建议。" },
  { id: "implement", title: "实现功能", description: "在需求范围内完成实现和必要验证。", instruction: "在明确需求范围内完成实现与必要验证，自行处理可恢复的问题。", output: "说明改动、验证结果和剩余问题。" },
  { id: "fix", title: "修复问题", description: "收集复现证据，定位根因，完成修复。", instruction: "先复现或收集证据，定位根因，完成必要修改与验证。", output: "说明根因、修复和验证结果。" },
  { id: "review", title: "审查改动", description: "检查指定改动及调用链，按严重度报告缺陷。", instruction: "检查指定改动及相关调用链，优先报告可证明的缺陷。", output: "按严重度列出问题、位置和影响；未发现问题时说明检查范围。" },
].map(Object.freeze));
const DEFAULT_SNIPPETS = Object.freeze([
  { id: "continue", title: "继续完成", text: "继续完成当前任务的剩余步骤，并执行必要验证。" },
  { id: "evidence", title: "先看依据", text: "先给出定位依据和最小修复建议。" },
  { id: "concise", title: "精简结果", text: "精简说明本次改动、验证结果和剩余阻塞。" },
].map(Object.freeze));
module.exports = { LIMITS, COMMON, PRESETS, DEFAULT_SNIPPETS };
