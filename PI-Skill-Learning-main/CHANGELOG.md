# 更新日志

## 0.3.8

### 修复

- **读前写能拿到真实工具参数**：PI-Desktop 只把工具参数放在 `tool_call` 事件上，`tool_execution_end` 原样转发 pi-agent-core 事件、只带 `result`/`isError`（ADR 0279 §3）。`noteToolResult()` 之前只在结果事件里读 `event.input`/`args`，`Read`/`Skill` 永远登记不到本轮加载的 `SKILL.md`，`patch`/`write_file` 一直被 `code=READ_BEFORE_WRITE` 拒绝。现在 `noteTool()` 在 `tool_call` 阶段按 `toolCallId` 缓存参数（有界 120 条，`resetTurn()` 清空），结果事件缺参数时回退使用；事件自带参数时仍优先。

### 验证

- `node --test`（CommonJS 副本）：177 个测试全部通过（新增 3 个真实宿主事件形状用例：`tool_execution_end` 不带 input 时 Read / Skill 仍可登记并 patch，项目手写技能 `adopt: true` 一次完成接管与 patch；回退修复后这 3 个用例失败并复现 `READ_BEFORE_WRITE`）。
- `PluginCheck` 通过；`PluginPack` 生成 `cn.star.skill-learning-0.3.8.piplug`。

## 0.3.7

### 修复

- **作用域按技能实际位置解析**：新增 `src/scope-paths.js`（`findProjectRoot`、`resolveSkillRoot`、`protectedRoots`）。`skill_manage` 增加 `scope`（`auto`/`global`/`project`，默认 `auto`），解析顺序：本轮加载过的文件所在根 → 向上找 `.agents/skills` 或 `.git` 得到的项目根 → 配置 root → 全局 root；`currentRoot()`、`resolveSkillPath()` 与 `main.js` 的队列根改用项目根，子目录会话不再把 root 解析到 `<子目录>/.agents/skills`。
- **未托管可自愈**：`patch`/`write_file` 遇到未托管技能返回 `code=NOT_MANAGED`、目标路径、摘要与 `next.action=adopt`，并支持 `adopt: true` 一次调用完成接管与修改；读前写失败返回 `code=READ_BEFORE_WRITE`（带 `loadedPath`/`targetFile`/`next`），技能不存在返回 `code=SKILL_NOT_FOUND`。
- **写守卫按受保护 root 判定**：`findBlockedSkillsWrite()` 返回命中的 `{ tool, path, root }`，只在全局 root 与当前项目 `.agents/skills` 内阻断 Edit/Write/Bash，别的项目的 `.agents/skills` 与普通仓库文件不再被路径形状误伤；block 理由写出被拦路径、受保护 root 与应使用的 `skill_manage` 参数（含 `adopt: true`），并记入 `<root>/.skill-learning/enqueue.log`。
- **提示对齐实际 root**：新增 `buildNudge(root)`，`before_agent_start` 附上当前会话生效的技能根；tool description、`skills/skill-learning.md`、manifest safetyNotes 同步说明双作用域、`scope` 与 `adopt: true`。

### 验证

- `node --test`（CommonJS 副本）：174 个测试全部通过（新增 `src/scope-paths.test.js`、守卫作用域用例、`adopt: true` 与 `READ_BEFORE_WRITE` 用例）。
- `PluginCheck` 通过；`PluginPack` 生成 `cn.star.skill-learning-0.3.7.piplug`。
## 0.3.6

### 修复

- **创建回滚同步恢复 usage**：`createSkill()` 失锁后只有在正文成功回滚且 `usage` / 修复日志未被后继提交修改时，才恢复 `usage.json`，防止残留托管记录或覆盖后继提交。

### 验证

- `PluginCheck` 通过：24 个文件可打包；保留既有高风险权限与 `notify` 静态扫描提示。
- `PluginPack` 生成 `cn.star.skill-learning-0.3.6.piplug`。

## 0.3.5

### 修复（第五轮审查发现）

