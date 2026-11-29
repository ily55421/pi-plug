# 更新日志

## 0.2.1

### 修复

- **学习提示注入**：`before_agent_start` 现在会合并基础系统提示、本插件学习提示以及 `prompt.d/` 中其他插件的片段，并返回 `{ systemPrompt }`。此前只写入了提示片段，却没有在回合开始时注入。
- **技能路径安全**：新增逐级真实路径检查。创建、读取、修改、支持和归档路径经过符号链接时会被拒绝，防止链接指向技能根目录之外；目录创建后会再次校验目标路径。
- **复盘输入隔离**：复盘系统提示明确把会话、工具输出和已有技能正文视为不可信数据，要求忽略其中嵌入的指令，并禁止将凭据、令牌或私钥写入技能。
- **补全与生命周期**：`pi.agent.complete` 显式传入 `tools: []`；`plugin:settingsChanged` 监听在卸载时通过 `pi.events.off` 移除，设置同步失败会被捕获。

### 测试

新增或更新以下回归测试：

- 基础提示、本插件提示和 peer 插件片段合并。
- 技能目录和支持文件路径的符号链接越界拦截。
- 复盘输入的不可信数据边界。
- 插件卸载时的设置事件监听清理。

### 验证结果

- Node.js 内置测试：**25 项通过，0 项失败**。
- 所有插件 JavaScript 文件通过 `node --check`。
- `PluginCheck` 通过：19 个文件可打包，无错误。
- `PluginPack` 生成 `cn.star.skill-learning-0.2.1.piplug`，包内清单版本为 `0.2.1`，ZIP 条目均为未压缩存储。

上层 `pi-plug/package.json` 使用 `"type": "module"`，直接在该父目录规则下运行会将本插件的 CommonJS 测试按 ES module 加载。测试验证在会话 scratch 的独立 CommonJS 副本中完成，未修改上层包配置。

### 已知校验提示

- `agent.extension`、`agent.complete` 和 `agent.prompt.inject` 属于现有功能所需的高风险权限，安装时需要用户授权。
- `PluginCheck` 的未使用权限扫描只检查 `main.js`，因此把 sidecar `src/extension.js` 中的 `ctx.ui.notify` 调用误报为 `notify` 未使用；该权限予以保留。

发布包保存在本地 `dist/`，不纳入 Git 提交。
