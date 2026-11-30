# 安装与升级说明

本说明适用于 **0.2.2 → 0.3.0**。历史变化见 [CHANGELOG.md](CHANGELOG.md)，工具用法见 [README](../README.md)。

## 安装包

- 插件 ID：`local.memory-governed`
- 新版本：`0.3.0`
- 安装包：`dist/local.memory-governed-0.3.0.piplug`
- 宿主声明：`PI-Desktop >= 0.15.0`；最低声明版本尚未单独实测。

在 PI-Desktop 插件管理页导入 `.piplug`，核对 ID 和版本后按宿主提示升级。本轮不会自动替换本机已安装的插件，也不读写真实记忆。旧安装包保留。静态校验和离线测试不等于真实宿主加载验证。

## 数据与权限兼容

`settings.memoryState.scopes[scopeKey].records` 和 `memoryState.version: 2` 保持不变。权限仍为 `agent.tool.register`、`agent.prompt.inject`、`session.read`，未增加文件、网络或模型调用权限。

升级加载不会主动清空、裁剪、恢复或删除记录、历史、墓碑。旧语义键保持原样；新记录缺省键由 `category:text` 改为 `category:sha256:<归一化正文哈希>`，仅保证相同归一化文本得到稳定键，不能识别任意同义改写。长期主题请显式提供稳定键，最长 128 字符。

旧根目录作用域继续兼容：