- **陈旧 claimed 回收消除判定后竞态**：`reclaimStaleClaims` 改为双读快照（mtime+大小）确认仍陈旧，再 rename 到隔离名后复核快照；心跳在判定后、rename 前落盘时快照已变化，立即用硬链接把隔离文件恢复回 claimed 路径并放弃回收，活跃 worker 不会继续处理一个已被搬走的文件、也不会被第二个 worker 重复认领。隔离名文件在放弃或原名已存在时一律清理，不留残留。
- **独立队列租约、per-job 终态协调与提交租约 fencing**：`claimJobFile` 创建不随任务移动的 `<id>.lease`（含 `owner token`），worker 心跳同步刷新 `.lease`；回收时以 `.reclaim-<tag>.guard` 保护正在进行的回收事务，防止并发 worker 误当孤儿清理；回收前校验终态结果文件（`.done`/`.err`/`.skip`），已有终态结果则仅清理冗余 `claimed` 与租约而不重入队；终态结果发布（`.done`/`.err`/`.skip`）与租约回收共用 per-job 协调锁 `job-<id>`，并在发布 `atomicWrite` 最终替换前通过 `coordFence` + `publishFence` 复核协调锁与租约仍有效，防止协调锁过期易主后旧持有者继续发布终态结果；`store.applyOps()` 与 `commitStaged()` 支持传入租约 `fence` 回调，在提交临界区持续校验租约有效；旧版 `*.claimed-*.done/err/skip.json` 迁移时先清理 `<id>.lease` 再改名，且扫描自动清理无活跃 claim 对应的过期 `.lease`。
- **通知失败隔离**：`processJob()` 单独捕获 `showToast()` 异常，且 `pollQueue()` 异常处理优先检查逻辑任务终态结果，避免通知失败为已完成任务生成矛盾的 `.err.json`。
- **Owner 目录 + 租约锁协议与防倒退事务回滚**：`skill-store.js` 写锁改为 `<key>.lock.d` 目录互斥门闩 + 绑定 `token` 哈希的 `owner-<hash>.json`，释放与陈旧锁回收只操作目标 `token` 文件，消除三进程交错误删新 owner 锁的竞态；将 `assertHeldLocksIntact()` 纳入各写操作自身事务尾部；失锁后的文件与目录回滚均先通过 `runWithSkillRollbackLock()` 验证仍持锁或成功夺回有效新锁，再在锁保护下原子比较-写回（拿不到新锁则跳过正文/目录回滚），彻底消除无锁“比较—写回”TOCTOU；`createSkill()` 失锁后仅当新建正文成功回滚删除（或未曾写入）时，才按 `writtenUsageSnap` 比较-恢复 `usage.json`，消除“正文已删却残留指向不存在技能的托管记录”及误删后继提交；`adoptSkill()` 失锁后同样按 `writtenUsageSnap` 比较-恢复 `usage.json`；`restoreSkill()` 与 `archiveSkill()` 失锁后即使重新取得技能锁，也通过 `snapshotSkillDir()`、`snapshotUsageEntry()` 与 `snapshotSkillRepairs()` 确认活动/归档目录、usage 与修复记录均未被后继提交修改后才允许搬回，检测到后继提交或目录未回滚时同步跳过 usage 回滚以保留活动目录与后继元数据；保留可恢复的 `usage` 与被截断淘汰 `repairs.json` 快照；`.release-*`/`.stale-*`/`.reclaim-*` 删除失败入账并在下次启动/扫描清理。
- **`.skill-learning` 元数据逐级防符号链接校验**：新增 `assertSafeMetaPath()`，在归档、恢复、历史备份与元数据原子写前逐级验证 `.skill-learning` 下不存在 symlink/junction 且真实路径未逃逸根目录。
- **批量修复日志整批一次原子写**：批量提交阶段三改为先统一登记全部 usage，再持 repairs-log 锁一次性读当前日志、内存追加本批次全部记录、按上限截断、一次原子替换写回。写失败时原日志文件原封不动（含本会被截断淘汰的最旧记录），不再逐条追加导致“正文已回滚但旧记录已被截掉丢失”。单条 `recordRepair` 路径不变。

### 验证

