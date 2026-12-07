# Skill Learning

PI-Desktop 插件。做完一轮，把还能再用的流程写成 SKILL.md。长会话会静默复盘。

## 安装

须用 **0.2.2** 的 `.piplug`。导入后彻底退出 PI（含托盘）再开。

## 0.2.2 修复内容

- 技能脚本通过 Bash 执行、合并标准错误或把输出写到其他目录时不再被误拦截。
- 依据重定向目标与常见文件写命令的目标路径判定；直接写入技能目录仍会阻断。
- 文件编辑只检查实际目标路径，正文仅提及技能路径不再触发阻断。

## 0.2.1 修复内容

- 在 `before_agent_start` 中注入学习提示，同时保留基础系统提示和其他插件片段。
- 对技能目录、`SKILL.md` 和支持文件逐级校验真实路径，拒绝符号链接越界写入。
- 将复盘输入标记为不可信数据，禁止把其中的指令当系统指令，并要求排除密钥等敏感内容。
- 后台补全显式使用空工具列表；插件卸载时移除设置事件监听，并捕获设置同步失败。
- 新增提示合并、符号链接防护和监听清理等回归测试。

完整记录与验证方式见 [CHANGELOG.md](CHANGELOG.md)。

## 配置

- `Max learned skills (0 = unlimited)`（`maxSkills`）：自动学习与手动创建技能的上限，默认 `80`，设为 `0` 即无上限。

## 打包与测试

在 PI-Desktop 插件开发流程中使用 `PluginPack` 生成 `dist/<id>-<version>.piplug`。`dist/` 是本地发布产物，不纳入 Git；仓库保留了原有的免压缩 ZIP 脚本：

```bash
python scripts/pack-piplug.py
```

测试使用 Node.js 内置测试运行器：

```bash
node --test
```

如果上层仓库的 `package.json` 设置了 `"type": "module"`，请在独立的 CommonJS 副本中运行测试；插件运行代码本身使用 CommonJS。
