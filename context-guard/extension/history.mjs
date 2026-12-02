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

export function createHistoryHooks({ readSettings, readArchive, writeArchive, getStore, now = Date.now } = {}) {
  let queue = Promise.resolve();
  function serialized(run) {
    const operation = queue.catch(() => {}).then(run);
    queue = operation.catch(() => {});
    return operation;
  }
  async function mutate(storeAction, archiveAction) {
    return serialized(async () => {
      if (typeof getStore === "function") return storeAction(await getStore());
      const archive = historyIndex.normalizeArchive(await readArchive());
      const result = archiveAction(archive);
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
      const prompt = typeof event?.prompt === "string" ? event.prompt.trim() : "";
      if (!id || !prompt) return undefined;
      try {
        await mutate(store => store.addRecord({
          sessionId: id, scope: scopeOf(ctx), turnId: turnOf(event, ctx), role: "user", text: prompt,
          newTurn: true, at: now(), id: event?.messageId,
        }), archive => historyIndex.addRecord(archive, {
          sessionId: id, scope: scopeOf(ctx), turnId: turnOf(event, ctx), role: "user", text: prompt,
          newTurn: true, at: now(), id: event?.messageId,
        }));
      } catch { /* 本地归档不可用时不阻止当前用户请求。 */ }
      return undefined;
    },
    async message_end(event, ctx, settings) {
      if (!(await enabled(settings))) return undefined;
      const id = sessionId(ctx);
      const message = event?.message;
      if (!id || !message || !["user", "assistant"].includes(message.role)) return undefined;
      const payload = { sessionId: id, scope: scopeOf(ctx), turnId: turnOf(event, ctx), role: message.role,
        message, newTurn: false, at: Number(message.timestamp) || now(), id: message.id };
      try {
        await mutate(store => store.addRecord(payload), archive => historyIndex.addRecord(archive, payload));
      } catch { /* 不传播归档写入错误到宿主 Agent。 */ }
      return undefined;
    },
    async tool_result(event, ctx, settings) {
      if (!(await enabled(settings))) return undefined;
      const id = sessionId(ctx);
      if (!id || !event || typeof event !== "object") return undefined;
      const result = [event.details, event.content, event.result, event.output, event.stdout, event.stderr]
        .map(value => historyIndex.textFromMessage(value)).find(text => text && text !== "{}" && text !== "[]");
      if (!result) return undefined;
      const text = `${typeof event.toolName === "string" ? event.toolName : "工具"}${event.isError ? "（失败）" : ""}\n${result}`;
      const payload = { sessionId: id, scope: scopeOf(ctx), turnId: turnOf(event, ctx), role: "tool", text,
        source: "tool_result", newTurn: false, at: now(), id: event.toolCallId };
      try { await mutate(store => store.addRecord(payload), archive => historyIndex.addRecord(archive, payload)); }
      catch { /* 工具结果照常返回。 */ }
      return undefined;
    },
    async session_compact(_event, ctx, settings) {
      if (!(await enabled(settings))) return undefined;
      const id = sessionId(ctx);
      if (!id) return undefined;
      try {
        await mutate(store => store.addCheckpoint(id, now()), archive => historyIndex.addCheckpoint(archive, id, now()));
      } catch { /* 检查点记录失败不影响宿主压缩结果。 */ }
      return undefined;
    },
  };
  return handlers;
}
