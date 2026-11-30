# 治理记忆（local.memory-governed）

证据绑定记忆库：**每条记忆都必须引用用户原话片段才能写入**，带候选/确认状态机、
revision 乐观锁与撤回墓碑。记忆按项目路径隔离，切换项目不会串读。

治理范式移植自 DSH-SEP。写入前先校验原话来源，再检查重复、冲突和撤回墓碑。

当前版本：**0.3.0**。安装包：`dist/local.memory-governed-0.3.0.piplug`。

## 0.3.0 更新摘要

- 区分记录级与主题级撤回；拒绝候选使用 `rejected`，不再因拒绝一个候选封锁整个主题。
- 相关推断与冲突候选都可召回；冲突在当前项目内动态计算，迁移后不输出悬空引用。
- 修复中文孤立单字误命中、词频丢失与全角查询问题；按项目缓存检索索引，最多保留 4 个项目。
- 增加输入长度、UTF-8 存储预算、容量预警与撤回预留；不自动裁剪历史或墓碑。
- 证据来源记录会话、消息偏移、消息长度及可用轮次；导出支持状态、类别和查询筛选。
- 核心拆分为 5 个模块，八个工具的 schema 与运行期描述统一取自 manifest。

完整离线测试通过 **82 个测试单元**，保留原有 55 项断言。合成虚拟宿主中，
200 条无历史记录的召回 P50 从 19.05ms 降至 1.54ms（无设置事件）或 0.96ms（有设置事件）。
这不是实际宿主耗时；完整方法、结果与兼容边界见下面两份文档。

文档：[完整更新记录](docs/CHANGELOG.md) · [安装与升级说明](docs/UPGRADE.md)。

在 PI-Desktop 的插件管理页导入上述 `.piplug`，升级后可用 `memory_scope current`
和 `memory_status` 核对当前项目。存储仍使用 version 2，权限声明保持原有三项。

---

## 为什么需要它

模型可能把推测写成记忆，下次会话又当成事实使用。本插件先校验引用来源：

```text
evidence 必须是当前会话中某条用户消息的**逐字包含**片段
```

匹配不上就拒绝写入，并在错误里说明检查了几条消息。校验能证明**引用存在**，
不能自动证明记忆摘要与原话语义一致；不确定的推断仍应标记 `assertion=inferred`。

---

## 八个工具

| 工具 | 作用 |
|---|---|
| `memory_save` | 存一条记忆。**必须**带 `evidence`（用户原话片段，4～600 字符）。`assertion=explicit` 表示用户直接说的；`inferred` 表示推断（保存为候选） |
| `memory_revise` | 修订或审核候选。需要当前 `expectedRevision` 和证据；仅候选可改为 `rejected` |
| `memory_revoke` | 撤回并保留墓碑。`revokeScope` 支持 `record` 与 `semanticKey`，默认按原状态决定 |
| `memory_recall` | 有界 BM25 混合检索，返回确认命中与相关推断/冲突候选；结果标明不可信数据 |
| `memory_get` | 读取完整正文、证据来源与 revision；历史每页 3 条 |
| `memory_export` | 每页 20 条，可选 `status`、`category`、`query` 筛选；不包含完整证据/历史备份 |
| `memory_status` | 当前项目计数、存储字节、容量预警和缓存指标 |
| `memory_scope` | `current` 查看作用域，`list` 查看各项目计数，`move` 显式迁移记忆 |

`memory_scope list` 只返回项目计数，不返回记忆正文。`move` 的目标必须来自 `list`，
可带 `expectedRevision` 防止过时迁移；迁移检查目标项目容量、重复、冲突与墓碑，
并递增 revision。墓碑及其保护的同主题存量内容不能迁出原项目。

---

## 证据校验

`verifyEvidence` 按顺序检查，任一不过就拒绝并给具体错误码：

| 检查 | 错误码 |
|---|---|
| evidence 缺失或空 | `MEMORY_EVIDENCE_MISSING` |
| evidence < 4 字符（无法定位来源） | `MEMORY_EVIDENCE_TOO_SHORT` |
| evidence > 600 字符 | `MEMORY_EVIDENCE_TOO_LONG` |
| 会话上下文不可用（仅工具执行期可读） | `MEMORY_CONTEXT_UNAVAILABLE` |
| 会话里没有用户消息 | `MEMORY_CONTEXT_EMPTY` |
| 逐字包含匹配失败 | `MEMORY_EVIDENCE_INVALID` |
| 工具调用会话与证据会话不一致 | `MEMORY_CONTEXT_MISMATCH` |
| 命中隐私黑名单（凭据 / 「不要记住」） | `MEMORY_PRIVATE_CONTENT` |
| 疑似提示注入载体（代码块、指令性措辞） | `MEMORY_EVIDENCE_UNSAFE` |

