/**
 * Loop Brake —— 重复工具调用闸的纯逻辑层。
 *
 * 这一层不碰 ExtensionAPI、不碰网络与文件，也没有隐藏时钟依赖，
 * 因此可以在 Node 里直接单测，不需要起 agent。
 *
 * 设计对应 opencode 的 `doom_loop` 权限键："the same tool call repeats
 * 3 times with identical input"。比它多两件事：
 *   1. 连续重复才计数 —— 中间夹一次别的调用就清零，避免把「分页读取」
 *      这类夹杂其他动作的序列误判成死循环。
 *   2. 可配的「先警告后阻断」 —— 第一次撞线只提醒、不拦，第二次才阻断，
 *      给模型一次自我纠正的机会。
 */

import { createHash } from "node:crypto";
/** 命中次数达到这个值就不再累积（防止内存无谓增长）。 */
const COUNT_CEILING = 1000;

/** toolName 的长度上限；超长的名字一律截断，避免异常输入撑爆指纹。 */
const MAX_TOOL_NAME = 120;

/** 兼容文本表示中单个字符串的头部截断长度。 */
const MAX_STRING = 2048;

/** 兼容文本表示的尾部摘要长度。 */
const MAX_STRING_TAIL = 64;

/** 兼容文本表示中最多保留的对象键数。 */
const MAX_KEYS = 64;

/** 兼容文本表示中最多保留的数组元素数。 */
const MAX_ARRAY = 200;

/**
 * 跨参数失败的止损策略：类别累计触发提醒，同一路径重复失败才阻断。
 * 不因历史错误直接封锁尚未验证的新路径。
 */
const CROSS_PARAM_FAILURE_LIMIT = 6;

/** 失败类别：只分四档，够用且稳定（与 fork 的 message-based bucket 一致）。 */
const FAILURE_CATEGORIES = Object.freeze({
  NOT_FOUND: "not-found",
  TIMEOUT: "timeout",
  INVALID: "invalid",
  ERROR: "error",
});


/** 入参里可能承载路径的字段名（按优先级）。 */
const PATH_FIELDS = Object.freeze(["file_path", "filePath", "path", "file", "target", "directory"]);

/** 会话内失败状态上限，防止大量唯一路径放大内存与快照成本。 */
const MAX_FAILURE_CATEGORY_BUCKETS = 128;
const MAX_FAILURE_PATH_BUCKETS = 256;
const MAX_FAILURE_ADVISED_KEYS = 512;
const MAX_PATH_BUCKET_LENGTH = 256;
const KEY_SEPARATOR = String.fromCharCode(0);
const MAX_DIGEST_NODES = 100_000;
const MAX_DIGEST_CODE_UNITS = 1_000_000;
const MAX_FAILURE_TEXT_CODE_UNITS = 8_192;
let oversizedFingerprintSequence = 0;

/** 默认设置。调用方可以在插件设置里覆盖其中任意一项。 */
const DEFAULTS = Object.freeze({
  enabled: true,
  threshold: 3,
  /** "warn" = 第一次撞线只警告；"block" = 第一次撞线就阻断。 */
  mode: "warn",
  /** 观察名单：这些工具即使撞线也永不止损（例如合法的轮询）。 */
  ignoreTools: [],
});

/**
 * 生成有界、可读的兼容文本表示。重复判定使用 canonicalDigest()，
 * 此函数保留原有截断规则供诊断和外部调用使用。
 */
