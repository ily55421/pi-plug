// PI-Desktop 0.25.2+ 插件上下文策略：滚动窗口（不做模型摘要）。
// 宿主在“设置 → 上下文管理 → 压缩策略”选择本策略后，usesCheckpoints 为 false，
// 宿主自身的摘要检查点（会向拒绝无工具请求的提供方发 400 并抛 CONTEXT_COMPACTION_FAILED）不再运行。
// 滚动窗口只作用于交接模式模型（handoffModels 命中，含身份待核对）；
// 普通模型不主动裁剪，只有上下文超出窗口硬上限时才做应急裁剪，避免策略校验失败。
import config from "../config.cjs";

const { handoffMode } = config;
export const STRATEGY_ID = "rollover";
export const STRATEGY_QUALIFIED_ID = "plugin:local.context-guard/rollover";
const STRATEGY_NAME = "续航滚动窗口（不摘要）";
const STRATEGY_DESCRIPTION = "只对交接模式模型做滚动裁剪（不调用模型摘要）；普通模型不主动裁剪，仅在上下文超出窗口时应急裁剪（宿主 0.25.2+）。";
// 普通模型的应急裁剪：只有超过窗口硬上限时才触发，裁到窗口的 85% 留出估算余量。
export const NORMAL_EMERGENCY_TRIGGER_PERCENT = 100;
export const NORMAL_EMERGENCY_TARGET_PERCENT = 85;

const DEFAULT_TRIGGER_PERCENT = 80;
const TARGET_GAP_PERCENT = 25;
const MIN_TARGET_PERCENT = 30;
const MAX_OPERATIONS = 64;
const MAX_NOTE_BYTES = 2048;
const MAX_MANUAL_BYTES = 8192;
const MIN_ENTRY_COST = 16;

function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }
function integer(value, fallback) { return Number.isInteger(value) ? value : fallback; }
function byteLength(text) { return Buffer.byteLength(String(text), "utf8"); }
function clipBytes(text, max) {
  const raw = String(text);
  if (byteLength(raw) <= max) return raw;
  let low = 0, high = raw.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (byteLength(raw.slice(0, mid)) <= max) low = mid; else high = mid - 1;
  }
  return raw.slice(0, low);
}
function safeEstimate(estimate, text) {
  if (typeof estimate === "function" && typeof text === "string" && text.length > 0) {
    try {
      const value = Number(estimate(text));
      if (Number.isFinite(value) && value > 0) return value;
    } catch { /* 宿主的估算器异常时回退到字符估算。 */ }
  }
  return Math.ceil(String(text ?? "").length / 2);
}
function noteText(omittedEntries) {
  const text = [
    `【续航滚动窗口】为腾出上下文，较早的 ${omittedEntries} 段已完成消息已从本次请求中移出（未调用模型摘要）。`,
    "完整记录仍在会话历史里。需要被移出的细节时，请向用户确认或查阅项目文件与历史记录，不要凭空假设。",
  ].join(" ");
  return clipBytes(text, MAX_NOTE_BYTES);
}
function manualSummaryText(entries) {
  const users = entries.filter(entry => entry?.kind === "user" && typeof entry.text === "string" && entry.text.trim())
    .map(entry => entry.text.trim().replace(/\s+/g, " "));
  const recent = users.slice(-3).map(text => `- ${text.slice(0, 300)}`);
  const parts = [
    "【续航滚动窗口】本次为手动检查点：早前的对话已由插件滚动策略移出上下文（未调用模型摘要）。",
    `本次共覆盖 ${entries.length} 段已完成记录。`,
  ];
  if (recent.length) parts.push(`最近用户要求（截取）：\n${recent.join("\n")}`);
  parts.push("完整历史仍在会话记录中；需要被移出的细节时请向用户确认或查阅项目文件与历史记录，不要凭空假设。");
  return clipBytes(parts.join("\n"), MAX_MANUAL_BYTES);
}

/**
 * 按宿主 coordinator 的校验规则生成计划：
 * - 计划只含 operations；每项只有 kind/ids（summarize 可带 text）；
 * - 只能省略 removable 条目；自动请求（request/requested）要求每个操作的 ids 在条目序列里连续升序；
 * - 手动（manual）要求恰好一个 summarize 操作覆盖所有可移除条目并提供非空 text。
 */
