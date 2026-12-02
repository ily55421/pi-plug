/** BM25 中文混合检索引擎；不依赖宿主，索引可 JSON 序列化。 */
const WORD_RE = /[\p{Script=Han}]|[\p{Letter}\p{Number}]+/gu;
const HAN_RE = /^\p{Script=Han}$/u;
const HAN_ANY_RE = /\p{Script=Han}/u;
const HAN_RUN_RE = /\p{Script=Han}+/gu;

function normalizeText(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase();
}

function tokenizeUnicode(value) {
  return [...normalizeText(value).matchAll(WORD_RE)].map((match) => match[0]).filter(Boolean);
}

/** 汉字 unigram + 仅在原文连续汉字段内生成的 bigram。 */
function tokenize(value) {
  const text = normalizeText(value);
  const tokens = [...text.matchAll(WORD_RE)].map((match) => match[0]).filter(Boolean);
  for (const run of text.matchAll(HAN_RUN_RE)) {
    const chars = [...run[0]];
    for (let i = 0; i + 1 < chars.length; i++) tokens.push(chars[i] + chars[i + 1]);
  }
  return tokens;
}

let segmenter = null;
let segmenterFailed = false;

function tokenizeSegmented(value) {
  if (segmenterFailed) return [];
  try {
    if (!segmenter) segmenter = new Intl.Segmenter(["zh", "en"], { granularity: "word" });
    return [...segmenter.segment(normalizeText(value))]
      .filter((item) => item.isWordLike)
      .map((item) => item.segment);
  } catch {
    segmenterFailed = true;
    return [];
  }
}

/** 混合词频按两种切分结果的最大频次合并，避免重复叠加。 */
function tokenizeHybrid(value) {
  const base = tokenize(value);
  const segmented = tokenizeSegmented(value);
  const baseCounts = countTokens(base);
  const merged = [...base];
  const seenSegmented = new Map();
  for (const token of segmented) {
    const seen = (seenSegmented.get(token) || 0) + 1;
    seenSegmented.set(token, seen);
    if (seen > (baseCounts.get(token) || 0)) merged.push(token);
  }
  return merged;
}

function selectTokenizer(query) {
  return HAN_ANY_RE.test(normalizeText(query)) ? tokenizeHybrid : tokenize;
}

function trimBounds(text, start, end) {
  while (start < end && /\s/u.test(text[start])) start++;
  while (end > start && /\s/u.test(text[end - 1])) end--;
  return { start, end };
}

function safeHardEnd(text, start, maxEnd) {
  let end = Math.min(maxEnd, text.length);
  if (end < text.length && end > start) {
    const previous = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
  }
  if (end === start && start < text.length) end = Math.min(text.length, start + 2);
  return end;
}

