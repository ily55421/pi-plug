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

module.exports = { handoffPath, verifyHandoffFile, preparationText, markerFor };