通过后保留 `evidenceHash`（片段）与 `sourceHash`（整条用户消息），以及 `source` 中的
`sessionId`、UTF-16 消息偏移 `offset`、`messageLength`。消息暴露 `turnId` 时才记录证据轮次；
工具调用轮次单独保存在 `invocationTurnId`，不把当前调用冒充旧证据的来源。

保存与修订还会检查引用所在的最新匹配用户消息，防止裁掉「不要记住」前缀后写入。
撤回允许引用「不要记住……」，仍校验原文来源和凭据黑名单。

---

## 状态机

| 情形 | 落库状态 |
|---|---|
| `assertion=explicit` 且无冲突 | `confirmed` |
| `assertion=inferred` | `candidate`（需要确认） |
| 与同 `semanticKey` 的 confirmed 条目冲突 | `candidate`（不自动覆盖，等人工裁决） |

`memory_recall.pending` 包含与查询相关的推断和冲突候选，不只限于存在冲突的候选。
用 `memory_export { status: "candidate" }` 审核，读取最新 revision 后可通过
`memory_revise { ..., status: "rejected" }` 拒绝；拒绝保留历史且不生成墓碑。
`confirmed` 不能直接改为 `rejected`。同主题冲突先凭新证据把旧确认条目修订为候选，再确认新条目；
仍有另一条 `confirmed` 时返回 `MEMORY_CONFLICT`。`conflictsWith` 在当前项目内动态推导。

长期主题建议显式提供稳定 `semanticKey`（最多 128 字符）。缺省键为
`category:sha256:<归一化正文哈希>`，返回 `semanticKeyGenerated: true`；自动键只识别相同归一化文本，
不能识别任意同义改写。旧记录的语义键不会自动重写。

---

## 撤回是墓碑，不是删除

`memory_revoke` 把记录标成 `revoked` 并保留。再次写入相同归一化正文返回 `MEMORY_REVOKED`。

- `revokeScope: "record"`：保护这条记录的正文，允许同主题的其他不同内容继续审核。
- `revokeScope: "semanticKey"`：同时保护整个主题，阻止同键不同表述的写入、修订、迁入和迁出，
  并从召回中隐藏同主题存量记录；`get` / `export` 仍可审计读取。
- 默认 `confirmed` 撤回整个主题，`candidate` / `rejected` 仅撤回记录。
- 旧墓碑缺少 `revokeScope` 时继续按主题保护，重复撤回不能缩小或改变墓碑范围。

拒绝候选用 `rejected`，用户要求忘记内容才使用撤回。当前没有恢复墓碑或物理删除接口；
撤回与拒绝均不释放条数配额。

---

## 项目隔离

作用域键来自 `pi.workspace.get()` 的工作区路径：反斜杠统一成 `/`、去尾斜杠。
Windows 路径小写化，POSIX 路径保留大小写；根目录保留有效的作用域键。
只有宿主明确返回无工作区时才使用 `__global__`；读取失败返回错误，避免误用全局记忆。

每次调用在开始时固定作用域，异步校验证据和提交期间切换项目不会改变此次操作的归属。
旧版根目录键（例如 `e:` 和空字符串）会兼容读取，并在下一次成功修改时合并到规范键；
旧、新桶的记录均保留，同 ID 内容冲突时停止操作并保留原数据。

存储仍是 `settings.memoryState.scopes[scopeKey].records`，没有变更数据版本。

所有记忆修改共用串行队列，revision 检查与读改写一起执行，避免并发写入互相覆盖。
每次修改只读取一次设置，提交时保留其它项目和设置键；该保证限于当前插件进程，
宿主没有提供跨进程设置比较交换接口。设置读取失败、数据损坏或写入失败会返回明确错误，
不会把异常当成空记忆覆盖。取消或卸载发生在提交前时，不再提交此次修改。

---

## 权限

只声明三项：

- `agent.tool.register` —— 注册上面那些工具
- `agent.prompt.inject` —— 注入 `memory-policy` 技能（告诉模型什么时候该存）
- `session.read` —— **仅**用于读当前会话的用户消息以校验证据

不读写项目文件、不联网、不调用模型。记忆只存在插件自己的设置里。

---

## 容量与预算