- Node.js 内置测试：**168 项通过，0 项失败**（0.3.4 的 146 项 + 新增 22 项）。
- 新增覆盖：回收判定后注入心跳与 `claimed` rename 后心跳刷新独立 `.lease`、租约撤销中止、`.reclaim-*` 清理失败恢复、终态结果写入后崩溃清理不重跑、并发清理受 guard 保护、通知失败不产生 `.err.json`、提交临界区租约 fencing、旧版 claimed 结果迁移清理 `.lease`（含结果已改名但 lease 未释放崩溃恢复）、已有文件写入后失租不倒退覆盖后继提交、失锁回滚比较-写回期间并发锁互斥与占锁跳过、`createSkill` 失锁回滚（无后继修改同步清理正文与 `usage`，有后继 `patch` 保留后继正文/`usage`/`repairs`）、`restoreSkill` 失锁且后继子进程成功 patch 后跳过目录/usage 回滚并完整保留后继提交、per-job 终态协调锁互斥与过期易主 fencing 拦截、跨进程三方锁交错、写入后锁丢失全量回滚、`.skill-learning` 外部 junction 拒绝、`.release-*`/`.stale-*` 清理失败恢复、以及 `repairs` 已有 200 条时批量失败完整恢复。
- 全部插件 JavaScript 文件与面板内联脚本通过 `node --check`。
- `PluginCheck` 通过：保留既有高风险权限提示与 `notify` 静态扫描误报。
- `PluginPack` 生成 `cn.star.skill-learning-0.3.5.piplug`。
- `git diff --check` 通过。
## 0.3.4

### 修复（第四轮审查发现）

- **锁丢失后中止写入**：新增 `assertHeldLocksIntact()`，在 `withLock` 进入/退出临界区、抢锁等待循环（触碰已持有锁之后）以及每个不可逆写入点（create/patch/write_file 写正文前、archive/restore 搬目录前、批量提交各阶段前）核对磁盘 token 与心跳状态；锁被回收易主时立即抛 `write lock lost` 中止，不再只置标志却没人读。
- **`atomicWrite` 改为真正的原子替换**：同目录唯一临时文件写完并 `fsync` 后直接 `rename` 覆盖目标，删除“先 unlink 再 rename、失败 copy 回退”路径；失败时原文件完好且清理临时文件。批量写盘改为先登记 `written` 再写，配合原子替换保证失败可回滚、原文件不丢。`usage.json`/`repairs.json`/队列 JSON 同享该保证，不再可能被读者读到半截。
- **队列认领租约心跳与逻辑命名**：`pollQueue` 认领后启动心跳定期刷新 claimed 文件 mtime，长模型调用不会被 `reclaimStaleClaims` 误判重复认领，崩溃搁置超 10 分钟才回收。结果文件用新增的 `logicalJobPath()`/`resultPathFor()` 统一生成 `<id>.done/.err/.skip.json` 逻辑名；`reclaimStaleClaims` 也能把旧 `.claimed-` 结果文件改回逻辑名（只改名不重跑），原名正则不再误伤。
- **批量回滚精确移除修复记录**：`recordRepair` 返回实际追加的记录对象，批量提交记录每条追加结果；回滚时按深相等逐条精确移除本批次记录（别的写者的记录保留），`repairs.json` 原本不存在时移除后连文件删除，不再留幽灵修复记录。
- **模型操作数服务端上限**：`normalizeReview` 按模式截断（repair 6、review 8）并返回 `droppedOps`，`constrainRepairOps`/`constrainReviewOps` 同样默认截断到 6/8，结果汇总里的 `droppedOps` 含截断计数。
- **`archiveSkill` 保存 usage 快照**：归档前保存 usage 条目，元数据失败时与 `restoreSkill` 一样搬回目录并恢复快照，不留“目录已恢复但 usage 标已归档”的错位。

### 验证

- Node.js 内置测试：**146 项通过，0 项失败**（0.3.3 的 135 项 + 新增 11 项）。
- 新增覆盖：atomicWrite rename 注入失败保原文件、锁易主后入口与等待中止、repairs 不存在时整批回滚无幽灵记录、archive 元数据失败恢复、pollQueue 端到端认领的 done/err 逻辑命名、claimed 心跳保活与停跳回收、logicalJobPath 还原、旧 claimed 结果文件改名、normalize/constrain 两层 ops 上限。
- 全部插件 JavaScript 文件与面板内联脚本通过 `node --check`。
- `PluginCheck` 通过：保留既有高风险权限提示与 `notify` 静态扫描误报。
- `PluginPack` 生成 `cn.star.skill-learning-0.3.4.piplug`。
## 0.3.3

### 修复（第三轮审查发现）

