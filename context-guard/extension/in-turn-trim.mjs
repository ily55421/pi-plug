// 活跃轮次的上下文兜底裁剪（宿主 0.25.2 扩展 `context` 钩子，在 coordinator.project 之前运行）。
// 宿主的 Ld 只把“最后一个正常结束（stop）的回答”之前的条目标为可移除；单个长任务连续调用几十个工具时，
// 当前轮次里的工具结果全部不可移除，滚动策略的 omit/summarize 无从下手，预算校验失败就会抛出
// “CONTEXT_COMPACTION_FAILED: The selected context strategy failed or is unavailable”。
// 这里在请求发出前分 6 层逐级裁剪，直到估算节省够了为止：
//   1) 较早的工具结果 → 裁剪说明；2) 最近两条超长工具结果 → 截断保留头部；
//   3) 成对丢弃旧的完整工具交换（保留最近两组）；4) 过长的工具调用参数 → 占位对象；
//   5) 较早的用户消息/过长的助手正文 → 说明或截断；6) 最后一条用户消息保留头尾截断、剩余正文再压缩。
// 绝不改动 system 消息、不产生孤立 toolResult、不改写原始会话记录。
export const TRIM_NOTE_PREFIX = "[续航滚动窗口]";
const KEEP_RECENT_RESULTS = 2;
const KEEP_RECENT_MAX_CHARS = 6000;
const MIN_SHRINKABLE_CHARS = 200;
const KEEP_RECENT_ARGS_MAX_CHARS = 2000;
const ASSISTANT_TEXT_MAX_CHARS = 1200;
const MIN_ASSISTANT_TEXT_CHARS = 300;
const ARGUMENTS_PLACEHOLDER = Object.freeze({ _trimmed: "参数已裁剪" });

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(block => (block && block.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n");
  }
  return "";
}

function replaceContent(original, text) {
  if (Array.isArray(original)) return [{ type: "text", text }];
  return text;
}

// 保守的 token 估算：ASCII 约 4~4.5 字符/token，非 ASCII（中文等）约 1 字符/token 以上，这里取偏小值以便宁可多裁。
function estimateTokens(text) {
  if (typeof text !== "string" || !text) return 0;
  let ascii = 0;
  let other = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) < 128) ascii++;
    else other++;
  }
  return ascii / 4.5 + other / 1.15;
}

function argumentsText(block) {
  if (!block || block.arguments === undefined) return "";
  try { return JSON.stringify(block.arguments) ?? ""; } catch { return ""; }
}

function messageTokens(message) {
  let total = 0;
  const content = message?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") total += estimateTokens(block.text);
      else if (block.type === "thinking" && typeof block.thinking === "string") total += estimateTokens(block.thinking);
      else if (block.type === "toolCall") total += estimateTokens(argumentsText(block));
    }
  } else if (typeof content === "string") total += estimateTokens(content);
  return total;
}

function noteText(chars) {
  return `${TRIM_NOTE_PREFIX} 较早的工具结果已裁剪（原文约 ${chars} 字符）；需要细节请重新调用工具或向用户确认。`;
}

function truncateHead(original, maxChars) {
  const text = contentText(original);
  if (text.length <= maxChars) return null;
  const head = Math.max(0, maxChars - 90);
  return replaceContent(original, `${text.slice(0, head)}…${TRIM_NOTE_PREFIX} 已截断 ${text.length - head} 字符，需要细节请重新调用工具。`);
}

function toolCallIds(message) {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content
    .filter(block => block && block.type === "toolCall" && typeof block.id === "string")
    .map(block => block.id);
}

/**
 * 返回裁剪后的新 messages 数组；未达到触发线或没有可裁剪内容时返回 null。
 * 默认按 contextThreshold 触发、裁到 (contextThreshold-25)%（交接模型的滚动窗口）；
 * 普通模型由调用方传入 triggerPercent=100、targetPercent=85，只在上下文已超出窗口时做应急裁剪。
 */
