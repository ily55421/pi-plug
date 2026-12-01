import historyIndex from "../history-index.cjs";

function sessionId(ctx) {
  try { return ctx?.sessionManager?.getSessionId?.() || null; } catch { return null; }
}
function scopeOf(ctx) {
  return typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd.trim() : "__global__";
}
function turnOf(event, ctx) {
  const id = event?.turnId || ctx?.turnId;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

export function createHistoryHooks({ readSettings, readArchive, writeArchive, now = Date.now } = {}) {
  let queue = Promise.resolve();
  function serialized(run) {
    const operation = queue.catch(() => {}).then(run);
    queue = operation.catch(() => {});
    return operation;
  }
  async function mutate(run) {
    return serialized(async () => {
      const archive = historyIndex.normalizeArchive(await readArchive());
      const result = await run(archive);
      await writeArchive(archive);
      return result;
    });
  }
  async function enabled(raw) {
    const settings = raw ?? await readSettings();
    return settings?.historyIndexEnabled === true;
  }
  const handlers = {
    async before_agent_start(event, ctx, settings) {
      if (!(await enabled(settings))) return undefined;
      const id = sessionId(ctx);
      const query = typeof event?.prompt === "string" ? event.prompt.trim() : "";
      if (!id || !query) return undefined;
      let recall = "";
      try {
        const archive = historyIndex.normalizeArchive(await serialized(() => readArchive()));
        const hits = historyIndex.searchArchive(archive, query, { scope: scopeOf(ctx), limit: 6 });
        recall = historyIndex.renderRecall(hits);
      } catch { /* 归档不可用时不阻止当前用户请求。 */ }
      try {
        await mutate(archive => historyIndex.addRecord(archive, {
          sessionId: id, scope: scopeOf(ctx), turnId: turnOf(event, ctx), role: "user", text: query,
          newTurn: true, at: now(), id: event?.messageId,
        }));
      } catch { /* 本地归档失败不影响对话。 */ }
      if (!recall) return undefined;
      const original = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
      return { systemPrompt: `${original}${original ? "\n\n" : ""}${recall}` };
    },
    async message_end(event, ctx, settings) {
      if (!(await enabled(settings))) return undefined;
      const id = sessionId(ctx);
      const message = event?.message;
      if (!id || !message || !["user", "assistant"].includes(message.role)) return undefined;
      try {
        await mutate(archive => historyIndex.addRecord(archive, {
          sessionId: id, scope: scopeOf(ctx), turnId: turnOf(event, ctx), role: message.role,
          message, newTurn: false, at: Number(message.timestamp) || now(), id: message.id,
        }));
      } catch { /* 不传播归档写入错误到宿主 Agent。 */ }
      return undefined;
    },
    async tool_result(event, ctx, settings) {
      if (!(await enabled(settings))) return undefined;
      const id = sessionId(ctx);
      if (!id || !event || typeof event !== "object") return undefined;
      const result = event.details ?? event.content ?? event.result;
      const text = `${typeof event.toolName === "string" ? event.toolName : "工具"}${event.isError ? "（失败）" : ""}\n${historyIndex.textFromMessage(result)}`;
      if (!text.trim()) return undefined;
      try {
        await mutate(archive => historyIndex.addRecord(archive, {
          sessionId: id, scope: scopeOf(ctx), turnId: turnOf(event, ctx), role: "tool", text,
          source: "tool_result", newTurn: false, at: now(), id: event.toolCallId,
        }));
      } catch { /* 工具结果照常返回。 */ }
      return undefined;
    },
    async session_compact(_event, ctx, settings) {
      if (!(await enabled(settings))) return undefined;
      const id = sessionId(ctx);
      if (!id) return undefined;
      try { await mutate(archive => historyIndex.addCheckpoint(archive, id, now())); }
      catch { /* 检查点记录失败不影响宿主压缩结果。 */ }
      return undefined;
    },
  };
  return handlers;
}