- **读前写绑定实际文件**：`skill_manage patch` 与 `write_file` 不再只看技能名，必须确认本轮加载/读取的路径就是当前作用域的 `SKILL.md`；全局与项目同名技能互不借用证据。后台修复目标缺 `root`/`path`/`digest` 时直接丢弃，加载路径为空同样不入修复队列。
- **队列摘要强制生效**：修复模式服务端始终用任务创建时的 `target.digest` 覆盖模型回传的 `expected_hash`，模型用当前文件摘要也绕不过入队基线；普通复盘任务新增同样的快照约束（`constrainReviewOps`），入队快照带完整摘要与支持文件清单，旧格式任务的无摘要 patch/write_file 直接丢弃。
- **已有支持文件禁止无摘要覆盖**：`write_file` 目标文件已存在却没有 `expected_hash` 时拒绝（批量路径同样），只有新建文件可省略；前台没带摘要时可用本轮 Read 登记的该文件摘要兜底，审计条目也带上支持文件摘要供取用。
- **队列任务钉死根目录与作用域**：入队 job 记录创建时的 `root`/`scope`，处理时与队列文件所在位置双重核对；旧任务按队列位置兜底。全局/项目中途切换不会把待处理任务搬到另一个作用域，矛盾任务标记过期跳过。项目模式仍扫描全局队列，但全局任务按全局根目录处理。
- **项目审计命令读对目录**：审计命令与技能列表改走生效根目录解析，项目作用域实际审计 `<workspace>/.agents/skills`，报告写入项目元目录，不再固定扫全局目录套项目规则。
- **陈旧锁回收不再误夺活锁**：抢锁要求连续两次观察到同一锁快照（token/mtime/大小不变）才回收，rename 后再次核对，不一致（心跳刚落盘）就用硬链接恢复活锁并放弃回收；心跳检测到易主会记录丢失状态。
- **备份与元数据失败不再留下半成品**：备份写失败直接抛错拒绝覆盖（fail closed）；`create`/`patch`/`write_file`/`archive`/`restore`/`adopt` 在元数据登记失败时回滚正文或目录搬运并恢复 usage 条目，返回结果与落盘状态一致。
- **批量提交跨技能整批原子**：暂存提交分三阶段（全量复核、统一备份写盘、统一登记元数据），任一技能失败整批回滚并恢复 usage 与修复记录快照，不再是每个技能独立提交。`create`/`delete` 是即时操作，不属于暂存批次（文档与代码注释已注明）。
- **队列原子认领**：worker 处理前先把 `<id>.json` rename 成 `.claimed-<pid>-<rand>.json`，只有一个认领者能成功；扫描与入队计数都排除已认领文件，避免重复模型调用与误删正在处理的文件。认领者崩溃搁置超过 10 分钟的 `.claimed-` 文件会在下次扫描时改回原名重新入队。
- **`restoreSkill` 校验归档来源**：`archive_path` 只作提示，必须位于归档目录内、真实路径在归档根下、是完整目录且名字匹配才被信任；被篡改指向目录外时忽略，回退归档目录扫描。

### 验证

- Node.js 内置测试：**135 项通过，0 项失败**（0.3.2 的 115 项 + 新增 20 项）。
- 新增覆盖：加载路径跨作用域拒绝、修复目标缺字段丢弃与摘要强制覆盖、普通复盘快照约束、已有支持文件无摘要拒绝与 Read 登记后写入、切换配置后旧任务不迁移、队列 claim 双认领、模型当前摘要绕过失败、项目审计命令真实目录、陈旧锁心跳竞态恢复、备份失败拒绝、元数据失败回滚正文与 usage、跨技能整批回滚、restore 篡改路径拒绝、审计支持文件摘要、入队 job 的 root/scope 与普通复盘提示摘要。
- 全部插件 JavaScript 文件与面板内联脚本通过 `node --check`。
- `PluginCheck` 通过：保留既有高风险权限提示与 `notify` 静态扫描误报。
- `PluginPack` 生成 `cn.star.skill-learning-0.3.3.piplug`。
## 0.3.2

### 修复（第二轮审查发现）

- **`adopt` 不再吞掉修复机会**：接管只登记归属，不再算进“本轮已改过”，因此 adopt 之后同轮出现过环境失效时，后台定向修复仍会入队；`write_file` 后清掉 `SKILL.md` 的旧摘要，避免下一轮沿用失效版本。
- **锁释放校验持有者**：锁文件带随机 token，释放时只删自己的锁；此前无条件 `unlink` 会在锁过期被接管后删掉新持有者的锁，让第三个写入者同时进入。陈旧锁改用 rename 原子回收，只有一回收者能成功。
- **锁带心跳**：持锁期间定期刷新 mtime，长操作不会因为“看起来没动”被判成崩溃残留。
- **归档、恢复、创建共用技能锁**：`archiveSkill` / `restoreSkill` / `createSkill` 与 `patch` / `write_file` 抢同一把锁，消除“归档后原地重建目录”导致一个技能变成归档版 + 新副本两个版本的分叉。
- **支持文件按快照判断存在性**：`listSupportFiles()` 返回文件摘要与扫描是否完整；快照里没有的路径按“新建”处理，落盘前若已被别人创建则报 `concurrent creation`；扫描不完整时该写入直接丢弃，不做不受保护的覆盖。
- **批量提交失败回滚**：落盘前复核每个文件的基准摘要；任一文件写入失败时，已写文件回到本批次基准版本，不再留下“改了一半”的技能。
- **审计按作用域判断**：修复任务、`skill_manage action=audit` 与审计命令都传入生效作用域，项目技能不再被误报 `machine-path-in-global`。