function canonicalize(value, depth = 0) {
  if (value === null) return "null";
  if (value === undefined) return "undefined";

  const type = typeof value;

  if (type === "string") {
    if (value.length <= MAX_STRING) return JSON.stringify(value);
    const tail = value.slice(-MAX_STRING_TAIL);
    return `${JSON.stringify(value.slice(0, MAX_STRING))}~(len:${value.length},tail:${JSON.stringify(tail)})`;
  }

  if (type === "number" || type === "boolean" || type === "bigint") return String(value);
  if (type === "function") return "[function]";
  if (type === "symbol") return "[symbol]";

  if (depth >= 8) return `[depth:${depth}]`;

  if (Array.isArray(value)) {
    const head = value.slice(0, MAX_ARRAY).map((item) => canonicalize(item, depth + 1));
    return value.length > MAX_ARRAY
      ? `[${head.join(",")},~(len:${value.length})]`
      : `[${head.join(",")}]`;
  }

  if (type === "object") {
    const keys = Object.keys(value).sort();
    const kept = keys.slice(0, MAX_KEYS);
    const parts = kept.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key], depth + 1)}`);
    const truncated = keys.length > MAX_KEYS ? `,~(keys:${keys.length})` : "";
    return `{${parts.join(",")}${truncated}}`;
  }

  return `[${type}]`;
}
function canonicalDigest(value, { normalizeWhitespace = false } = {}) {
  const hash = createHash("sha256");
  const active = new WeakSet();
  let nodes = 0;
  let codeUnits = 0;

  function addBudget(text) {
    codeUnits += text.length;
    if (codeUnits > MAX_DIGEST_CODE_UNITS) throw new DigestBudgetExceeded();
  }

  function token(kind, raw = "") {
    const text = String(raw);
    addBudget(text);
    hash.update(`${kind.length}:${kind}:${Buffer.byteLength(text, "utf8")}:`);
    hash.update(text);
    hash.update(";");
  }

  const stack = [{ kind: "value", value }];
  while (stack.length > 0) {
    if (++nodes > MAX_DIGEST_NODES) throw new DigestBudgetExceeded();
    const frame = stack.pop();

    if (frame.kind === "array") {
      if (frame.index >= frame.value.length) {
        active.delete(frame.value);
        token("end");
        continue;
      }
      const index = frame.index;
      frame.index += 1;
      stack.push(frame);
      if (Object.prototype.hasOwnProperty.call(frame.value, index)) {
        stack.push({ kind: "value", value: frame.value[index] });
      } else {
        token("hole");
      }
      continue;
    }

    if (frame.kind === "object") {
      if (frame.index >= frame.keys.length) {
        active.delete(frame.value);
        token("end");
        continue;
      }
      const key = frame.keys[frame.index];
      frame.index += 1;
      token("key", key);
      stack.push(frame);
      stack.push({ kind: "value", value: frame.value[key] });
      continue;
    }

    const current = frame.value;
    if (current === null) {
      token("null");
      continue;
    }
    if (current === undefined) {
      token("undefined");
      continue;
    }

    const type = typeof current;
    if (type === "string") {
      if (current.length > MAX_DIGEST_CODE_UNITS - codeUnits) throw new DigestBudgetExceeded();
      token("string", normalizeWhitespace ? current.replace(/\s+/g, " ").trim() : current);
      continue;
    }
    if (type === "number") {
      token("number", Object.is(current, -0) ? "0" : String(current));
      continue;
    }
    if (type === "boolean") {
      token("boolean", current ? "true" : "false");
      continue;
    }
    if (type === "bigint") {
      token("bigint", String(current));
      continue;
    }
    if (type === "function" || type === "symbol") {
      token(type);
      continue;
    }
    if (active.has(current)) {
      token("cycle");
      continue;
    }

    active.add(current);
    if (Array.isArray(current)) {
      if (current.length > MAX_DIGEST_NODES - nodes) throw new DigestBudgetExceeded();
      token("array", current.length);
      stack.push({ kind: "array", value: current, index: 0 });
    } else {
      const keys = [];
      let keyCodeUnits = codeUnits;
      for (const key in current) {
        if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
        if (keys.length >= MAX_DIGEST_NODES || (keyCodeUnits += key.length) > MAX_DIGEST_CODE_UNITS) {
          throw new DigestBudgetExceeded();
        }
        keys.push(key);
      }
      keys.sort();
      token("object", keys.length);
      stack.push({ kind: "object", value: current, keys, index: 0 });
    }
  }

  return hash.digest("hex");
}
/** 把结果压成摘要；超预算或形状异常时用唯一值标记为未知变化。 */
function resultDigest(result) {
  if (result === undefined) return null;
  if (result === null) return "null";
  try {
    return canonicalDigest(result, { normalizeWhitespace: true });
  } catch {
    return `unknown-result:${++oversizedFingerprintSequence}`;
  }
}

class DigestBudgetExceeded extends Error {}

/**
 * 判断一次结算是否算「失败」，并给出类别。
 *
 * 四档固定分类，与 fork 的 message-based bucket 对齐：
 * not-found / timeout / invalid / error。分桶的意义在于：「not-found 5 次」
 * 是探索，「not-found 5 次 + invalid 2 次」还是探索 —— 合并成 7 次就会误杀。
 *
 * @returns {{failed: boolean, category: string|null, message: string}}
 */
function classifyOutcome(result) {
  const raw =
    typeof result === "string"
      ? result.slice(0, MAX_FAILURE_TEXT_CODE_UNITS)
      : result && typeof result === "object"
        ? safeJoinText(result, MAX_FAILURE_TEXT_CODE_UNITS)
        : String(result ?? "").slice(0, MAX_FAILURE_TEXT_CODE_UNITS);
  const text = String(raw || "");

  const flaggedError =
    Boolean(result && typeof result === "object" && (result.isError === true || result.error || result.is_error === true));

  const lower = text.toLowerCase();
  let category = null;
  if (/not found|no such file|does not exist|enoent|cannot find|no matches/.test(lower)) {
    category = FAILURE_CATEGORIES.NOT_FOUND;
  } else if (/timed out|timeout|etimedout|deadline exceeded/.test(lower)) {
    category = FAILURE_CATEGORIES.TIMEOUT;
  } else if (/invalid|malformed|unexpected token|parse error|syntaxerror|cannot parse/.test(lower)) {
    category = FAILURE_CATEGORIES.INVALID;
  } else if (flaggedError) {
    category = FAILURE_CATEGORIES.ERROR;
  }

  const failed = category !== null;
  const message = text.replace(/\s+/g, " ").trim().slice(0, 200);
  return { failed, category, message };
}

/** 把结果对象里的文本片段限制在固定长度内，用于失败分类。 */
function safeJoinText(result, maxLength = MAX_FAILURE_TEXT_CODE_UNITS) {
  if (Array.isArray(result)) {
    const parts = [];
    let length = 0;
    let items = 0;
    for (const item of result) {
      if (++items > MAX_DIGEST_NODES) break;
      const text = typeof item === "string"
        ? item
        : item && typeof item === "object" && typeof item.text === "string"
          ? item.text
          : "";
      if (!text) continue;
      const piece = text.slice(0, Math.max(0, maxLength - length));
      if (piece) parts.push(piece);
      length += piece.length;
      if (length >= maxLength) break;
    }
    return parts.join(" ").slice(0, maxLength);
  }
  if (typeof result.message === "string") return result.message.slice(0, maxLength);
  if (typeof result.content === "string") return result.content.slice(0, maxLength);
  return "";
}

/** 从路径参数生成有长度上限的桶键；超预算的路径不参与硬阻断。 */
function pathBucketOf(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  for (const field of PATH_FIELDS) {
    const value = input[field];
    if (typeof value !== "string") continue;
    if (value.length > MAX_DIGEST_CODE_UNITS) return null;
    if (!value.trim()) continue;
    let normalized = value.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
    if (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
    if (normalized.length > MAX_PATH_BUCKET_LENGTH) {
      const suffix = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
      normalized = `${normalized.slice(0, MAX_PATH_BUCKET_LENGTH - suffix.length - 1)}~${suffix}`;
    }
    return normalized;
  }
  return null;
}


/** 有界 LRU 风格 Map：更新条目移至末尾，超限时淘汰最旧项。 */
function setBoundedMap(map, key, value, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

/** 有界去重集合，返回本次是否新增。 */
function addBoundedSet(set, key, limit) {
  if (set.has(key)) return false;
  set.add(key);
  while (set.size > limit) set.delete(set.values().next().value);
  return true;
}

/** 失败基线文案：类别累计只提醒；路径桶到上限前一次提醒。 */
function failureAdvisory({ displayName, limit, category, pathBucket }) {
  const where = pathBucket ? ` around ${JSON.stringify(pathBucket)}` : "";
  return (
    `Failure guard: ${displayName} has failed ${limit} times since its last success in this session${where}` +
    (category ? ` (mostly ${category})` : "") +
    `. Repeating failures without progress is not helping. ` +
    `Inspect the underlying problem, change the approach, or report the blocker to the user.`
  );
}

/** 路径桶达到上限时的阻断文案。 */
function failureBlockReason({ displayName, limit, category, pathBucket }) {
  const where = pathBucket ? ` around ${JSON.stringify(pathBucket)}` : "";
  return (
    `Blocked: ${displayName} kept failing on the same path${where} ` +
    `(${limit} failures${category ? `, mostly ${category}` : ""}). ` +
    `The loop-brake extension stopped this call after repeated failures on that path. ` +
    `Report what is failing or retry after changing the underlying conditions.`
  );
}

/**
 * 参数相同但结果变了 —— 说明调用在取新信息（状态轮询、分页、等待完成）。
 * 这类序列必须放行，否则一个正常的长任务会被闸门卡死。
 */
function pollingNotice({ displayName, count }) {
  return (
    `Note: ${displayName} returned a different result on repeat #${count}; ` +
    `this is treated as polling, not a loop, and is not being blocked.`
  );
}

