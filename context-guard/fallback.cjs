"use strict";
const PLUGIN_ID = "local.context-guard";
const MAX_TITLE = 120;

// 交接文本只给定位与核验步骤，不复制对话正文，也不声称哪些工作已经完成。
function handoffText(sessionId, reason) {
  const intro = reason === "handoff"
    ? `上一个会话（${sessionId}）使用的模型提供方拒绝无工具请求，系统摘要压缩在该会话无法执行；插件已在达到交接阈值时提前建立了这个继续会话，因此这里是接着做的新会话。`
    : `上一个会话（${sessionId}）因${reason === "context" ? "上下文超出模型窗口" : "供应商会话轮次上限"}中断，系统压缩未能恢复它，因此这里是继续执行的新会话。`;
  const lines = [intro];
  if (reason === "handoff") lines.push("原会话仍保留，但请不要继续在原会话里发新任务：它的上下文没有压缩，继续堆积会再次触发压缩失败。");
  lines.push(
    "如果项目根目录已有 HANDOFF.md，先阅读它核对进度；不要为了凑齐它而编造未验证的事实。",
    "请按顺序自查，不要假设上一轮的结果：",
    "1. 读取当前工作区的状态与未提交改动（例如 git status、git diff）。",
    "2. 查看项目里的任务清单、待办与最近改动，确认哪些步骤已经完成、哪些还没做完。",
    "3. 只从真正未完成的步骤继续；已完成且验证过的部分不要重做。",
    "4. 如果无法确认进度，就先说明你的判断依据，再询问用户需要继续哪一部分。",
    "不要猜测未验证的测试结果，也不要编造已完成的工作。",
  );
  return lines.join("\n");
}

function validId(id) { return typeof id === "string" && id.length > 0 && id.length <= 512; }

function createHandoffRunner({ invoke, readTelemetry, readControl, writeControl, now = Date.now }) {
  const flights = new Map();

  async function summaryOf(sessionId) {
    const result = await invoke("session/list", []);
    const rows = Array.isArray(result?.sessions) ? result.sessions : null;
    if (!rows) throw Object.assign(new Error("无法读取会话摘要，未新建会话。"), { code: "SESSION_SUMMARY_UNAVAILABLE" });
    return rows.find(row => (row?.id || row?.sessionId) === sessionId) || null;
  }

  function titleOf(summary, sourceId) {
    const base = typeof summary?.title === "string" && summary.title.trim() ? summary.title.trim() : sourceId.slice(0, 8);
    const suffix = "（继续）";
    return `${base.slice(0, MAX_TITLE - suffix.length)}${suffix}`;
  }

  async function perform(sessionId, options = {}) {
    const telemetry = await readTelemetry(sessionId) || {};
    const control = { ...(await readControl(sessionId) || {}) };
    const limitAt = Number.isFinite(telemetry.limitAt) ? telemetry.limitAt : 0;
    // 同一个上限错误只交接一次；新出现的上限错误才允许再次兜底。
    if (options.force !== true && control.handoffLimitAt && limitAt && control.handoffLimitAt >= limitAt) {
      return { ok: false, code: "ALREADY_HANDED_OFF", message: "这次上限已经新建过继续会话，没有重复创建。" };
    }
    let summary;
    try { summary = await summaryOf(sessionId); }
    catch (error) { return { ok: false, code: error.code || "SESSION_SUMMARY_UNAVAILABLE", message: error.message }; }
    const input = { title: titleOf(summary, sessionId), mode: summary?.mode || "agent" };
    if (typeof summary?.projectPath === "string" && summary.projectPath.trim()) input.projectPath = summary.projectPath.trim();
    if (typeof summary?.providerId === "string" && summary.providerId.trim()) input.providerId = summary.providerId.trim();
    if (typeof summary?.modelId === "string" && summary.modelId.trim()) input.modelId = summary.modelId.trim();
    try {
      const created = await invoke("session/create", [input]);
      const target = created?.session?.id || created?.session?.sessionId;
      if (!validId(target)) return { ok: false, code: "SESSION_CREATE_UNCONFIRMED", message: "宿主没有确认新会话，未发送交接指令。" };
      // 切换是尽力而为；失败时用户仍能在侧栏找到新会话。
      let opened = false;
      try { await invoke("session/open", [target]); opened = true; } catch { /* 新会话已在列表中，可手动打开。 */ }
      const prompted = await invoke("agent/prompt", [{ sessionId: target, content: handoffText(sessionId, options.reason) }]);
      if (prompted?.accepted === false) {
        control.handoff = { sessionId: target, at: now(), opened, reason: options.reason || "limit", delivered: false };
        await writeControl(sessionId, control);
        return { ok: false, code: "HANDOFF_PROMPT_REFUSED", message: "新会话已建立，但宿主没有接受交接指令；请在新会话里手动发送继续。", sessionId: target };
      }
      control.handoff = { sessionId: target, at: now(), opened, reason: options.reason || "limit", delivered: true };
      control.handoffLimitAt = limitAt || now();
      await writeControl(sessionId, control);
      return { ok: true, code: "HANDOFF_STARTED", sessionId: target, opened,
        message: "已新建继续会话并发送交接指令；原会话保留，可随时查看。" };
    } catch (error) {
      const code = String(error?.code || error?.errorCode || "");
      return { ok: false, code: code || "HANDOFF_FAILED", message: "新建继续会话失败；原会话未改动，可稍后重试或手动新建会话。" };
    }
  }

  function run(sessionId, options = {}) {
    if (!validId(sessionId)) return Promise.resolve({ ok: false, code: "NO_SESSION", message: "没有可交接的会话。" });
    if (flights.has(sessionId)) return flights.get(sessionId);
    const flight = Promise.resolve().then(() => perform(sessionId, options)).finally(() => flights.delete(sessionId));
    flights.set(sessionId, flight);
    return flight;
  }

  return { run };
}

module.exports = { PLUGIN_ID, handoffText, createHandoffRunner };