---
name: fastsh-commands
description: 短 POSIX 命令、统计和简单管道用 fastsh_run；普通读文件、搜内容、找文件优先用 Read、Grep、Glob。多条短命令可串行批量；结果未知不自动重放。
---

# 短 POSIX 命令走 fastsh

读已知文件、搜内容或找文件，直接用 `Read`、`Grep` 或 `Glob`，无需激活它们。已选定 `fastsh_run` 且当前不可调用时，才用 `ToolSearch("fastsh_run")` 按名激活；不要为读查预激活 shell，也不要首轮同时激活两个 shell。

- 适合行数／字节数统计和简单的 POSIX 管道，使用正斜杠路径。`cat`、`grep`、`find` 等可用于确实需要执行的命令或管道，但不是普通读查的首选。内置命令只支持常用 POSIX 选项。
- 默认工作目录为工作区根；相对 `cwd` 基于工作区解析，找不到工作区时显式给绝对路径。不要让命令在插件进程目录盲跑。
- 短 PowerShell 查询用 `pwsh_run`；环境写入、长构建／测试或需要精确退出码的任务直接用宿主 Bash；需要交互时用终端。

## 顺序批量

```json
{"commands":["wc -l src/main.go","wc -c package.json"],"batchTimeoutMs":10000}
```

最多 20 条，共用 8 MiB UTF-8 输出预算；`stdoutTruncated`、`stderrTruncated` 表示相应输出已截断。`results[]` 保序，每条命令独立，不共享变量和 `cd`。普通失败不短路；后续命令依赖前项成功时分开调用，或在同一条 POSIX 命令用 `&&`。批量总时限默认 90 秒，过期后不提交后续命令。

## 回退

- 按条检查 `executionState` 和 `fallback`，不要因一条失败重跑整批。`fallback=true` 只确认该条未启动，先看 `fallbackReason`：无效 `cwd` 先修正；仅在确需且获准时选合适通道。取消或截止未提交的条目不补跑；宿主拒绝不能靠换通道绕过。
- `executionState=unknown`：请求可能已经生效，只是没有可靠响应，先核对副作用，不自动重放。
- `executionState=finished`：依据 `exitCode` 及输出判断结果；124 表示超时，不是可回退的启动失败。