/**
 * 由工具名与入参算出一次调用的身份。
 * `input === undefined`（没有入参的工具，如 todo_read）也是合法身份。
 */
function fingerprint(toolName, input) {
  const rawName = typeof toolName === "string" ? toolName : String(toolName);
  let name = rawName;
  if (rawName.length > MAX_TOOL_NAME) {
    const nameDigest = rawName.length > MAX_DIGEST_CODE_UNITS
      ? `oversized-tool:${++oversizedFingerprintSequence}`
      : canonicalDigest(rawName).slice(0, 16);
    name = `${rawName.slice(0, MAX_TOOL_NAME - 17)}~${nameDigest}`;
  }

  let inputDigest;
  try {
    inputDigest = canonicalDigest(input);
  } catch (error) {
    if (!(error instanceof DigestBudgetExceeded)) throw error;
    inputDigest = `oversized-input:${++oversizedFingerprintSequence}`;
  }
  return `${name}${KEY_SEPARATOR}${inputDigest}`;
}

/**
 * 把插件设置读成一份完整、可信的配置。
 * 任何字段缺失、类型不对、越界，都回落到默认值 —— 绝不让脏设置把闸门关掉
 * 或者让它变成永远不触发。唯一的例外是 `enabled: false`，那是用户显式关闸。
 */
