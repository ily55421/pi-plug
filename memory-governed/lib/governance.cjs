"use strict";
const { normalize, fail } = require("./core.cjs");
function tombstoneFor(records, text, semanticKey, excludedId) {
  const normalizedText = normalize(text);
  const key = normalize(semanticKey);
  return records.find((r) => r.id !== excludedId && r.status === "revoked" &&
    (normalize(r.text) === normalizedText ||
      (r.revokeScope !== "record" && normalize(r.semanticKey) === key))) || null;
}
function checkIdentity(records, text, semanticKey, excludedId) {
  const normalizedText = normalize(text);
  const others = records.filter((r) => r.id !== excludedId);
  const tombstone = tombstoneFor(records, text, semanticKey, excludedId);
  // 旧墓碑没有 revokeScope，继续按主题保护，不能通过升级恢复已撤回内容。
  if (tombstone) return fail("MEMORY_REVOKED", `该内容已撤回（id=${tombstone.id}），墓碑阻止重新写入。`);
  const duplicate = others.find((r) => r.status !== "revoked" && normalize(r.text) === normalizedText);
  if (duplicate) return fail("MEMORY_DUPLICATE", `已有等价条目（id=${duplicate.id}），请读取并修订已有记录。`);
  return null;
}
function conflictFor(records, record) {
  if (record.status !== "candidate") return null;
  return records.find((r) => r.id !== record.id && r.status === "confirmed" && normalize(r.semanticKey) === normalize(record.semanticKey)) || null;
}
function confirmedFor(records, semanticKey, excludedId) {
  return records.find((r) => r.id !== excludedId && r.status === "confirmed" && normalize(r.semanticKey) === normalize(semanticKey)) || null;
}
function stripDerivedConflicts(records) {
  // conflictsWith 是派生元数据，不修改事实或 revision；旧缓存字段在成功写入时移除。
  for (const record of records) delete record.conflictsWith;
}
function snapshot(record) {
  const { id, createdAt, history, conflictsWith, ...value } = record;
  return { ...value };
}
module.exports = { checkIdentity, tombstoneFor, conflictFor, confirmedFor, stripDerivedConflicts, snapshot };
