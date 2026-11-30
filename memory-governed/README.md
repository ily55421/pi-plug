# 治理记忆（local.memory-governed）

证据绑定记忆库：**每条记忆都必须引用用户原话片段才能写入**，带候选/确认状态机、
revision 乐观锁与撤回墓碑。记忆按项目路径隔离，切换项目不会串读。

治理范式移植自 DSH-SEP。写入前先校验原话来源，再检查重复、冲突和撤回墓碑。

当前版本：**0.2.2**。安装包：`dist/local.memory-governed-0.2.2.piplug`。

## 0.2.2 更新摘要

- 修复并发保存丢记录、同 revision 的并发修订互相覆盖，以及并发写入突破容量的问题。
- 每次调用固定项目作用域，读取失败不再降级到 global 或空记忆；兼容旧根目录作用域键。
- 修复「不要记住……」无法用于撤回的问题，阻止裁剪证据、修订或迁移绕过保存意愿和墓碑检查。
- 查询命中优先，命中与冲突候选共同遵守 4500 字符预算；取消、卸载和重载阻止旧调用继续提交。
- 减少宿主读取：一次保存读取工作区由 3 次降到 1 次，读取设置由 2 次降到 1 次。
- 补齐插件局部 CommonJS 配置和回归测试，保持八个工具的运行期结构与 manifest 一致。

本地受控并发对照中，12 次保存从最终保留 1 条改善为完整保留 12 条。
完整测试通过 35 个测试单元，包含原有 55 项断言和新增 34 个回归用例。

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
| `memory_revise` | 改正一条记忆。需要当前 `expectedRevision`（乐观锁）与**新的**证据 |
| `memory_revoke` | 撤回一条记忆。记录保留为墓碑（`status: revoked`），同一内容不能被静默重新写入 |
| `memory_recall` | 按查询召回相关记忆（BM25，中英混排）。返回有界命中 + 未解决的冲突候选 |
| `memory_get` | 读一条记忆及其 revision 历史，用来拿 `expectedRevision` |
| `memory_export` | 分页列出（每页 20 条），用于人工复核与清理 |
| `memory_status` | 当前项目的记忆计数（按状态与类别分组） |
| `memory_scope` | `current` 查看作用域，`list` 查看各项目计数，`move` 显式迁移记忆 |

`memory_scope list` 只返回项目计数，不返回记忆正文。`move` 的目标必须来自 `list`，
可带 `expectedRevision` 防止过时迁移；迁移检查目标项目容量、重复、冲突与墓碑，
并递增 revision。已撤回墓碑不能迁出原项目。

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

通过后写入两个哈希：`evidenceHash`（片段）与 `sourceHash`（整条用户消息），
所以「当时依据的是哪句话」是可追溯的。

保存与修订还会检查引用所在的最新匹配用户消息，防止裁掉「不要记住」前缀后写入。
撤回允许引用「不要记住……」，仍校验原文来源和凭据黑名单。

---

## 状态机

| 情形 | 落库状态 |
|---|---|
| `assertion=explicit` 且无冲突 | `confirmed` |
| `assertion=inferred` | `candidate`（需要确认） |
| 与同 `semanticKey` 的 confirmed 条目冲突 | `candidate`（不自动覆盖，等人工裁决） |

`memory_recall` 会把**未解决的冲突候选**一并返回，而不是替你选一个。
同语义键存在另一条 `confirmed` 时，直接确认候选会返回 `MEMORY_CONFLICT`；
先用带新证据的修订把旧条目改为 `candidate`，再确认新条目。修订同样受重复和墓碑检查约束。

---

## 撤回是墓碑，不是删除

`memory_revoke` 把记录标成 `revoked` 并保留。之后用同样内容再 `memory_save` 会拿到
`MEMORY_REVOKED` —— 撤回这件事本身不会被静默撤销。这是刻意的：忘记是一等操作，
不该因为一次重述就失效。

墓碑也参与修订与迁移检查。当前没有恢复墓碑或物理删除的接口；撤回不会释放条数配额。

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
| `MAX_RECORDS` | 200 | 单项目记忆条数上限（`MEMORY_LIMIT`） |
| `MAX_HISTORY` | 100 | 单条记忆保留的 revision 历史条数 |
| `MAX_TEXT` | 2000 | 单条记忆正文长度上限 |
| `MAX_EVIDENCE` | 600 | 原文证据长度上限 |
| `MAX_RECALL` | 5 | 一次召回最多返回几条 |
| `RECALL_BUDGET` | 4500 | `JSON.stringify({ hits, pending })` 的总字符预算，包含结构开销 |

召回优先返回查询命中，剩余名额再补偏好与目标。`pendingOmitted` 报告受预算或
候选条数限制而未展示的冲突数，`budgetUsed` 给出实际使用量。

---

## 测试

```powershell
npm test
```

保留原有 55 项断言，并补充并发写入与 revision 竞争、异步切换项目、设置异常、
取消与卸载、撤回意愿、迁移守卫、召回预算、路径大小写、Unicode 指纹及工具清单一致性的回归用例。

测试完全离线：每个回归用例使用独立的虚拟宿主和内存设置，不读写真实记忆。

---

## 已知边界

- **`pi.session.getLlmContext()` 仅在工具执行期间可用**。在非工具上下文调用会得到
  `MEMORY_CONTEXT_UNAVAILABLE` —— 这是预期行为，不是 bug。
- 证据匹配是**逐字子串**，不做模糊匹配。用户说「用 pnpm」，你不能用「用 pnpm 管理」当证据。
- 旧版本已小写化的 POSIX 作用域不会自动改名，以免猜错目录归属；可用 `memory_scope list` 审查。
- 数据仍保存在插件设置中，受宿主设置容量限制；达到限制时返回存储错误，不自动丢弃历史或墓碑。
- 记忆不参与模型自动注入 —— 需要模型主动 `memory_recall`。刻意如此：自动注入等于
  每轮都要为「可能没用」的记忆付 token。

---

## 与相邻插件的关系

| 插件 | 分工 |
|---|---|
| `local.learn` | 写**就近一层的 AGENTS.md**（随代码走、进 Git、人可读改）；本插件管**可查询的结构化记忆**（需证据、需召回） |
| `local.mcode-skill-pack/project-init` | 初始化根级 AGENTS.md；本插件管运行期的记忆沉淀 |
| `local.doc-index` | 检索**项目文档**；本插件检索**用户偏好与约定** |