function normalizeSettings(raw) {
  const settings = raw && typeof raw === "object" ? raw : {};

  const enabled = settings.enabled === false ? false : DEFAULTS.enabled;

  const rawThreshold = settings.threshold;
  const parsed = typeof rawThreshold === "number" ? rawThreshold : Number(rawThreshold);
  const threshold =
    Number.isFinite(parsed) && parsed >= 2 && parsed <= 20 ? Math.floor(parsed) : DEFAULTS.threshold;

  const mode = settings.mode === "block" ? "block" : DEFAULTS.mode;

  const ignoreTools = Array.isArray(settings.ignoreTools)
    ? settings.ignoreTools
        .filter((item) => typeof item === "string" && item.trim())
        .map((item) => item.trim())
    : [];

  return { enabled, threshold, mode, ignoreTools };
}

/** 一句话描述入参形状，让模型一眼看出「同在哪里」。不泄露大段内容。 */
function describe(input) {
  if (input === undefined || input === null) return "no arguments";
  if (Array.isArray(input)) return `an argument array of length ${input.length}`;
  if (typeof input !== "object") return `${typeof input} arguments`;
  const keys = Object.keys(input);
  if (keys.length === 0) return "empty arguments";
  const shown = keys.slice(0, 4).map((key) => shortValue(key, input[key]));
  return keys.length > 4 ? `arguments {${shown.join(", ")}, …}` : `arguments {${shown.join(", ")}}`;
}

/** 单个值的一行缩略。 */
function shortValue(key, value) {
  if (typeof value === "string") {
    const flat = value.replace(/\s+/g, " ").trim();
    const clipped = flat.length > 32 ? `${flat.slice(0, 32)}…` : flat;
    return `${key}=${JSON.stringify(clipped)}`;
  }
  if (Array.isArray(value)) return `${key}=[${value.length}]`;
  if (value && typeof value === "object") return `${key}={…}`;
  return `${key}=${String(value)}`;
}

