# local.learn 修改总结

## 版本

- 插件 ID：`local.learn`
- 当前版本：`0.2.1`
- 发布包：[local.learn-0.2.1.piplug](E:/code/ai-platform-amd64/pi-plug/learn/dist/local.learn-0.2.1.piplug)
- 旧版包：[local.learn-0.2.0.piplug](E:/code/ai-platform-amd64/pi-plug/learn/dist/local.learn-0.2.0.piplug)

## 修改背景

`local.learn` 用于把会话中发现的、可长期复用的工程洞见写回就近的工程指令文件。宿主已经负责按路径加载嵌套的 `AGENTS.md`、`CLAUDE.md` 等指令文件，因此插件重点放在安全回写、内容校验和作用域控制。

本次修改针对之前分析出的四类问题：

1. 有效洞见可能被错误判定为重复。
2. 多个 sidecar 同时写入时可能互相覆盖。
3. 单文件 32 KiB 限制没有反映宿主整条指令链的剩余预算。
4. 学习条数统计可能把后续章节的列表项也算进去。

## 代码修改

### 1. 修正洞见去重

文件：[extension/core.mjs](E:/code/ai-platform-amd64/pi-plug/learn/extension/core.mjs:245)

- 去掉基于整份文件子串 `includes()` 的重复判断。
- 改为提取完整 Markdown 无序列表项后进行规范化比较。
- 比较时忽略列表前缀、首尾空白和连续空白差异。
- 支持插件写入的多行列表项及其缩进续行。
- 较长规则包含某个短语时，不会再把该短语误判为完整重复条目。
- 多行洞见重复写入时仍会被正确拦截。

### 2. 修正 Learned 条目统计

文件：[extension/core.mjs](E:/code/ai-platform-amd64/pi-plug/learn/extension/core.mjs:312)

`summarizeFile()` 现在只统计 `## Learned` 段内的一级列表项，遇到下一个二级标题就停止，不再把 `## Other` 等后续章节的列表项计入学习条数。

### 3. 改进 Windows 路径处理

文件：[extension/core.mjs](E:/code/ai-platform-amd64/pi-plug/learn/extension/core.mjs:99)

- Windows 盘符路径比较忽略大小写。
- 保留 POSIX 路径的大小写语义。
- 修正盘符根目录，例如 `C:\\a.ts` 的父目录会解析为 `C:/`。
- 相对作用域路径仍然以 workspace 根目录为基准。

### 4. 按宿主指令链计算预算

文件：[extension/index.mjs](E:/code/ai-platform-amd64/pi-plug/learn/extension/index.mjs:200)

新增 `instructionChainBudget()`，按宿主的加载顺序计算：

- 全局 `~/.pi/agent/AGENTS.md` 已占用的字节数。
- workspace 根目录到目标目录之间的祖先指令文件占用。
- 目标文件在当前指令链中可使用的空间。
- 目标文件当前已经占用的空间。
- 追加后剩余的空间及可能被宿主截断的字节数。

`learn_scope` 会返回这些预算信息。`learn_append` 在合并前使用目标路径实际剩余预算作为上限，超限时拒绝写入，不静默截断已有内容。

### 5. 增加并发写入保护

文件：[extension/index.mjs](E:/code/ai-platform-amd64/pi-plug/learn/extension/index.mjs:276)

- 按真实指令目录生成 SHA-256 锁文件路径。
- 使用排他创建方式获取目录级写入锁。
- 锁冲突时返回明确的可重试错误。
- 获得锁后重新读取目标文件、重新计算预算并重新合并，避免使用锁外的旧快照。
- 对超过 60 秒且持有进程已经退出的遗留锁进行清理。
- 锁文件存放在插件自己的数据目录，不写入项目。

### 6. 使用原子文件替换

文件：[extension/index.mjs](E:/code/ai-platform-amd64/pi-plug/learn/extension/index.mjs:323)

写入流程变为：

1. 在目标文件同目录创建唯一临时文件。
2. 将完整合并结果写入临时文件。
3. 通过 `rename` 原子替换目标文件。
4. 无论成功或失败都清理临时文件。

这样可以避免进程中断时把 `AGENTS.md` 留在半写入状态。

### 7. 加强符号链接和真实路径保护

文件：[extension/index.mjs](E:/code/ai-platform-amd64/pi-plug/learn/extension/index.mjs:133)

- 创建目标目录时逐层检查真实路径是否仍位于 workspace 内。
- 目标目录或已有指令文件通过符号链接指向 workspace 外时拒绝操作。
- 原子替换前再次校验真实目标路径。
- 只允许宿主认可的四种指令文件：
  - `AGENTS.override.md`
  - `AGENTS.md`
  - `CLAUDE.md`
  - `.claude/CLAUDE.md`

### 8. 同步文档和版本

已更新：

- [manifest.json](E:/code/ai-platform-amd64/pi-plug/learn/manifest.json:5)：版本从 `0.2.0` 升至 `0.2.1`。
- [README.md](E:/code/ai-platform-amd64/pi-plug/learn/README.md:3)：同步版本号、文件白名单、预算和并发写入说明。
- 本文档：记录本次修改和验证结果。

## 测试和验证

### 自动化测试

执行命令：

```powershell
node --test tests/core.test.mjs tests/extension.test.mjs
```

结果：

- 核心逻辑测试：35 项通过。
- Extension 接线测试：22 项通过。
- 合计：**57 项通过，0 失败，0 跳过**。

新增或强化的验证场景包括：

- Windows 路径大小写和盘符根目录。
- 长规则中的短语不被误判为重复。
- 多行洞见和跨空行续行的重复检测。
- `## Learned` 后续章节不被错误统计。
- 指令链预算耗尽时拒绝追加。
- 空的高优先级指令文件不遮挡宿主实际加载的非空文件。
- 外部符号链接的深层路径不会在 workspace 外创建目录。
- 写入锁冲突、释放和重试。
- Windows 展示路径规范化。

### 其他检查

- `node --check`：通过。
- `manifest.json` JSON 解析：通过。
- `git diff --check`：通过。
- `PluginCheck`：通过，共 8 个文件会被打包。
- `PluginPack`：通过。

`PluginCheck` 的唯一提示是 `agent.extension` 属于高风险权限，需要用户显式授权。这是插件既有权限模型的预期提示。

## 发布包验证

`local.learn-0.2.1.piplug` 已验证：

- 文件存在于 `learn/dist/`。
- 包内包含 9 个文件。
- 包内 `manifest.json` 的版本为 `0.2.1`。
- 包内插件 ID 为 `local.learn`。
- 所有 ZIP 条目的 compression method 都是 `0`，符合 PI-Desktop 安装器要求。
- 旧版 `local.learn-0.2.0.piplug` 仍然保留。


## 本次变更文件

- `learn/CHANGELOG.md`
- `learn/README.md`
- `learn/manifest.json`
- `learn/extension/core.mjs`
- `learn/extension/index.mjs`
- `learn/tests/core.test.mjs`
- `learn/tests/extension.test.mjs`
- `learn/dist/local.learn-0.2.1.piplug`