| 路径 | 旧键 | 规范键 |
|---|---|---|
| Windows 盘符根目录，例如 `E:\` | `e:` | `e:/` |
| POSIX 根目录 `/` | 空字符串 | `/` |

读取时只在快照中合并，下一次成功修改才写回。旧、新桶记录均保留，同 ID 内容冲突返回 `MEMORY_STATE_INVALID`。旧版已小写化的非根目录 POSIX 桶不自动改名，可通过 `memory_scope list` 审查。

`rejected`、`revokeScope` 和来源元数据是本版新增字段。存储版本仍为 2 不代表旧代码理解新行为；一旦使用这些字段，降级前应备份完整插件设置，不能依赖旧版继续执行相同治理规则。`memory_export` 仅供审阅，不含完整证据与历史，不能充当完整备份。

## 撤回与候选审核变化

- `memory_revoke.revokeScope` 可选 `record` 或 `semanticKey`。`confirmed` 默认撤回整个主题，`candidate` / `rejected` 默认仅撤回记录。
- 记录级墓碑阻止相同归一化正文重新写入，不封锁同主题的不同内容。主题级墓碑也阻止同键不同表述，并从召回中隐藏受保护的同主题存量记录；审计 `get` / `export` 仍可读取。
- 旧墓碑缺少 `revokeScope` 时继续按主题保护，重复撤回不能改变范围。墓碑及其保护的内容不能迁出原项目，目标墓碑也阻止迁入。
- 仅拒绝一个候选时，读取最新 revision，使用 `memory_revise { id, expectedRevision, text, evidence, status: "rejected" }`。拒绝保留审计历史且不生成墓碑；`confirmed` 不能直接改为 `rejected`。
- 同主题确认冲突仍须依据用户原话处理：先把旧确认记录修订为 `candidate`，再确认新记录，不用主题撤回来替代冲突裁决。
- 新版不会再裁掉满 100 条的最早历史来完成撤回；全部旧历史保留，另记 `revokedFromStatus` / `revokedFromRevision`。
- 单项目 200 条配额仍包含候选、拒绝记录与墓碑，撤回或拒绝都不释放配额。

## 查询、来源与缓存

`memory_recall` 返回确认命中与相关推断/冲突候选。最多两个候选预览先分配预算，每个预览至多 600 字符；`hits` 与 `pending` 的 JSON 合计不超过 4500 字符。`pendingOmitted` 是未展示的相关候选数，命中带 `hasConflict` / `conflictCount`。使用 `memory_get` 读取完整候选，使用 `memory_export { status: "candidate" }` 分页审阅。

`memory_export` 新增可选 `status`、`category`、`query`，组合筛选后再按每页 20 条分页；`total` 是全部记录数，`filteredTotal` 是筛选数。query 采用 NFKC 归一化子串筛选，非 BM25 排名；召回与导出查询最多 512 字符。

来源信息包括会话、UTF-16 消息偏移及消息长度。只有匹配消息提供 `turnId` 时才记录来源轮次，工具调用轮次单独记为 `invocationTurnId`；保留证据和整条来源消息的 SHA-256。仍不保存完整对话，也不能用引用存在来代替摘要语义判断。

检索改为保留词频的混合分词与 BM25，修复全角查询和多字中文查询仅因孤立单字误命中。派生索引最多缓存 4 个作用域，不包含历史，签名变化后重建。

只有宿主提供 `pi.events.on/off` 且成功订阅 `plugin:settingsChanged` 时才缓存只读设置；订阅失败或没有事件能力时每次重读。修改始终重新读取设置，写入前后失效快照，卸载对称退订。真实宿主是否正确发出该事件仍需实测，不可用虚拟事件测试替代。

## 容量保护

字节按 UTF-8 编码后的 JSON 计量，属于插件预算，并非宿主实际容量承诺。

| 维度 | 普通预算 | 撤回时额外预算 |
|---|---:|---:|
| 完整插件设置，含其它设置键 | 1 MiB | 128 KiB |
| 单项目桶 | 512 KiB | 64 KiB |
| 单条记录及全部历史 | 64 KiB | 8 KiB |

`memory_status` 增加 `storage`、`capacity` 和 `cache`。全部设置或当前项目达到 80% 时给出容量预警。已有超限数据仍可读，但继续增加超限维度返回 `MEMORY_STORAGE_LIMIT`，不自动清理历史或墓碑。撤回预留也可能用尽。

`MEMORY_STORAGE_UNAVAILABLE` 可能表示宿主已保存但响应丢失。先用 `memory_export` / `memory_get` 重新读取，确认是否落库后再决定重试，不能假设回滚。格式错误则保留原设置排查，不能重新初始化成空库。

## 升级后核对

1. 调用 `memory_scope { action: "current" }`，确认目标项目路径。
2. 调用 `memory_status`，核对条数、状态分组、容量预警及 `cache.snapshotEnabled`。
3. 分页调用 `memory_export`，必要时筛选 `candidate` / `rejected` / `revoked` 审阅，勿因计数含墓碑误判配额。
4. 用已知关键词召回，检查确认命中、相关候选和冲突提示；切换项目检查隔离。
5. 如启用快照缓存，在受控环境检查实际设置变更通知能使结果刷新。以上步骤尚未在真实宿主执行。

## 开发验证与重新打包

在插件目录运行：

```powershell
npm test
npm run benchmark
node --check main.js
Get-ChildItem lib,tests -Filter *.cjs -Recurse | ForEach-Object { node --check $_.FullName }
```

本轮在 Node `v24.22.1` 下通过 82 个测试单元，保留原有 55 项断言；11 个 JS/CJS 文件通过语法检查。测试只使用合成消息、虚拟宿主和独占临时设置文件，覆盖实际文件落盘、重启恢复及保存确认丢失，不接触真实记忆。

基准每组独立 Node 进程，预热 2 次、GC 后采样 12 次。默认 Git 基线固定为 `0d98e91cc63b66b3db553cef0870b1dcab67c972`（0.2.2），可通过 `MEMORY_BENCHMARK_BASELINE` 指定其它提交；无对应 Git 历史时只测当前版。结果见 CHANGELOG，不含真实 IPC、磁盘或宿主容量限制；大样本仅验证超预算旧数据的兼容读取。

随后运行 `PluginCheck` 和 `PluginPack`。`.piplug` 必须由 `PluginPack` 生成，不能手工压缩；应核对包内版本、5 个核心模块、文档及 SHA-256，并验证包内入口在隔离宿主可加载。`dist/` 已被插件级 `.gitignore` 排除，新产物不加入源码提交。

## 尚未验证的实际宿主边界

- 实际加载、权限授权和设置变更事件通知契约，以及最低声明宿主版本的兼容性。
- 宿主真实 IPC、磁盘持久化容量及耗时；离线文件测试不等于宿主存储端到端测试。
- 串行队列只保护本插件进程，宿主未提供跨进程设置比较交换接口；已交给宿主的写请求没有撤销接口。

本轮不安装、不覆盖已安装插件。上述实际宿主验证应在独立测试设置中完成，避免拿真实记忆做破坏性测试。