function lastNaturalBoundary(text, start, end) {
  const window = text.slice(start, end);
  const boundaryRe = /[。！？.!?][”’"')\]}】》」』]*|[\t \r\n]+/gu;
  let boundary = -1;
  for (const match of window.matchAll(boundaryRe)) {
    const candidate = start + match.index + match[0].length;
    if (candidate > start && candidate <= end) boundary = candidate;
  }
  return boundary;
}

/**
 * 把原文切成严格有界的块。start/end 是 UTF-16 code unit 偏移，
 * 且 text 始终严格等于 source.slice(start, end)。
 */
function chunkText(value, { maxChars = 1200 } = {}) {
  const source = String(value ?? "");
  const numericMax = Number(maxChars);
  if (!Number.isFinite(numericMax) || numericMax < 2) throw new RangeError("maxChars must be a finite number >= 2");
  const max = Math.floor(numericMax);
  if (max < 2) throw new RangeError("maxChars must be >= 2");
  if (!source.trim()) return [];

  const chunks = [];
  let cursor = 0;
  while (cursor < source.length) {
    while (cursor < source.length && /\s/u.test(source[cursor])) cursor++;
    if (cursor >= source.length) break;

    const hardEnd = safeHardEnd(source, cursor, cursor + max);
    let end = hardEnd;
    if (hardEnd < source.length) {
      const natural = lastNaturalBoundary(source, cursor, hardEnd);
      if (natural > cursor) end = natural;
    }
    if (end <= cursor) end = safeHardEnd(source, cursor, cursor + max);

    const bounds = trimBounds(source, cursor, end);
    if (bounds.end > bounds.start) {
      chunks.push({ text: source.slice(bounds.start, bounds.end), start: bounds.start, end: bounds.end });
    }
    cursor = Math.max(end, cursor + 1);
  }
  return chunks;
}

function countTokens(tokens) {
  const counts = new Map();
  for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
  return counts;
}

function isSingleHan(token) {
  return token.length === 1 && HAN_RE.test(token);
}

/** 构建普通对象/数组形式的倒排表，能够直接写入 JSON 索引文件。 */
function prepareBm25(docs, tokenizer = tokenize) {
  const list = Array.isArray(docs) ? docs : [];
  const ids = [];
  const lengths = [];
  const postings = Object.create(null);
  let totalLength = 0;

  list.forEach((doc, index) => {
    ids.push(String(doc?.id ?? index));
    const tokens = tokenizer(doc?.text ?? "");
    const counts = countTokens(tokens);
    lengths.push(tokens.length);
    totalLength += tokens.length;
    for (const [token, tf] of counts) {
      if (!postings[token]) postings[token] = [];
      postings[token].push([index, tf]);
    }
  });

  return {
    mode: tokenizer === tokenizeHybrid ? "hybrid" : "base",
    docCount: ids.length,
    avgLen: ids.length ? totalLength / ids.length : 1,
    ids,
    lengths,
    postings,
  };
}

function rankPrepared(prepared, query, limit, tokenizer) {
  if (!prepared || !Array.isArray(prepared.ids) || !prepared.postings) return [];
  const queryTokenizer = tokenizer || (prepared.mode === "hybrid" ? tokenizeHybrid : tokenize);
  const queryTokens = [...new Set(queryTokenizer(query))];
  if (!queryTokens.length || !prepared.docCount) return [];
  const maximum = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : prepared.docCount;
  if (maximum === 0) return [];

  const k1 = 1.5;
  const b = 0.75;
  const avgLen = prepared.avgLen || 1;
  const scored = new Map();
  for (const token of queryTokens) {
    const entries = prepared.postings[token];
    if (!Array.isArray(entries) || !entries.length) continue;
    const df = entries.length;
    const idf = Math.log(1 + (prepared.docCount - df + 0.5) / (df + 0.5));
    const weight = isSingleHan(token) ? 0.15 : 1;
    for (const [docIndex, tf] of entries) {
      let item = scored.get(docIndex);
      if (!item) {
        item = { score: 0, strongHits: 0 };
        scored.set(docIndex, item);
      }
      if (!isSingleHan(token)) item.strongHits++;
      const length = prepared.lengths[docIndex] || 0;
      item.score += weight * idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * length) / avgLen)));
    }
  }

  return [...scored.entries()]
    .filter(([, item]) => item.strongHits > 0 && item.score > 0)
    .sort((a, b2) => b2[1].score - a[1].score || a[0] - b2[0])
    .slice(0, maximum)
    .map(([index, item]) => ({ id: prepared.ids[index], score: item.score }));
}

function rankBm25(docs, query, limit, tokenizer = selectTokenizer(query)) {
  const prepared = prepareBm25(docs, tokenizer);
  return rankPrepared(prepared, query, limit, tokenizer);
}

module.exports = {
  tokenize,
  tokenizeUnicode,
  tokenizeSegmented,
  tokenizeHybrid,
  selectTokenizer,
  prepareBm25,
  rankPrepared,
  rankBm25,
  chunkText,
};