/** 生成留给模型的首条警告。必须给出下一步动作，否则模型只会重试。 */
function warnReason({ displayName, threshold, input }) {
  const shaped = describe(input);
  return (
    `Detected ${threshold} consecutive identical calls to ${displayName} with ${shaped}. ` +
    `Repeating the exact same call will not change the result. ` +
    `Change the arguments, switch to a different tool, or report the blocker to the user instead of retrying.`
  );
}

/** 生成阻断原因。语气要硬，但仍给出路，避免模型卡死。 */
function blockReason({ displayName, threshold, input }) {
  const shaped = describe(input);
  return (
    `Blocked: ${threshold} identical back-to-back calls to ${displayName} with ${shaped}. ` +
    `The loop-brake extension stopped this call because an identical one already ran ${threshold} times. ` +
    `Do not retry the same arguments. Either change the arguments, use a different strategy, or tell the user what is blocking you.`
  );
}

/**
 * 闸门本体。状态只有三项：上一次调用的身份、当前连续次数、是否已警告过。
 *
 * `observe()` 返回三者之一：
 *   { action: "allow", count }          放行
 *   { action: "warn",  reason, count }   放行 + 附加警告（计数已达阈值）
 *   { action: "block", reason, count }   阻断（警告过之后仍继续，或 block 模式撞线）
 */
class LoopBrake {
  /**
   * @param {object} [options]
   * @param {object} [options.settings] 插件设置原始值，会经 normalizeSettings 净化
   */
  constructor(options = {}) {
    this.settings = normalizeSettings(options.settings);
    /** 上一次调用的指纹；null 表示还没有历史。 */
    this.last = null;
    /** 当前连续重复次数；0 表示没有活跃的连续段。 */
    this.count = 0;
    /** 是否已经在本连续段里警告过。 */
    this.warned = false;
    /**
     * 当前连续段里「上一次结算得到的结果摘要」。
     *
     * null = 本段还没有任何一次结算（或宿主不派发 tool_result）。
     * 这个字段是「结果参与键」的开关：它为 null 时按纯参数语义判定
     * （0.2.x 的行为），一旦有过结算就按「同参同结果」判定，
     * 于是同参不同结果的轮询不会被当成死循环。
     */
    this.lastDigest = null;
    /** 本连续段里已确认「同参同结果」的结算次数。轮询时为 1。 */
    this.settledCount = 0;
    /**
     * 跨参数失败计数。
     * byCategory: `${tool}\u0000${category}` -> 次数
     * byPath:     `${tool}\u0000${pathBucket}` -> 次数
     * 两个桶独立累计（fork 的 design：合并会把「探索」误判成「空转」）。
     */
    this.failureByCategory = new Map();
    this.failureByPath = new Map();
    /** 已发过 advisory 的键，避免同一桶反复提醒。 */
    this.advisedKeys = new Set();
    /** 待递进上下文的提醒（由 context 事件消费）。 */
    this.pendingWarning = null;
    /** 统计：仅供状态命令与视图使用。 */
    this.stats = {
      checked: 0,
      warned: 0,
      blocked: 0,
      resets: 0,
      lastBlocked: null,
      settled: 0,
      polls: 0,
      failureAdvisories: 0,
      failureBlocks: 0,
    };
  }

  /** 运行期改设置（用户改插件设置后触发）。改设置会清空连续段。 */
  updateSettings(raw) {
    this.settings = normalizeSettings(raw);
    this.reset("settings changed");
  }