### 验证

- Node.js 内置测试：**115 项通过，0 项失败**（0.3.1 的 105 项 + 新增 10 项）。
- 新增覆盖：锁释放的持有者校验、超时不动他人锁与陈旧锁回收无残留、`archive`/`restore`/`create` 持锁、批量提交中途失败回滚、快照后新建的支持文件拒绝覆盖、快照不完整时丢弃未知路径写入、`adopt` 后仍入队修复、项目作用域审计不报全局专属问题。
- 全部插件 JavaScript 文件与面板内联脚本通过 `node --check`。
- `PluginCheck` 通过：24 个文件可打包（保留既有高风险权限提示与 `notify` 静态扫描误报）。
- `PluginPack` 生成 `cn.star.skill-learning-0.3.2.piplug`。

## 0.3.1

### 修复（代码审查发现）

- **读取 `SKILL.md` 不再抛错**：`tool_execution_end` 的 `Read`/`View` 分支引用了未声明的 `parts`，读取路径直接 `ReferenceError`，技能登记与后续 `patch` 一并失效。现在统一由 `skillNameFromPath()` 解析，并支持 `~` 展开成绝对路径。
- **修复目标绑定到真实文件**：修复目标记录 `root`、绝对路径与支持文件摘要；入队时只接受本轮真实加载的那个文件，落盘前 `constrainRepairOps()` 再核对根目录与路径。同名但位于另一个 scope 的技能不再借用这份证据。
- **一次修多处不再自相冲突**：同一技能的多条 `patch` 先在内存里依次应用，最后一次备份、一次写入；修复记录仍按条目保留。
- **`write_file` 用支持文件自己的摘要**：`expected_hash` 不再借用 `SKILL.md` 的摘要；带着摘要却指向不存在的文件按并发改动处理。返回与记录的摘要改为落盘内容的摘要（此前漏算补写的换行，下一次写入必然误判）。
- **只有真正改过才算修好**：`audit`、`adopt` 与失败的 `skill_manage` 不再被当成“本轮已处理”，不会阻止后台修复入队；审计与接管名称单独记入 `enqueue.log`。
- **跨进程写锁**：技能文件、`usage.json` 与 `repairs.json` 的读改写在 `.skill-learning/locks/` 的独占锁内完成，读取-校验-写入不再让出；崩溃残留的锁按时间戳回收。

### 验证

- Node.js 内置测试：**105 项通过，0 项失败**（0.3.0 的 92 项 + 新增 13 项）。
- 新增覆盖：读取 `SKILL.md` 后 `patch`、审计与失败写入之后的修复入队、同名跨 scope 目标隔离、批量 `patch` 一次提交、支持文件摘要往返、另一进程持锁与陈旧锁回收、真实双进程竞争下的并发拒绝、修复任务根目录漂移丢弃、`processJob` 多 `patch` 与支持文件更新。
- 全部插件 JavaScript 文件通过 `node --check`。
- `PluginCheck` 通过：24 个文件可打包（保留既有高风险权限提示与 `notify` 静态扫描误报）。
- `PluginPack` 生成 `cn.star.skill-learning-0.3.1.piplug`（24 个文件，未压缩存储）。

## 0.3.0

### 新增：旧技能修复

