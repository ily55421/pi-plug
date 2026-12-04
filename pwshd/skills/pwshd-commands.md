---
name: pwshd-commands
description: 短 PowerShell 查询和对象管道用 pwsh_run；普通读文件、搜内容、找文件优先用 Read、Grep、Glob。环境写入、长任务和精确退出码走 Bash；结果未知不自动重放。
---

# 常驻 PowerShell 工具

读已知文件、搜内容或找文件，直接用 `Read`、`Grep` 或 `Glob`，无需激活它们。已选定 `pwsh_run` 且当前不可调用时，才用 `ToolSearch("pwsh_run")` 按名激活；不要为读查预激活 shell，也不要首轮同时激活两个 shell。

- 适用：查询 PowerShell 版本、读取 `$env:`、使用 PowerShell 对象管道和运行短原生命令（如 `git`）。普通文件读查不以 `Get-Content`、`Test-Path` 等作为默认入口。单条传 `command`；默认使用工作区根，`cwd` 可相对该根解析，无可用工作区时请传绝对目录。
- 多条传 `commands`（最多 20 条），默认顺序执行，普通失败不短路。仅在互不依赖且没有共享副作用时设 `parallel: true`（最多 4 条并发）。结果始终按输入顺序返回；若必须等前一条成功，请分次调用。
- `timeoutMs` 限制单条执行时间（默认 60 秒），`batchTimeoutMs` 限制整批用时（默认 90 秒）。取消或到达总截止后不再提交新条目，未开始的条目会标为 `skipped`；已提交的条目仍可能产生副作用。
- 每次调用捕获的 stdout/stderr 合计最多 8 MiB，批内共用，不同批次之间不共享输出预算；查看 `outputTruncated`。普通失败按 `$?` 映射为 1，worker 超时收口为 124；显式 `exit N` 不透传精确的 N。

### 一次串行查询工作区状态

```json
{"commands":["git status --short","git diff --stat"],"batchTimeoutMs":10000}
```

### 独立且无共享副作用时并发

```json
{"commands":["$PSVersionTable.PSVersion.ToString()","git --version"],"parallel":true,"batchTimeoutMs":10000}
```

**按条检查 `status` 和 `fallback`**：`fallback: true` 只确认该条未启动，先看 `fallbackReason`；无效 `cwd` 先修正，宿主拒绝不能靠换通道绕过。取消或截止的 `skipped` 项不补跑；`unknown` 先核对副作用，不自动重跑。不要因一条失败重跑整批。

**这不是独立 PowerShell 进程**：Runspace 隔离普通变量和函数，不隔离 `$env:`、进程 cwd 等。环境写入、进程级目录修改、精确 `exit N` 和长构建／测试直接用 Bash；需要交互时用终端。