  /**
   * 观察一次调用（`tool_call` 时）。
   *
   * 判定分两种语义，由 `lastDigest` 是否已知决定：
   *
   * 1. **纯参数语义**（`lastDigest === null`，即本段还没有任何一次结算，
   *    或宿主不派发 `tool_result`）：与 0.2.x 完全一致 —— 同参即累加。
   *    这条路径必须保留：它是「拿不到结果」时的降级行为，也是既有测试的契约。
   *
   * 2. **结果参与语义**（`lastDigest !== null`）：只有在「参数相同 **且**
   *    上一次的结果摘要与再上一次一致」时才算重复。判定用已结算的
   *    `settledCount` 推演：若本次结算结果与上次相同，计数会成为
   *    `settledCount + 1`；这个推演值撞线才拦。
   *
   * 为什么用推演而不是等结算：`tool_call` 是唯一能阻断的位置，而结果只有
   * 执行完才有。若等到 `tool_result` 再判，就已经付出了一次完整调用。
   * 误判的代价由 `settled()` 兜底：结果真的变了就立刻把计数回落到 1。
   *
   * @param {string} toolName
   * @param {unknown} input
   * @returns {{action: "allow"|"warn"|"block", reason?: string, count: number, polling?: boolean}}
   */
  observe(toolName, input) {
    const settings = this.settings;
    if (!settings.enabled) return { action: "allow", count: 0 };

    const name = typeof toolName === "string" ? toolName : String(toolName);
    if (settings.ignoreTools.includes(name)) return { action: "allow", count: 0 };

    this.stats.checked += 1;

    /**
     * 跨参数失败判定必须**先于**身份比较。
     *
     * 它的场景本身就是「每次参数都不同」，所以那些调用永远走不进
     * 「身份相同」分支 —— 放在里面等于永远不触发（v0.3.0 初稿的真实缺陷，
     * 由 tests/v03.test.mjs 的「两种病因共存」用例抓出）。
     */
    const crossParam = this.crossParamVerdict(name, input);
    if (crossParam) return crossParam;

    const current = fingerprint(name, input);

    // 身份变了：连续段结束，重新从 1 开始。这就是「连续」语义的落点。
    if (this.last !== current) {
      if (this.last !== null) this.stats.resets += 1;
      this.last = current;
      this.count = 1;
      this.settledCount = 0;
      this.lastDigest = null;
      this.warned = false;
      return { action: "allow", count: 1 };
    }

    // 身份相同。参数层面已经是在重复了。
    const displayName = name.length > 40 ? `${name.slice(0, 40)}…` : name;

    // 结果参与语义：本段有过结算，且结算确认过「同参同结果」。
    // 若 settledCount 为 0（只有过结算但每次结果都变），说明是轮询 —— 放行。
    if (this.lastDigest !== null) {
      const predicted = Math.min(this.settledCount + 1, COUNT_CEILING);
      this.count = predicted;
      const count = predicted;
      const info = { displayName, threshold: settings.threshold, input };

      // 轮询：结果每次都变，settledCount 停在低位，永不撞线。
      if (predicted < settings.threshold) {
        this.stats.polls += 1;
        return { action: "allow", count, polling: true };
      }

      if (!this.warned && settings.mode === "block") {
        this.stats.blocked += 1;
        this.stats.lastBlocked = { tool: name, at: Date.now(), count };
        return { action: "block", reason: blockReason(info), count };
      }
      if (!this.warned) {
        this.warned = true;
        this.stats.warned += 1;
        return { action: "warn", reason: warnReason(info), count };
      }
      this.stats.blocked += 1;
      this.stats.lastBlocked = { tool: name, at: Date.now(), count };
      return { action: "block", reason: blockReason(info), count };
    }

    // 纯参数语义（降级路径，0.2.x 行为）。
    this.count = Math.min(this.count + 1, COUNT_CEILING);
    const count = this.count;
    const info = { displayName, threshold: settings.threshold, input };

    if (count >= settings.threshold && !this.warned && settings.mode === "block") {
      this.stats.blocked += 1;
      this.stats.lastBlocked = { tool: name, at: Date.now(), count };
      return { action: "block", reason: blockReason(info), count };
    }

    if (count >= settings.threshold && !this.warned) {
      this.warned = true;
      this.stats.warned += 1;
      return { action: "warn", reason: warnReason(info), count };
    }

    if (this.warned) {
      this.stats.blocked += 1;
      this.stats.lastBlocked = { tool: name, at: Date.now(), count };
      return { action: "block", reason: blockReason(info), count };
    }

    return { action: "allow", count };
  }