| 常量 | 值 | 含义 |
|---|---|---|
| `MAX_RECORDS` | 200 | 单项目条数，包含候选、拒绝记录与墓碑 |
| `MAX_HISTORY` | 100 | 单条历史上限，满额后拒绝普通修订；撤回仍保留全部旧历史 |
| `MAX_TEXT` / `MAX_EVIDENCE` | 2000 / 600 | 正文 / 原文证据字符上限 |
| `MAX_SEMANTIC_KEY` / `MAX_QUERY` | 128 / 512 | 显式主题键 / 查询字符上限 |
| `MAX_RECALL` / `RECALL_BUDGET` | 5 / 4500 | 确认命中上限 / `JSON.stringify({ hits, pending })` 总字符预算 |
| `MAX_STATE_BYTES` | 1 MiB | **完整插件设置 JSON** 的 UTF-8 字节预算，含其它设置键 |
| `MAX_SCOPE_BYTES` | 512 KiB | 单项目桶的 JSON 字节预算 |
| `MAX_RECORD_BYTES` | 64 KiB | 单条记录及全部历史的 JSON 字节预算 |
| `REVOCATION_RESERVE_BYTES` | 128 KiB | 撤回可使用的全部设置额外预算；项目额外 64 KiB，单条额外 8 KiB |

召回先为最多两个相关候选分配各至多 600 字符的正文预览，再返回查询命中并用偏好/目标补位。
`pendingOmitted` 报告未展示的相关候选数，`budgetUsed` 是实际 JSON 字符数；需要完整候选正文时用 `memory_get`。

预算是插件自身的保护措施，不代表宿主实际容量。达到预算的旧数据仍可读，进一步超限增长返回
`MEMORY_STORAGE_LIMIT`；不会自动删除记录、历史或墓碑。撤回预留也有上限，并非无限保证。
满 100 条历史时，撤回不裁掉最早历史，另记 `revokedFromStatus` / `revokedFromRevision`。

派生检索索引不包含历史。仅当宿主具备 `pi.events.on/off` 且成功订阅 `plugin:settingsChanged` 时，
启用只读设置快照；订阅失败或无事件能力时每次重读设置。修改操作始终重新读取，卸载对称清理订阅。
事件通知契约仍需在实际宿主核对；离线测试不能证明所有宿主版本都正确发出该事件。

---

## 测试

在插件目录运行：

```powershell
npm test
npm run benchmark
```

82 个离线测试单元覆盖原有 55 项断言，以及并发、作用域、证据、候选审阅、墓碑、容量、
检索排序、缓存失效、生命周期、合成设置落盘/重启和落盘后响应丢失等场景。
测试使用合成消息、独立虚拟宿主和独占临时设置文件，不读写真实记忆。

基准每组用独立 Node 进程，预热 2 次、GC 后采样 12 次；默认固定到 0.2.2 提交，
可用 `MEMORY_BENCHMARK_BASELINE` 指定其它 Git 基线。没有 Git 历史时只输出当前版本。
基准不含真实 IPC、磁盘或宿主容量限制，超预算大样本只验证旧数据兼容读取。

---

## 已知边界

- **`pi.session.getLlmContext()` 仅在工具执行期间可用**。在非工具上下文调用会得到
  `MEMORY_CONTEXT_UNAVAILABLE` —— 这是预期行为，不是 bug。
- 证据匹配是**逐字子串**，不做模糊匹配。用户说「用 pnpm」，你不能用「用 pnpm 管理」当证据。
- 旧版本已小写化的 POSIX 作用域不会自动改名，以免猜错目录归属；可用 `memory_scope list` 审查。
- 数据仍保存在插件设置中。宿主容量、实际设置事件通知、最低声明版本与真实加载尚未验证；
  插件预算、离线假宿主测试和安装包结构校验不能替代这些检查。未自动安装或替换本机插件。
- 记忆不参与模型自动注入 —— 需要模型主动 `memory_recall`。刻意如此：自动注入等于
  每轮都要为「可能没用」的记忆付 token。

---

## 与相邻插件的关系

| 插件 | 分工 |
|---|---|
| `local.learn` | 写**就近一层的 AGENTS.md**（随代码走、进 Git、人可读改）；本插件管**可查询的结构化记忆**（需证据、需召回） |
| `local.mcode-skill-pack/project-init` | 初始化根级 AGENTS.md；本插件管运行期的记忆沉淀 |
| `local.doc-index` | 检索**项目文档**；本插件检索**用户偏好与约定** |
