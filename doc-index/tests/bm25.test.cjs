const test = require("node:test");
const assert = require("node:assert/strict");
const bm25 = require("../lib/bm25.js");

function counts(tokens) {
  return tokens.reduce((result, token) => result.set(token, (result.get(token) || 0) + 1), new Map());
}

test("中文 bigram 不跨标点、英文、空格或换行", () => {
  const tokens = bm25.tokenize("用户。权限 Redis 层\n缓存");
  assert.ok(tokens.includes("用户"));
  assert.ok(tokens.includes("权限"));
  assert.ok(tokens.includes("缓存"));
  assert.ok(!tokens.includes("户权"));
  assert.ok(!tokens.includes("限层"));
  assert.ok(!tokens.includes("层缓"));
});

test("NFKC 和大小写归一化对基础及混合分词一致", () => {
  assert.deepEqual(bm25.tokenize("ＲＥＡＣＴ"), ["react"]);
  assert.deepEqual(bm25.tokenizeUnicode("ＡＢＣ"), ["abc"]);
  assert.ok(bm25.tokenizeHybrid("ＲＥＤＩＳ").includes("redis"));
});

test("混合分词不会重复叠加同一词频", () => {
  const base = counts(bm25.tokenize("Redis Redis 用户用户"));
  const hybrid = counts(bm25.tokenizeHybrid("Redis Redis 用户用户"));
  for (const [token, frequency] of base) assert.equal(hybrid.get(token), frequency, token);
});

test("chunkText 对任意长句严格限长并保持准确 UTF-16 偏移", () => {
  const source = "😀A".repeat(80) + "\r\n\r\n第二句。   第三句。";
  const maxChars = 17;
  const chunks = bm25.chunkText(source, { maxChars });
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.text.length <= maxChars, JSON.stringify(chunk));
    assert.equal(source.slice(chunk.start, chunk.end), chunk.text);
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk.text), "chunk ended on an unpaired high surrogate");
    assert.ok(!/^[\uDC00-\uDFFF]/.test(chunk.text), "chunk started on an unpaired low surrogate");
  }
});

test("chunkText 支持 CRLF、多空白和首尾空白定位", () => {
  const source = "  第一段。\r\n\r\n第二段。   第三段。  ";
  const chunks = bm25.chunkText(source, { maxChars: 6 });
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) assert.equal(source.slice(chunk.start, chunk.end), chunk.text);
  assert.equal(chunks[0].start, 2);
  assert.ok(chunks.at(-1).end < source.length);
});

test("chunkText 空文本与 maxChars 参数边界", () => {
  assert.deepEqual(bm25.chunkText("  \r\n "), []);
  for (const maxChars of [0, 1, -2, Infinity, NaN]) {
    assert.throws(() => bm25.chunkText("text", { maxChars }), RangeError);
  }
});

test("倒排索引可 JSON 往返并与兼容 rankBm25 结果一致", () => {
  const docs = [
    { id: "a", text: "项目用 pnpm 管理依赖 Redis Redis" },
    { id: "b", text: "测试用 node --test 运行" },
    { id: "c", text: "缓存层用 Redis" },
  ];
  for (const query of ["依赖", "Redis", "ＲＥＤＩＳ", "项目 Redis"]) {
    const tokenizer = bm25.selectTokenizer(query);
    const prepared = JSON.parse(JSON.stringify(bm25.prepareBm25(docs, tokenizer)));
    const actual = bm25.rankPrepared(prepared, query, 10);
    const expected = bm25.rankBm25(docs, query, 10, tokenizer);
    assert.deepEqual(actual, expected, query);
    assert.ok(!Object.values(prepared).some((value) => value instanceof Map));
  }
});

test("BM25 稳定排序、单汉字噪声过滤及空数据", () => {
  const tied = [{ id: "first", text: "redis" }, { id: "second", text: "redis" }];
  assert.equal(bm25.rankBm25(tied, "redis", 2)[0].id, "first");
  assert.deepEqual(bm25.rankBm25([{ id: "only", text: "缓存" }], "缓", 5), []);
  assert.deepEqual(bm25.rankBm25([], "query", 5), []);
});