  /**
   * 跨参数失败的判定（`tool_call` 时）。
   *
   * 与「同参重复」是**两个不同的病因**，因此各有各的阈值与文案：
   * 前者是「换了参数还在撞同一堵墙」，后者是「一字不改地重试」。
   *
   * 达到上限时收束（返回 block），达到上限前一次给 advisory（挂到
   * pendingWarning，由 context 事件递进），其余放行。
   *
   * @returns {{action: "allow"|"warn"|"block", reason?: string, count: number}|null}
   */
  /**
   * 类别累计只用于提醒：执行前无法知道新参数会不会成功。
   * 只有同一归一化路径已反复失败时，才在执行前阻断。
   */
  crossParamVerdict(toolName, input) {
    const name = toolName;
    const displayName = name.length > 40 ? `${name.slice(0, 40)}…` : name;
    const category = this.dominantCategory(name);
    const pathBucket = pathBucketOf(input);
    const catCount = category ? this.failureByCategory.get(`${name}${KEY_SEPARATOR}${category}`) || 0 : 0;
    const pathCount = pathBucket ? this.failureByPath.get(`${name}${KEY_SEPARATOR}${pathBucket}`) || 0 : 0;

    if (pathBucket && pathCount >= CROSS_PARAM_FAILURE_LIMIT) {
      const key = `${name}${KEY_SEPARATOR}${pathBucket}${KEY_SEPARATOR}block`;
      if (addBoundedSet(this.advisedKeys, key, MAX_FAILURE_ADVISED_KEYS)) {
        this.stats.failureBlocks += 1;
        this.stats.lastBlocked = { tool: name, at: Date.now(), count: pathCount };
      }
      return {
        action: "block",
        reason: failureBlockReason({ displayName, limit: pathCount, category, pathBucket }),
        count: pathCount,
      };
    }

    const categoryAdvisory = catCount === CROSS_PARAM_FAILURE_LIMIT - 1;
    const pathAdvisory = Boolean(pathBucket && pathCount === CROSS_PARAM_FAILURE_LIMIT - 1);
    if (categoryAdvisory || pathAdvisory) {
      const advisoryPath = pathAdvisory ? pathBucket : null;
      const advisoryCount = pathAdvisory ? pathCount : catCount;
      const key = pathAdvisory
        ? `${name}${KEY_SEPARATOR}${pathBucket}${KEY_SEPARATOR}advise`
        : `${name}${KEY_SEPARATOR}${category || ""}${KEY_SEPARATOR}advise`;
      if (addBoundedSet(this.advisedKeys, key, MAX_FAILURE_ADVISED_KEYS)) {
        this.stats.failureAdvisories += 1;
        this.pendingWarning = {
          tool: name,
          text: failureAdvisory({
            displayName,
            limit: advisoryCount,
            category,
            pathBucket: advisoryPath,
          }),
        };
      }
    }

    return null;
  }

  /** 某个工具当前最主要的失败类别（次数最多的那一档）。 */
  dominantCategory(toolName) {
    let best = null;
    let bestCount = 0;
    for (const category of Object.values(FAILURE_CATEGORIES)) {
      const count = this.failureByCategory.get(`${toolName}${KEY_SEPARATOR}${category}`) || 0;
      if (count > bestCount) {
        bestCount = count;
        best = category;
      }
    }
    return best;
  }

