"use strict";

const core = require("./core.cjs");
const { createStore } = require("./store.cjs");
const { createPicker, PREFIX: PICKER_PREFIX } = require("./picker.cjs");
const PREFIX = "taskCenter.workflow.";
// 宿主按 manifest 声明的原始 id 调用 onComposerTransform。
const TRANSFORMS = Object.freeze({
  workflowAnalyze: { type: "preset", id: "analyze" },
  workflowImplement: { type: "preset", id: "implement" },
  workflowFix: { type: "preset", id: "fix" },
  workflowReview: { type: "preset", id: "review" },
  workflowSnippet: { type: "snippet" },
  workflowClear: { type: "clear" },
  workflowClearSnippets: { type: "clearSnippets" },
});
function createController({ dataPath, ui, chooseSnippet, pickerTimeoutMs }) {
  const store = createStore(dataPath);
  const picker = createPicker({ ui, timeoutMs: pickerTimeoutMs });
  function snapshot(config) {
    return { ok: true, ...config, presets: core.PRESETS.map(({ id, title, description }) => ({ id, title, description, preview: core.presetBody(id) })), common: core.COMMON, limits: core.LIMITS };
  }
  async function invoke(channel, payload) {
    if (typeof channel === "string" && channel.startsWith(PICKER_PREFIX)) return picker.invoke(channel, payload);
    if (channel === PREFIX + "read") {
      if (payload !== undefined && (!core.record(payload) || Object.keys(payload).length)) core.fail("WORKFLOW_INVALID_ARGUMENT", "读取工作流配置不接受其他参数。");
      return snapshot(await store.read());
    }
    if (channel === PREFIX + "save") return snapshot(await store.save(payload));
    core.fail("UNKNOWN_CHANNEL", "不支持的工作流接口。");
  }
  async function onComposerTransform(request) {
    if (!core.record(request) || typeof request.id !== "string" || typeof request.text !== "string" || request.text.length > core.LIMITS.draft) core.fail("WORKFLOW_INVALID_ARGUMENT", "草稿转换参数无效。");
    const { id, text } = request;
    const action = Object.hasOwn(TRANSFORMS, id) ? TRANSFORMS[id] : null;
    if (!action) core.fail("WORKFLOW_INVALID_ACTION", "不支持的草稿转换入口。");
    // 清除不读取配置：配置损坏或功能关闭时仍可移除已插入的插件文本。
    if (action.type === "clear" || action.type === "clearSnippets") return core.transform(text, action);
    const config = await store.read();
    if (!config.enabled) core.fail("WORKFLOW_DISABLED", "工作流功能已关闭，可在工作流视图启用；已有插件文本仍可清除。");
    if (action.type === "preset") return core.transform(text, action);
    if (!config.snippets.length) core.fail("WORKFLOW_NO_SNIPPETS", "没有可插入的快捷消息，请先在工作流视图新增并保存。");
    // 先校验草稿，避免用户选完才发现无法插入。
    core.validateDraft(text);
    const selected = chooseSnippet ? await chooseSnippet(ui(), config.snippets) : await picker.pick(config.snippets);
    if (selected === null || selected === undefined) return text;
    const latest = await store.read();
    if (latest.revision !== config.revision) core.fail("WORKFLOW_REVISION_CONFLICT", "选择期间配置已更新，草稿未修改；请重新选择快捷消息。");
    const snippet = config.snippets.find((item) => item.id === selected);
    if (!snippet) core.fail("WORKFLOW_INVALID_SNIPPET", "未找到选择的快捷消息，草稿未修改。");
    return core.transform(text, { type: "snippet", snippet });
  }
  async function settled() {
    picker.dispose();
    await store.settled();
  }
  return { invoke, onComposerTransform, settled, dispose: picker.dispose };
}
module.exports = { createController, TRANSFORMS };