export function planRollover(input = {}) {
  const entries = Array.isArray(input.entries) ? input.entries : [];
  const reason = input.reason === "manual" ? "manual" : input.reason === "requested" ? "requested" : "request";
  if (!entries.length) return { operations: [] };

  if (reason === "manual") {
    const ids = entries.filter(entry => entry?.removable === true && typeof entry.id === "string").map(entry => entry.id);
    if (!ids.length) return { operations: [] };
    return { operations: [{ kind: "summarize", ids, text: manualSummaryText(entries) }] };
  }

  const budget = input.budget && typeof input.budget === "object" ? input.budget : {};
  const hardLimit = Number(budget.hardLimit);
  const tokens = Number(budget.tokens);
  if (!(hardLimit > 0) || !(tokens > 0)) return { operations: [] };
  const settings = input.settings && typeof input.settings === "object" ? input.settings : {};
  const triggerPercent = Number.isFinite(Number(input.triggerPercent))
    ? clamp(Number(input.triggerPercent), 10, 100)
    : clamp(integer(settings.contextThreshold, DEFAULT_TRIGGER_PERCENT), 40, 95);
  const targetPercent = Number.isFinite(Number(input.targetPercent))
    ? Math.min(triggerPercent, Math.max(5, Number(input.targetPercent)))
    : Math.max(MIN_TARGET_PERCENT, triggerPercent - TARGET_GAP_PERCENT);
  const trigger = Math.floor(hardLimit * triggerPercent / 100);
  const target = Math.floor(hardLimit * targetPercent / 100);
  const requested = reason === "requested";
  // 未达触发线：普通请求原样放行；宿主只在 operations 非空时按投影重新校验预算。
  if (!requested && tokens < trigger) return { operations: [] };

  // 逐条估算可移除条目的成本；不可移除条目的成本用总量减去可移除估算（保守地当作“留下”）。
  const costs = new Map();
  entries.forEach((entry, index) => {
    if (entry?.removable !== true || typeof entry.id !== "string") return;
    const cost = Math.max(MIN_ENTRY_COST, Math.ceil(safeEstimate(input.estimate, entry.text)) + 8);
    costs.set(index, cost);
  });
  if (!costs.size) return { operations: [] };
  let need = tokens - target;
  if (requested && need <= 0) need = 1; // 显式压缩必须给出非空计划

  // 从最旧条目开始按连续可移除段收集，累计预计节省达到 need 即停。
  const runs = [];
  let current = null;
  let saved = 0;
  for (let index = 0; index < entries.length && saved < need; index++) {
    const cost = costs.get(index);
    if (cost === undefined) { current = null; continue; }
    if (!current) { current = { ids: [] }; runs.push(current); }
    current.ids.push(entries[index].id);
    saved += cost;
  }
  if (!runs.length) return { operations: [] };

  const operations = [];
  let omitted = 0;
  for (const run of runs.slice(0, MAX_OPERATIONS)) {
    omitted += run.ids.length;
    if (operations.length === 0) operations.push({ kind: "summarize", ids: run.ids, text: noteText(omitted) });
    else operations.push({ kind: "omit", ids: run.ids });
  }
  return { operations };
}

export function createRolloverStrategy({ readSettings, state = {}, now = Date.now } = {}) {
  return {
    id: STRATEGY_ID,
    name: STRATEGY_NAME,
    description: STRATEGY_DESCRIPTION,
    async project(input, context) {
      let settings = null;
      try { settings = typeof readSettings === "function" ? readSettings() : null; } catch { settings = null; }
      try {
        const shared = state && typeof state === "object" ? state : {};
        shared.settings = settings;
        const modelMode = handoffMode(shared.model, settings);
        const handoffLike = modelMode !== "none";
        shared.modelMode = modelMode;
        return planRollover({
          reason: input?.reason,
          entries: input?.entries,
          budget: input?.budget,
          settings,
          estimate: context?.estimate,
          // 滚动窗口只给交接模式模型（含身份待核对）；普通模型仅在超出窗口硬上限时应急裁剪。
          ...(handoffLike ? {} : { triggerPercent: NORMAL_EMERGENCY_TRIGGER_PERCENT, targetPercent: NORMAL_EMERGENCY_TARGET_PERCENT }),
        });
      } catch {
        // 任何意外都不能让宿主把请求判成“策略不可用”：退回空计划（未达预算时宿主直接放行）。
        return { operations: [] };
      }
    },
    // 与宿主默认策略一致：不在检查点里额外保留裸历史消息。
    retain() { return []; },
    activate() {
      // 不向每个请求注入固定引导语：需要裁剪时由 summarize 操作的说明承担续接提示，省掉每次请求的额外投影估算。
      state.active = true;
      state.activatedAt = now();
    },
    deactivate() {
      state.active = false;
    },
  };
}
