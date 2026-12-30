# Loop Brake —— 重复工具调用闸

> `local.loop-brake` v0.3.2 · 只申请一项权限：`agent.extension`

模型陷入死循环时，常见表现不是「想不明白」，而是**用完全相同的参数反复调用同一个工具**，每次都拿到同样的结果，然后继续重试。提示词里的纪律挡不住它，因为它发生在工具层。

这个插件在 agent 循环里装了道闸：同一工具以同一组入参**且同一结果**连续重复达到阈值时，先提醒再阻断；结果变化按轮询处理。

它对应 opencode 的 `doom_loop` 权限键，并多做了两件事：

1. **连续语义**——中间夹一次别的调用就清零，所以「分页读取」「读文件→搜索→再读」这类合法重复不会被误杀。
2. **先警告后阻断**——第一次撞线只提醒不拦，给模型一次自我纠正的机会。

---

## 为什么它只申请 `agent.extension`

`agent.extension` 是 PI-Desktop 里最强、风险也最高的扩展点：代码跑在 agent sidecar 内，具备 agent 自身的能力。只要这一项，就已经能改系统提示、替换工具结果、带原因阻断工具调用、在会话 cwd 执行命令。

本插件不申请 `fs.*`、`net.*`、`clipboard.*` 或 `process` 权限。它只读取插件数据目录中的 `settings.json`，并在内存缓存最多 100ms；不读取工作区文件、不写文件、不联网、不起子进程、不调用模型。

> ⚠️ 安装时会要求你**显式授予** `agent.extension`（`PluginCheck` 会给出 `permission.high-risk` 提示，这是预期行为）。
> ⚠️ 按 PI-Desktop 规范，持有 `agent.extension` 的插件在 v1.1 **不能上架市场**，只能从本地导入或作为开发插件加载（`16-trusted-extensions.md:51-53`）。

---

## 行为

| 连续相同调用 | warn 模式（默认） | block 模式 |
|---|---|---|
| 第 1 次 | 放行 | 放行 |
| 第 2 次 | 放行 | 放行 |
| 第 3 次 | 放行 + 记一次警告 | **阻断** |
| 第 4 次及以后 | **阻断** | **阻断** |

默认阈值 3（对齐 opencode）。阻断时返回宿主认识的 `{ block: true, reason }`，`reason` 是给模型看的，措辞刻意给出下一步动作：

> `Blocked: 3 identical back-to-back calls to Read with arguments {file_path="/a"}. The loop-brake extension stopped this call because an identical one already ran 3 times. Do not retry the same arguments. Either change the arguments, use a different strategy, or tell the user what is blocking you.`

警告走 `context` 事件注入一条 `system` 消息（`tool_call` 的返回值只认 `block/reason`，没有「放行 + 提示」这一档）。这条消息**只在有警告待发时**才注入，且每次警告只注入一次。

### 什么算「同一组入参」

指纹 = 工具名 + 归一化后的入参：

- 对象键**排序**后参与计算（`{a,b}` 与 `{b,a}` 是同一身份）
- 数组**保持顺序**（顺序是语义的一部分）
- 数字 `1` 与 `1.0` 等同
- 在预算内，完整字符串、对象键和数组元素参与 SHA-256 指纹；对象键排序、数组保序、数字 `1` 与 `1.0` 等同。超预算输入 fail-open，不参与重复阻断。
- 摘要使用显式栈遍历深层结构，最多处理 100,000 个节点或 1,000,000 个字符；循环引用以标记区分，避免递归栈溢出。

超预算结果作为未知变化处理，不会凭被截断的内容判成同一结果。

**刻意不做**的归一化：绝对路径、时间戳、UUID。剥掉它们就等于承认「不同目录的两次 `Read` 是同一次」，那会误杀合法调用。**宁可漏判，不可误杀**——漏判还有 warn 阶段兜底。


### v0.3.2：注入的 `system` 消息补上 `timestamp`

PI-Desktop 的 `SystemTranscriptJournal.persist`（源码
`packages/agent-runtime/src/system-transcript-journal.ts`，安装版在 `sidecar.js`）
在组装请求前，对每条未持久化的 `system` 消息执行
`createdAt: new Date(message.timestamp).toISOString()`。
本插件旧版注入的提醒**没有 `timestamp`**，`new Date(undefined)` 是 Invalid Date，
`toISOString()` 抛 `RangeError: Invalid time value`；宿主把它归为不可重试的
`PROVIDER_ERROR`，于是整轮对话在请求真正发出之前就直接失败
（日志特征：`phase: "stream"`、`streamMs: 0~2`、`providerStatus: 200` 是上一轮请求的旧值）。

修复：`context` 注入的提醒带 `timestamp: Date.now()`，并有测试断言它是有限数字。

### v0.3.0：结果参与键 —— 同参不同结果不拦

来源：opencode fork `doc/session-loop.md` 的实测结论 —— 竞品原文都写
「same arguments **and outcomes**」，但两家实现只键了 name+args。

只键参数的失败模式很具体：`git status --porcelain` 轮询时命令一字不改，
但每次都拿到新信息；第 5 次检查就会被拒绝，一个正常的长任务被卡死。