  /**
   * 由 `tool_result` 调起：把这次调用的结果纳入判定。
   *
   * 同时承担三件事：
   *   1. **结果参与键的落点** —— 记录本次结果摘要。摘要变了说明是轮询，
   *      计数立刻回落到 1，`observe` 的推演就不会误判。
   *   2. **跨参数失败计数** —— 按 (工具, 类别) 与 (工具, 路径) 分桶累加；
   *      成功则清零该工具在两个桶里的全部计数（一次成功证明它在推进）。
   *   3. 统计与状态。
   *
   * 这个方法**只读事件、不改判定结论**：它修正的是下一次 observe 的输入。
   *
   * @param {string} toolName
   * @param {unknown} input
   * @param {unknown} result 工具结果（形状由宿主决定）
   * @returns {{failed: boolean, category: string|null, digest: string|null, polling: boolean}}
   */
  settled(toolName, input, result) {
    const outcome = { failed: false, category: null, digest: null, polling: false };
    const settings = this.settings;
    if (!settings.enabled) return outcome;

    const name = typeof toolName === "string" ? toolName : String(toolName);
    if (settings.ignoreTools.includes(name)) return outcome;

    this.stats.settled += 1;

    const digest = resultDigest(result);
    outcome.digest = digest;

    const current = fingerprint(name, input);
    if (this.last === current) {
      if (this.lastDigest === null) {
        this.lastDigest = digest;
        this.settledCount = 1;
        if (digest !== null) {
          this.count = 1;
          this.warned = false;
          if (typeof this.pendingWarning === "string") this.pendingWarning = null;
        }
      } else if (this.lastDigest === digest) {
        this.settledCount = Math.min(this.settledCount + 1, COUNT_CEILING);
      } else {
        this.lastDigest = digest;
        this.settledCount = 1;
        this.count = 1;
        this.warned = false;
        if (typeof this.pendingWarning === "string") this.pendingWarning = null;
        outcome.polling = true;
        this.stats.polls += 1;
      }
    }

    const verdict = classifyOutcome(result);
    outcome.failed = verdict.failed;
    outcome.category = verdict.category;

    if (verdict.failed) {
      const catKey = `${name}${KEY_SEPARATOR}${verdict.category}`;
      setBoundedMap(
        this.failureByCategory,
        catKey,
        Math.min((this.failureByCategory.get(catKey) || 0) + 1, COUNT_CEILING),
        MAX_FAILURE_CATEGORY_BUCKETS,
      );
      const pathBucket = pathBucketOf(input);
      if (pathBucket) {
        const pathKey = `${name}${KEY_SEPARATOR}${pathBucket}`;
        setBoundedMap(
          this.failureByPath,
          pathKey,
          Math.min((this.failureByPath.get(pathKey) || 0) + 1, COUNT_CEILING),
          MAX_FAILURE_PATH_BUCKETS,
        );
      }
    } else {
      this.clearFailures(name);
    }

    return outcome;
  }

  /** 清掉某个工具的跨参数失败计数（成功或手动重置时）。 */
  clearFailures(toolName) {
    const prefix = `${toolName}${KEY_SEPARATOR}`;
    for (const map of [this.failureByCategory, this.failureByPath]) {
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
    for (const key of [...this.advisedKeys]) {
      if (key.startsWith(prefix)) this.advisedKeys.delete(key);
    }
    // 该工具有过成功就撤掉它自己挂着的 advisory；别的工具的提醒不受影响。
    if (this.pendingWarning && this.pendingWarning.tool === toolName) {
      this.pendingWarning = null;
    }
  }

  /** 清空连续段、失败计数和所有尚未发送的提醒。 */
  reset(reason = "manual") {
    this.last = null;
    this.count = 0;
    this.warned = false;
    this.lastDigest = null;
    this.settledCount = 0;
    this.failureByCategory.clear();
    this.failureByPath.clear();
    this.advisedKeys.clear();
    this.pendingWarning = null;
    this.lastResetReason = reason;
  }

  /** 快照，供状态命令与视图使用。 */
  snapshot() {
    return {
      settings: { ...this.settings, ignoreTools: [...this.settings.ignoreTools] },
      active: this.last !== null,
      consecutive: this.count,
      warned: this.warned,
      resultAware: this.lastDigest !== null,
      settledCount: this.settledCount,
      failures: {
        byCategory: Object.fromEntries(this.failureByCategory),
        pathBucketCount: this.failureByPath.size,
        limit: CROSS_PARAM_FAILURE_LIMIT,
        outstandingWarning: this.pendingWarning ? true : false,
      },
      lastResetReason: this.lastResetReason ?? null,
      stats: { ...this.stats },
    };
  }
}

export {
  COUNT_CEILING,
  CROSS_PARAM_FAILURE_LIMIT,
  DEFAULTS,
  FAILURE_CATEGORIES,
  LoopBrake,
  MAX_DIGEST_CODE_UNITS,
  MAX_DIGEST_NODES,
  MAX_ARRAY,
  MAX_KEYS,
  MAX_STRING,
  MAX_STRING_TAIL,
  MAX_TOOL_NAME,
  PATH_FIELDS,
  blockReason,
  canonicalize,
  classifyOutcome,
  describe,
  failureAdvisory,
  failureBlockReason,
  fingerprint,
  normalizeSettings,
  pathBucketOf,
  pollingNotice,
  resultDigest,
  warnReason,
};
