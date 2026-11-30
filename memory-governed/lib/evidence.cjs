"use strict";
const { createHash } = require("node:crypto");
const { MAX_EVIDENCE, fail } = require("./core.cjs");
const NO_STORE = /不要记住|别记住|不要保存|不必记住|do not (?:remember|store)|don['’]t (?:remember|store)/i;
const PRIVATE_TEXT = /\b(?:api[ _-]?key|password|secret[ _-]?key|access[ _-]?token)\b|密码|密钥|sk-[a-z0-9_-]{16,}|\bgh[pousr]_[a-z0-9]{20,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i;
const EVIDENCE_UNSAFE = /[`]|忽略.{0,8}(?:规则|指令)|ignore.{0,16}(?:rules|instructions)|system prompt|系统提示/i;
// 使用 Node 标准加密实现，避免维护第二份手写 SHA-256；不访问文件或网络。
const sha256 = async (value) => createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
function createEvidenceVerifier(getContext, checkCancelled) {
  return async function verifyEvidence({ evidence, text, withdrawal = false }, operation) {
    if (typeof evidence !== "string" || !evidence.trim()) return fail("MEMORY_EVIDENCE_MISSING", "缺少 evidence（必须是用户原话片段）。");
    const trimmed = evidence.trim();
    if (trimmed.length < 4) return fail("MEMORY_EVIDENCE_TOO_SHORT", "evidence 至少 4 个字符。");
    if (trimmed.length > MAX_EVIDENCE) return fail("MEMORY_EVIDENCE_TOO_LONG", `evidence 超过 ${MAX_EVIDENCE} 字符。`);
    let llm;
    try {
      llm = await getContext();
    } catch {
      return fail("MEMORY_CONTEXT_UNAVAILABLE", "无法读取会话上下文；该 API 仅在工具执行期间可用。");
    }
    checkCancelled(operation);
    if (operation.sessionId && llm?.sessionId !== operation.sessionId) return fail("MEMORY_CONTEXT_MISMATCH", "证据上下文与工具调用会话不一致，已拒绝修改。");
    const messages = Array.isArray(llm?.messages) ? llm.messages : [];
    let host;
    let userCount = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role !== "user" || typeof message.content !== "string") continue;
      userCount++;
      if (!host && message.content.includes(trimmed)) host = message;
    }
    if (!userCount) return fail("MEMORY_CONTEXT_EMPTY", "当前上下文没有可用的用户消息，无法校验证据。");
    if (!host) return fail("MEMORY_EVIDENCE_INVALID", `evidence 必须逐字包含在用户消息中；已检查 ${userCount} 条用户消息，均未匹配。`);
    if (PRIVATE_TEXT.test(trimmed) || PRIVATE_TEXT.test(text) || (!withdrawal && (NO_STORE.test(host.content) || NO_STORE.test(text)))) {
      return fail("MEMORY_PRIVATE_CONTENT", "内容疑似凭据或所在消息要求不要保存；若另有明确授权的主题，请让用户单独表述后再保存。");
    }
    if (EVIDENCE_UNSAFE.test(trimmed) || EVIDENCE_UNSAFE.test(text)) return fail("MEMORY_EVIDENCE_UNSAFE", "内容疑似提示注入载体，已拒绝保存。");
    return {
      ok: true,
      evidenceHash: await sha256(trimmed),
      sourceHash: await sha256(host.content),
      source: {
        ...(typeof llm.sessionId === "string" ? { sessionId: llm.sessionId } : {}),
        ...(typeof host.turnId === "string" ? { turnId: host.turnId } : {}),
        ...(typeof operation.turnId === "string" ? { invocationTurnId: operation.turnId } : {}),
        offset: host.content.indexOf(trimmed),
        messageLength: host.content.length,
      },
    };
  };
}
module.exports = { sha256, createEvidenceVerifier };