export function trimActiveTurnMessages(messages, { tokens, hardLimit, contextThreshold = 80, triggerPercent, targetPercent } = {}) {
  if (!Array.isArray(messages) || !(hardLimit > 0) || !(tokens > 0)) return null;
  const defaultPercent = Math.min(95, Math.max(40, Number.isInteger(contextThreshold) ? contextThreshold : 80));
  const triggerPct = Number.isFinite(triggerPercent) ? Math.min(100, Math.max(10, Number(triggerPercent))) : defaultPercent;
  const trigger = hardLimit * triggerPct / 100;
  if (tokens < trigger) return null;
  const targetPct = Number.isFinite(targetPercent)
    ? Math.min(triggerPct, Math.max(5, Number(targetPercent)))
    : Math.max(30, triggerPct - 25);
  const target = hardLimit * targetPct / 100;
  const need = Math.max(1, tokens - target);

  const result = messages.slice();
  let saved = 0;
  const enough = () => saved >= need;

  const resultIndices = [];
  for (let index = 0; index < result.length; index++) {
    if (result[index]?.role === "toolResult") resultIndices.push(index);
  }
  const guarded = new Set(resultIndices.slice(-KEEP_RECENT_RESULTS));

  // 第 1 层：把较早的工具结果整条换成说明；最近两条先不动。
  for (const index of resultIndices) {
    if (guarded.has(index) || enough()) continue;
    const message = result[index];
    const original = message?.content;
    const text = contentText(original);
    if (text.length < MIN_SHRINKABLE_CHARS) continue;
    const replacement = noteText(text.length);
    const delta = estimateTokens(text) - estimateTokens(replacement);
    if (delta <= 0) continue;
    result[index] = { ...message, content: replaceContent(original, replacement) };
    saved += delta;
  }

  // 第 2 层：仍然不够时，对最近两条里超长的工具结果保留头部并截断。
  if (!enough()) {
    for (const index of resultIndices) {
      if (!guarded.has(index) || enough()) continue;
      const message = result[index];
      const original = message?.content;
      const text = contentText(original);
      if (text.length <= KEEP_RECENT_MAX_CHARS) continue;
      const replacement = truncateHead(original, KEEP_RECENT_MAX_CHARS);
      if (!replacement) continue;
      const delta = estimateTokens(text) - estimateTokens(contentText(replacement));
      if (delta <= 0) continue;
      result[index] = { ...message, content: replacement };
      saved += delta;
    }
  }

  // 第 3 层：工具结果已经全部处理仍不够时，按最旧优先成对丢弃完整的工具交换（至少保留最近两组）。
  if (!enough()) {
    const groups = [];
    for (let index = 0; index < result.length; index++) {
      const ids = toolCallIds(result[index]);
      if (!ids.length) continue;
      const wanted = new Set(ids);
      let cursor = index + 1;
      const matched = new Set();
      let broken = false;
      while (cursor < result.length && result[cursor]?.role === "toolResult") {
        const toolCallId = result[cursor].toolCallId;
        if (typeof toolCallId !== "string" || !wanted.has(toolCallId) || matched.has(toolCallId)) { broken = true; break; }
        matched.add(toolCallId);
        cursor++;
      }
      if (broken || matched.size !== wanted.size) continue; // 不完整的一对不动，避免产生孤立 toolResult
      let cost = 0;
      for (let at = index; at < cursor; at++) cost += messageTokens(result[at]);
      groups.push({ start: index, end: cursor, cost });
    }
    const droppable = groups.slice(0, Math.max(0, groups.length - 2));
    const drop = new Set();
    for (const group of droppable) {
      if (enough()) break;
      for (let at = group.start; at < group.end; at++) drop.add(at);
      saved += group.cost;
    }
    if (drop.size) {
      for (let index = result.length - 1; index >= 0; index--) {
        if (drop.has(index)) result.splice(index, 1);
      }
    }
  }

  // 第 4 层：过长的工具调用参数（保留 toolCall id 与结果的配对，只把参数对象换成占位）。
  if (!enough()) {
    const placeholderText = JSON.stringify(ARGUMENTS_PLACEHOLDER);
    for (let index = 0; index < result.length && !enough(); index++) {
      const message = result[index];
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      let changed = false;
      const blocks = message.content.map(block => {
        if (!block || block.type !== "toolCall" || block.arguments === undefined) return block;
        const text = argumentsText(block);
        if (text.length <= KEEP_RECENT_ARGS_MAX_CHARS) return block;
        const delta = estimateTokens(text) - estimateTokens(placeholderText);
        if (delta <= 0) return block;
        changed = true;
        saved += delta;
        return { ...block, arguments: { ...ARGUMENTS_PLACEHOLDER } };
      });
      if (changed) result[index] = { ...message, content: blocks };
    }
  }

  // 第 5 层：较早的用户消息换成说明；过长的助手正文文本保留头部并截断（保留最近一条用户消息、工具调用块与思考块）。
  if (!enough()) {
    let lastUser = -1;
    for (let index = result.length - 1; index >= 0; index--) {
      if (result[index]?.role === "user") { lastUser = index; break; }
    }
    for (let index = 0; index < result.length && !enough(); index++) {
      const message = result[index];
      if (!message || message.role === "system" || message.role === "toolResult") continue;
      if (message.role === "user") {
        if (index === lastUser) continue;
        const original = message.content;
        const text = contentText(original);
        if (text.length < MIN_SHRINKABLE_CHARS) continue;
        const note = `${TRIM_NOTE_PREFIX} 较早的用户消息已裁剪（原文约 ${text.length} 字符）。`;
        const delta = estimateTokens(text) - estimateTokens(note);
        if (delta <= 0) continue;
        result[index] = { ...message, content: replaceContent(original, note) };
        saved += delta;
      } else if (message.role === "assistant" && Array.isArray(message.content)) {
        let changed = false;
        const blocks = message.content.map(block => {
          if (!block || block.type !== "text" || typeof block.text !== "string" || block.text.length <= ASSISTANT_TEXT_MAX_CHARS) return block;
          const kept = `${block.text.slice(0, ASSISTANT_TEXT_MAX_CHARS)}…${TRIM_NOTE_PREFIX} 正文已截断`;
          const delta = estimateTokens(block.text) - estimateTokens(kept);
          if (delta <= 0) return block;
          changed = true;
          saved += delta;
          return { ...block, text: kept };
        });
        if (changed) result[index] = { ...message, content: blocks };
      }
    }
  }

  // 第 6 层：最后一条用户消息保留头尾截断；若仍不够，再把剩余助手正文压到更短。
  if (!enough()) {
    let lastUser = -1;
    for (let index = result.length - 1; index >= 0; index--) {
      if (result[index]?.role === "user") { lastUser = index; break; }
    }
    if (lastUser >= 0) {
      const message = result[lastUser];
      const original = message.content;
      const text = contentText(original);
      if (text.length > MIN_SHRINKABLE_CHARS) {
        const head = Math.floor(text.length * 0.55);
        const tail = Math.floor(text.length * 0.25);
        const kept = `${text.slice(0, head)}…${TRIM_NOTE_PREFIX} 用户消息中部已裁剪（原文约 ${text.length} 字符）…${text.slice(text.length - tail)}`;
        const delta = estimateTokens(text) - estimateTokens(kept);
        if (delta > 0) {
          result[lastUser] = { ...message, content: replaceContent(original, kept) };
          saved += delta;
        }
      }
    }
  }
  if (!enough()) {
    for (let index = 0; index < result.length && !enough(); index++) {
      const message = result[index];
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      let changed = false;
      const blocks = message.content.map(block => {
        if (!block || block.type !== "text" || typeof block.text !== "string" || block.text.length <= MIN_ASSISTANT_TEXT_CHARS) return block;
        const kept = `${block.text.slice(0, MIN_ASSISTANT_TEXT_CHARS)}…${TRIM_NOTE_PREFIX} 正文已截断`;
        const delta = estimateTokens(block.text) - estimateTokens(kept);
        if (delta <= 0) return block;
        changed = true;
        saved += delta;
        return { ...block, text: kept };
      });
      if (changed) result[index] = { ...message, content: blocks };
    }
  }

  if (saved <= 0) return null;
  return result;
}