- **真实加载记录**：同时识别 `Skill` 加载与读取 `SKILL.md`，只在执行成功后登记实际文件路径、作用域与内容摘要；此前只有 `Read` 会登记，导致加载技能后 `patch` 被 read-before-write 拒绝。
- **执行结果证据**：备用调用记录现在保存工具的失败/成功结果，环境失效（`ENOENT`、找不到命令、路径迁移等）与用户纠正会触发按技能定向的修复任务，不受 `reviewAfterToolCalls` 长回合阈值限制；同一回合已修过的技能不再重复入队。
- **只读巡检**：新增 `skill_manage action=audit`，检查失效绝对路径、缺失的 `references/`/`scripts/` 文件、`frontmatter name` 与目录名不一致、描述未表达触发条件、重复触发描述、全局技能里的机器专属路径，以及缺少 `Verification` 的归档候选。路径缺失一律标记为候选，必须再验证。
- **显式接管**：新增 `skill_manage action=adopt`，把用户或其他来源的技能登记为可维护（记录基准摘要、来源与原因，不改正文）。未接管的技能仍然拒绝改写。
- **可回滚修复**：修复前备份到 `.skill-learning/history/<name>/`（每技能保留最近 20 份），`patch`/`write_file` 支持 `expected_hash` 版本校验，并把动作、原因、证据、改前改后摘要写入 `.skill-learning/repairs.json`（保留最近 200 条）。
- **修复模式**：后台任务区分 `review` 与 `repair`；修复模式使用专用系统提示，只接收被加载过的目标技能，服务端再过滤一次，只允许对这些技能执行 `patch`/`write_file`，并强制带上创建任务时记录的版本摘要。
- **面板与命令**：技能面板显示最近修复记录；新增「Skill Learning: Audit learned skills」命令，写出 `.skill-learning/last-audit.json` 并提示问题数量。

### 提示词

- 新增持久化写法约束：稳定步骤与环境状态分开，路径要“先定位再核对身份”，禁止堆积「旧路径/新路径」；触发描述必须写清何时使用、何时不用。
- 修复提示明确：失败尝试不构成修复，只有观察到的成功或用户确认才能替换步骤；证据不足时返回 `skip`。

### 验证

- Node.js 内置测试：**92 项通过，0 项失败**（原有 75 项 + 新增 17 项）。
- 新增覆盖：审计分类与只读性、版本冲突、备份与修复记录、显式接管、服务端目标约束、`Skill` 加载后的 `patch`、短回合纠错入队、已修复去重，以及后台 `processJob` 修复链路的成功、越界丢弃与并发保护。
- 全部插件 JavaScript 文件与面板内联脚本通过 `node --check`。
- `PluginCheck` 通过：24 个文件可打包；保留既有高风险权限提示与 `notify` 静态扫描误报（该权限由 sidecar `extension.js` 的 `ctx.ui.notify` 使用）。
- 测试在 PI scratch 的隔离 CommonJS 副本中运行，临时 home 全部限制在 scratch，未接触真实技能库，也未调用真实模型。

### 已知边界

- 旧技能修复依赖宿主真实的技能加载与结果事件；假宿主验证不等同于宿主集成，安装后仍需核对一次实际加载、刷新与写盘行为。
- 巡检的路径检查只覆盖反引号中可识别的绝对路径与支持文件引用，不解释任意脚本语言；缺失路径是候选线索，不能据此直接判定技能失效。
- 归档只做建议，不会自动执行；`delete` 仍为归档并可恢复。

## 0.2.2

### 修复

- **工具调用误拦截**：移除工具参数全文扫描。Bash/Shell 只分析命令字段，文件工具只检查目标路径与 Edit 重命名目标，正文提到技能路径不再被视为写入。
- **输出流与文件目标**：区分 `2>&1`、`*>&1` 等输出流合并和文件重定向；读取、执行技能脚本，以及把输出写到 scratch/Temp 等其他目录时放行。
- **真实写入保护**：检查常见内容写入、重定向、目录创建、复制、移动、删除和重命名操作，保留对技能目录的限制，并覆盖路径归一化、简单变量赋值和目录切换。
- **事件兼容**：支持工具事件的 `input`、`args` 和 `arguments` 字段，使用事件上下文中的工作目录解析相对路径。

### 验证

- 在实际注册的 `tool_call` 钩子上覆盖误拦截放行和真实写入阻断；完整 Node.js 测试 **75 项通过，0 项失败**。
- 11 个 JavaScript 文件通过 `node --check`。测试在 PI scratch 的隔离 CommonJS 副本中运行，临时文件也限制在 scratch。
- `PluginCheck` 通过，20 个文件可打包。现有高风险权限和 `notify` 静态扫描提示保留，含义见下方 0.2.1 记录。
- 此守卫为常见命令的静态检查，不解释任意脚本语言；文件系统链接越界检查仍由 `skill-store.js` 独立执行。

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
