"use strict";
const { constants } = require("node:fs");
const { lstat, open, realpath } = require("node:fs/promises");
const { isAbsolute, join } = require("node:path");

const FILE = "HANDOFF.md";
const MAX_BYTES = 24 * 1024;
const SECTIONS = ["任务目标与验收口径", "已完成改动", "已验证状态", "下一步立刻执行", "关键约束与已排雷事项"];
const markerFor = token => `<!-- context-guard:${token} -->`;

async function handoffPath(projectPath) {
  if (typeof projectPath !== "string" || !isAbsolute(projectPath)) throw new Error("无法确认原会话的项目根目录。");
  const root = await realpath(projectPath);
  if (!(await lstat(root)).isDirectory()) throw new Error("原会话的项目根目录不是目录。");
  const file = join(root, FILE);
  // 不要求文件已存在，但拒绝符号链接、目录及多重硬链接，避免交接写到别处。
  const info = await lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("交接路径不是可用的普通文件。");
  return file;
}

async function verifyHandoffFile(projectPath, expectedPath, token) {
  const file = await handoffPath(projectPath);
  if (file !== expectedPath) return false;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const info = await handle.stat();
    const entry = await lstat(file);
    if (!entry.isFile() || entry.dev !== info.dev || entry.ino !== info.ino || entry.nlink !== 1) return false;
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > MAX_BYTES) return false;
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) return false;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead)).replace(/\r\n/g, "\n");
    if (text.split("\n", 1)[0] !== markerFor(token)) return false;
    const matches = [...text.matchAll(/^##[ \t]+(\d+)\.[ \t]+(.+?)\s*$/gm)];
    return matches.length === SECTIONS.length && matches.every((match, index) => {
      const body = text.slice(match.index + match[0].length, matches[index + 1]?.index ?? text.length).trim();
      return match[1] === String(index + 1) && match[2] === SECTIONS[index] && /[\p{L}\p{N}]/u.test(body);
    });
  } finally { await handle.close(); }
}

function preparationText(token) {
  return [
    "这是续航插件在原会话发起的交接准备回合。不要继续开发、不要压缩、不要新建会话。",
    "请依据本会话已有的用户要求、实际改动、工具和测试结果，使用写文件工具在当前项目根目录创建或更新 HANDOFF.md。不要只在聊天中输出交接内容。",
    "使用 UTF-8，文件控制在 24 KiB 以内。第一行必须原样写入下面的标记，然后写标题和下列五个二级标题（标题原样保留，每节用本任务的具体事实填充）：",
    markerFor(token), "# 任务交接单",
    ...SECTIONS.map((heading, index) => `## ${index + 1}. ${heading}`),
    "下一步写清尚未完成的动作、涉及文件及验收方法；如果确实已全部完成，明确写“无待续任务”及依据。未验证的结果标为未验证，不得猜测。",
    "不要写入密钥、令牌、密码、隐私或大段原始日志。写完用读取工具复核文件，简短报告结果并结束本回合。插件核验通过后会自动开启续接会话。",
  ].join("\n");
}

// 降级交接文件：仅在原会话已无法再调用模型（例如提供方每会话 100 次 API 调用上限已耗尽）时，
// 由插件按同一标记/章节格式写入“自查指引”，让续接会话仍能通过“先落盘再续接”的校验并自行核对项目状态。
async function writeDegradedHandoff(projectPath, { token, sessionId, title, providerId, modelId }) {
  if (typeof token !== "string" || !token) throw new Error("缺少交接标记。");
  const file = await handoffPath(projectPath);
  const who = [providerId, modelId].filter(value => typeof value === "string" && value.trim()).join(" / ");
  const heading = typeof title === "string" && title.trim() ? `${sessionId}（${title.trim()}）` : sessionId;
  const lines = [
    markerFor(token),
    "# 任务交接单（插件降级自查版）",
    "",
    "## 1. 任务目标与验收口径",
    `- 原会话：${heading}${who ? `；模型：${who}` : ""}`,
    "- 原会话已达到提供方“会话 API 调用次数上限”，无法再调用模型；插件无法读取对话正文，本文件由插件按固定格式写入，不是原模型生成的进度总结。请在新会话中先向用户确认当前任务目标与验收口径，并核对项目内既有任务清单与文档。",
    "",
    "## 2. 已完成改动",
    "- 未核实：请以项目根目录的 git 状态与差异（例如 git status、git diff）以及任务清单为准，逐项确认哪些改动已经完成。插件不读取会话正文，不在此列出未经核实的文件。",
    "",
    "## 3. 已验证状态",
    "- 未验证：不要假设任何测试或构建已通过；请按项目要求重新核验，并记录真实结果。",
    "",
    "## 4. 下一步立刻执行",
    "1. 读取本文件并核对项目现状（git 状态、任务清单、最近改动）。",
    "2. 向用户确认要继续的具体目标与验收标准。",
    "3. 只从确认过的未完成事项继续；已完成且验证过的部分不要重做。",
    "",
    "## 5. 关键约束与已排雷事项",
    "- 不要在原会话继续发送任务：它的提供方会话调用额度已耗尽，继续只会再次报错。",
    "- 本文件是降级自查指引，不含未经核实的完成结论；不要把它当作已交接完成的证明。",
    "",
  ];
  const text = lines.join("\n");
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new Error("降级交接文件超过大小上限。");
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0), 0o644);
  try { await handle.writeFile(text, "utf8"); } finally { await handle.close(); }
  return file;
}

module.exports = { handoffPath, verifyHandoffFile, preparationText, markerFor, writeDegradedHandoff };