所以循环键是 **(工具, 规范化参数, 结果摘要)**：

- `tool_result` 对完整规范结果计算定长 SHA-256；字符串值的空白会折叠，摘要不保留结果正文。
- 摘要相同 → 确认重复，计数累加。
- 摘要不同 → 轮询，计数回落到 1，永不撞线。
- 判定在 `tool_call` 用「已结算次数 + 1」推演（那是唯一能阻断的位置）；
  误判由 `tool_result` 兜底，结果真变了立刻回落。

**降级**：宿主不派发 `tool_result` 时自动退回 0.2.x 的纯参数语义（同参即累加）。
拿不到结果时宁可漏判，也不要静默关闸。

### v0.3.0：跨参数失败计数 —— 换着参数撞同一堵墙

精确重复抓不到「模型换个参数反复试」：`read(a)` → `read(b)` → `read(c)` 全 not-found，
没有一次调用重复，但情境没推进。

- 失败分为 `not-found` / `timeout` / `invalid` / `error` 四类。
- 工具类别桶和归一化路径桶独立累计；类别错误用于告警，不能据此封锁新路径。
- 类别桶或同路径桶达到第 5 次时发 advisory；同一路径确认失败 6 次后，才阻断该路径的下一次调用。
- 同一工具的一次成功会清空它的错误计数。计数按会话保留，直到该工具成功、手动重置、设置改变或会话结束。
- 类别桶最多 128 项、路径桶最多 256 项、提醒键最多 512 项；长路径最多保留 256 字符，状态快照只报告路径桶数量。

路径归一化只做平台无关处理（分隔符、折叠斜杠、去尾斜杠），**不折叠大小写**：
Windows 不敏感，但同一路径的两种拼写在 Linux 上是不同文件。
---

## 提供的东西

| 类型 | 名称 | 说明 |
|---|---|---|
| 事件 | `tool_call` | 主闸。返回 `{block, reason}` 或 `undefined` |
| 事件 | `tool_result` | v0.3.0 新增：结算结果摘要与跨参数失败计数 |
| 事件 | `context` | 把警告 / advisory 作为 `system` 消息递进上下文 |
| 事件 | `session_shutdown` | 释放该会话状态 |
| 工具 | `loop_brake_status` | 只读：阈值、模式、连续次数、类别计数和保留的路径桶数量；不返回路径清单 |
| 命令 | `/loop-brake-reset` | 清空当前会话的连续计数与失败计数（误判时的逃生口） |

被本插件自己注册的工具不参与判定（避免「查状态」被自己的闸拦下）。

---

## 测试

```powershell
# 必跑：无第三方依赖
node --test tests/core.test.mjs tests/v03.test.mjs tests/extension.test.mjs

# 可选：宿主同款 jiti loader 集成测试（需要 jiti）
npm i --no-save jiti
node --test tests/host-loader.test.mjs
```

`tool_result` 的真实宿主字段形状仍需在 PI-Desktop 集成环境验证。

`tests/core.test.mjs` 覆盖参数身份、连续语义、设置净化与警告文案。
`tests/v03.test.mjs` 覆盖完整摘要、轮询回退、失败桶边界和状态容量上限。
`tests/extension.test.mjs` 用假 `pi` 覆盖事件接线、设置缓存与会话隔离；`tests/host-loader.test.mjs` 需安装 `jiti` 才运行。

**本地验证**：Node 测试 87 项通过、0 项失败；4 项 jiti loader 测试因环境未安装 `jiti` 跳过。真实宿主的 `tool_result` payload 尚未在 PI-Desktop 进程内验证。

---

## 已知边界

1. **只认「连续」重复。** 交互式的 `A,B,A,B,A` 这类交替循环不会触发——这是为不误杀正常探索而做的取舍（分析文档 §8.5 讨论了误判的两类来源与缓解手段）。
2. **阈值可配。** `threshold` / `mode` / `ignoreTools` 从插件自己的 `settings.json` 读取，设置缓存最长 100ms；配置变化会清空当前会话计数。
3. **改设置会清空计数**（设计如此）：否则用户收紧阈值时会立刻误伤下一个调用。
4. **警告依赖 `context` 事件**：若某会话始终不触发 `context`（例如工具调用后立即结束），警告会滞留到下一次 `context` 才注入，不会丢失也不会重复。
5. **命令可达性未做端到端验证**：`registerCommand` 已按契约注册（`runner.ts` 的 registerCommand 校验 name + handler），但「在输入框里敲 `/loop-brake-reset` 能命中」取决于宿主命令解析与扩展加载时机（`16-trusted-extensions.md` §8 要求会话运行期已加载扩展）。本插件只保证注册成功，未在真实应用里手测这条路径。
6. **不覆盖子代理内部的工具循环**：`subagent.ts` 中没有 `extensionRunner` 引用，子代理的工具调用不经过 extension 事件通道。此结论**基于源码结构推断**，未运行验证。

---

## 与 `loop-guard` 技能的分工

`loop-guard` 是**纯提示词 + 事后扫描**（诊断历史会话里 token 异常烧毁、thinking 尾部空转）；本插件是**实时拦截**。两者互补：插件负责在发生的那一刻挡住，技能负责事后复盘与预防纪律。
