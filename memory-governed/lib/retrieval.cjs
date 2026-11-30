"use strict";
const { normalize, MAX_INDEX_SCOPES } = require("./core.cjs");
const SINGLE_HAN = /^\p{Script=Han}$/u;
let segmenter;

// bigram 仅在连续汉字段内生成，不跨越标点、空白或拉丁词。
function tokenize(value) {
  const text = normalize(value);
  const tokens = [...text.replace(/\p{Script=Han}+/gu, " ").matchAll(/[\p{Letter}\p{Number}]+/gu)].map((m) => m[0]);
  for (const match of text.matchAll(/\p{Script=Han}+/gu)) {
    const chars = [...match[0]];
    tokens.push(...chars);
    for (let i = 1; i < chars.length; i++) tokens.push(chars[i - 1] + chars[i]);
  }
  return tokens;
}
function tokenizeSegmented(value) {
  try {
    if (!segmenter) segmenter = new Intl.Segmenter(["zh", "en"], { granularity: "word" });
    return [...segmenter.segment(normalize(value))].filter((s) => s.isWordLike).map((s) => s.segment);
  } catch {
    return [];
  }
}
function tokenizeHybrid(value) {
  const tokens = tokenize(value);
  const base = frequencies(tokens);
  const segmented = frequencies(tokenizeSegmented(value));
  // 两种分词通道取最大词频，避免重复相加，也不把真实重复词压成一次。
  for (const [token, count] of segmented) {
    for (let i = base.get(token) || 0; i < count; i++) tokens.push(token);
  }
  return tokens;
}
function frequencies(tokens) {
  const counts = new Map();
  for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
  return counts;
}
function buildIndex(docs, tokenizer = tokenizeHybrid) {
  const df = new Map();
  const entries = docs.map((doc) => {
    const tokens = tokenizer(doc.text);
    const tf = frequencies(tokens);
    for (const token of tf.keys()) df.set(token, (df.get(token) || 0) + 1);
    return { id: doc.id, normalized: normalize(doc.text), length: tokens.length, tf };
  });
  return { entries, df, averageLength: entries.reduce((sum, d) => sum + d.length, 0) / entries.length || 1, tokenizer };
}
function searchIndex(index, query, limit = index.entries.length) {
  const normalized = normalize(query);
  const queryTokens = [...new Set(index.tokenizer(normalized))];
  if (!queryTokens.length || !index.entries.length) return [];
  const meaningful = queryTokens.filter((t) => !SINGLE_HAN.test(t));
  const allowSingleHan = !meaningful.length && [...normalized].length === 1;
  const count = index.entries.length;
  const scored = [];
  for (const doc of index.entries) {
    if (!allowSingleHan && (!meaningful.length || !meaningful.some((t) => doc.tf.has(t)))) continue;
    let score = 0;
    for (const token of queryTokens) {
      const frequency = doc.tf.get(token);
      if (!frequency) continue;
      const occurrences = index.df.get(token) || 0;
      const idf = Math.log(1 + (count - occurrences + 0.5) / (occurrences + 0.5));
      const weight = SINGLE_HAN.test(token) && !allowSingleHan ? 0.1 : 1;
      score += weight * idf * (frequency * 2.5 / (frequency + 1.5 * (0.25 + 0.75 * doc.length / index.averageLength)));
    }
    if (doc.normalized.includes(normalized)) score += 0.5;
    if (score > 0) scored.push({ id: doc.id, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
}
function rankBm25(docs, query, limit, tokenizer = tokenizeHybrid) {
  return searchIndex(buildIndex(docs, tokenizer), query, limit);
}
function searchText(record) {
  // 旧版自动键复制了完整正文；新版自动键是哈希，二者都不应重复参与词频。
  const auto = record.semanticKeyGenerated || normalize(record.semanticKey) === normalize(`${record.category}:${record.text}`);
  return auto ? record.text : `${record.text} ${record.semanticKey}`;
}
function createRetriever() {
  const cache = new Map();
  let builds = 0;
  let hits = 0;
  function rank(scopeKey, records, query) {
    const searchable = records.filter((r) => r.status === "confirmed" || r.status === "candidate");
    const signature = JSON.stringify(searchable.map((r) => [r.id, r.revision, r.text, r.semanticKey, r.semanticKeyGenerated, r.status]));
    let entry = cache.get(scopeKey);
    if (!entry || entry.signature !== signature) {
      entry = { signature, index: buildIndex(searchable.map((r) => ({ id: r.id, text: searchText(r) }))) };
      builds++;
    } else {
      hits++;
    }
    cache.delete(scopeKey);
    cache.set(scopeKey, entry);
    while (cache.size > MAX_INDEX_SCOPES) cache.delete(cache.keys().next().value);
    return searchIndex(entry.index, query);
  }
  return { rank, clear: () => cache.clear(), stats: () => ({ entries: cache.size, builds, hits }) };
}
module.exports = { tokenize, tokenizeSegmented, tokenizeHybrid, buildIndex, searchIndex, rankBm25, searchText, createRetriever };
