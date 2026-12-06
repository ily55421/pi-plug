# local.code-intel：E2E、问题与修复

插件版本 0.2.0；官方宿主基线固定为 PI-Desktop `v0.24.0` / `516814bf519994b2677bc2addbdd9fb93fa51e18`。

## 本轮复验（Windows 本机，官方宿主 + 四套真实语言服务器）

| 检查 | 结果 |
|---|---|
| 一致性检查 `npm run check` | 30 个 JavaScript 文件通过；manifest/package 同为 0.2.0，`clientInfo` 版本也由检查脚本校验一致；基线 `>=0.24.0` |
| 完整测试 `npm test` | **66 项：65 通过、0 失败、1 跳过**（Windows 无创建符号链接的权限） |
| 官方 v0.24.0 loader | 实际执行非跳过：安装版 `resources/agent-runtime/chunks/runner-LWRI7KHB.js` 加载真实 `extension/index.mjs`，含工具注册、`tool_result` 折叠、双会话共享 PID、释放后退出 |
| 真实 TypeScript | typescript-language-server 5.1.3 + TypeScript 5.7.3：跨文件 hover/definition/references/symbols、2322 编辑闭环、依赖改坏后重新诊断 |
| 真实 Pyright | pyright 1.1.408：跨文件 definition、`reportAssignmentType` 报错→修复 |
| 真实 gopls | gopls v0.21.1：跨文件 definition、类型错误→修复，并断言退出后无残留进程 |
| 真实 jdtls | Eclipse JDT LS 快照（JDK 25）：跨文件 definition、无版本推送诊断 `fresh:true` 并回流编辑钩子、两个工作区各自 `-data` 并行且无残留进程 |

真实服务器在 PI scratch 内下载/编译；宿主数据目录使用隔离的 `PI_DESKTOP_DATA_DIR`，没有安装或改动日常插件安装目录。

原始记录：`reports/evidence/windows-0.2.0.tap`（本轮完整 TAP，66 项）、`reports/evidence/jdtls-e2e-0.2.0.tap`（真实 jdtls 两项）、`reports/evidence/windows-0.1.2.tap`（0.1.2 的 60 项）。
发版产物：`dist/local.code-intel-0.2.0.piplug`（449832 字节、59 个条目、全部未压缩；sha256 `7fbc57892a0e70336a52154af96105accafe30572e82c2db2ebcd6c31d81799a`），归档内 `manifest.json` 版本为 0.2.0，`0.1.0`/`0.1.1`/`0.1.2` 旧包保留。打包会改变 sha，包内这份报告若记的是旧指纹，以 `dist/` 中文件为准。

## 0.1.2：核对第三方测试报告后的修复

| 报告项 | 复核结果 | 处理 |
|---|---|---|
| pyright 因 `workspace/configuration` 回 `null` 而停止应答 | 本机 pyright 1.1.408 在 80 与 600 文件工作区回 `null` 均正常（hover 1.1–1.3 秒、诊断可用），无法直接复现；但报告已实测 `{}` 可用，且 `{}` 与 `null` 语义等价（都是「无设置」） | 改为每项回 `{}`；新增 `config-gate` 假服务器回归，并用临时探针把应答改回 `null` 反向验证该用例确实超时（`LSP_REQUEST_TIMEOUT`） |
| 报告称挂起与 `workspaceFolders` 无关 | 相反：0.1.1 已移除 `capabilities.workspace.workspaceFolders`，在真实 pyright 1.1.408 上是该版本唯一可复现的阻塞因素 | 保持 0.1.1 处理，`initialize` 回归继续断言不再声明该能力 |
| `workspaceSymbols` 只搜已加载文档 | 确认，属服务器行为而非缺陷 | 空结果附 `hint` 指向「先打开文件或用 Grep」；schema 描述、README、内置技能说明同步 |
| `documentSymbols` 大文件触发 12000 字符截断 | 确认 | 截断结果统一附 `hint`，避免被当作完整清单 |

## 首轮容器 E2E（2026-12-05）

## 运行环境与隔离

| 项目 | 实际值 |
|---|---|
| 宿主测试入口 | 官方 `packages/agent-runtime/src/extensions/runner.ts`，esbuild 打包后由其官方 jiti loader 加载插件 |
| 宿主源码来源 | 固定提交、工作树源码干净；复制源码逐文件 SHA-256 校验，见 `evidence/host-provenance.json` |
| 容器 | Docker Engine 29.9.2 / Linux x64 |
| 基础镜像 | `debian:bookworm@sha256:268fb24c39bca92d326dd83ea3abebe4a3f7751c804ffef23bb6d857dd343ff8` |
| 运行时 | Node v24.14.0 / npm 11.9.0；发行包完整性固定在 `tests/container/runtime-lock.json` |
| 真实服务器 | typescript-language-server 5.1.3 / TypeScript 5.7.3 |
| 资源 | 2 CPU、1 GiB RAM、256 PID；非 root uid 1000 |
| 文件与网络 | `--read-only`、`--network=none`、`--cap-drop=ALL`、no-new-privileges；独立 `/work` tmpfs；仅输出目录挂载回 scratch |
| 最终镜像 ID | `sha256:2677f399bbf0749bb84b9bfae6eee0b2be427a5e8b5cfdd9eceb045a3236ef0f` |
| 容器测试时间 | 2026-12-05T13:20:55.722Z 至 13:20:59.469Z；Node 测试总耗时 3701.30 ms |
| Windows | Node v24.22.1；相同官方 runner、相同真实服务器版本、独立 scratch 配置 |

测试依赖通过 lock 固定。runner 使用官方源码和相同直接依赖版本；测试镜像未应用宿主对供应商 SDK 的补丁，不调用模型供应商。该验证覆盖官方加载器和扩展合同，不包含 Electron GUI。

## 已执行的 E2E 路径

1. 官方 runner 读取插件真实 `extension/index.mjs`，注册 `code_intel` 并触发 `session_start`。
2. 按 runner 提供的 `ctx.cwd`、session ID 和单操作 signal 执行工具，不手工伪造执行时 ctx。
3. 子进程按 LSP Content-Length stdio 协议完成 initialize、didOpen/didChange、请求与通知。
4. 对包含跨文件导入的 TypeScript 项目执行 hover、definition、references、documentSymbols、workspaceSymbols。
5. 引入 TypeScript 2322 类型错误；通过官方 runner 的 `tool_result` 事件追加新诊断，并保持原始内容块、details、isError。
6. 修复文件后再查询诊断，得到 `fresh:true` 和空列表。
7. 同工作区两个 runner 复用同一个 PID；先关闭 A 后 B 仍可查询，最后关闭 B 后 PID 退出。
8. 不同根下同名相对文件同时查询，返回各自文本，子进程 PID 不同。

其余回归覆盖分帧/UTF-8、错误帧、配置冲突、路径与 symlink 越界、UTF-16 列、缺失程序、初始化挂起、超时取消、重启预算、无版本/过期诊断、pull 诊断、输出预算、进程树、空闲回收及并发停止/同步队列。

## 实际发现及修复

| 问题 | 触发与根因 | 修复 | 验证证据 |
|---|---|---|---|
| 工作区对象被当作路径 | `clientFor()` 将 `#workspace()` 返回的对象传给 workspaceFile，错误被包装为 LSP_INTERNAL_ERROR | 明确使用 `workspace.root`，返回 root/file/client/server | `diagnostic.test.mjs`，路径越界返回 WORKSPACE_PATH_DENIED |
| definition/references 缺少根变量 | 工具解构未取 root，归一化位置时引用未定义变量 | 从管理器结果提取 root，统一归一化 Location/LocationLink | 集成和真实 TypeScript 跨文件定义/引用 |
| 诊断坐标和 severity 被重复转换 | 接收时规范化后，格式化时再次按原始 LSP 对象处理 | 协议边界只转换一次；formatter 消费规范化项 | `WARNING 1:1`、中文字节预算测试 |
| 符号泄漏原始 URI | documentSymbols 曾直接回传 server location | 所有 location 转项目相对路径；项目外只保留 scheme 标记 | document/workspace symbols 断言无 file URI |
| TypeScript 首次只见导入声明 | 默认双服务器模式可在初始化期路由到局部语法结果，root URI 的人为尾斜杠也影响根匹配 | rootUri 不附加斜杠；内置配方 `tsserver.useSyntaxServer=never` | 第一轮容器 35/36 通过时唯一失败；修复后真实定义返回 lib.ts |
| TypeScript 无版本推送无法安全回流 | TLS 4.3.3/5.1.3 publishDiagnostics 没有 version，无法区分编辑后的旧计算结果 | 无版本推送继续作为 stale；TLS 5.1.3 能力允许时固定拉取 syntacticDiagnosticsSync/semanticDiagnosticsSync，返回时再核对文档版本 | 真实 2322 错误→hook→修复闭环；通用 versionless fixture 仍不回流 |
| Windows URI 编码/大小写导致诊断失配 | server 规范化驱动器字母或百分号编码，原始字符串不能匹配 documents map | file URI 解码、path.normalize、Windows 大小写归一后匹配已打开文档 | Windows 真实 TypeScript 测试通过 |
| 单次取消影响共享启动 | initialize 绑定首个调用 signal，同 root 并发调用会被一起取消 | 初始化由 client 保有，调用者仅取消自己的等待 | slow-init 两调用，一方取消另一方成功 |
| 会话取消未覆盖查询 | 原 session signal 只包住 client 获取 | withSession 包住完整工具/诊断生命周期，结束时移除监听 | session_shutdown 取消挂起 hover，另一会话保留 |
| hook 冷启动耗尽宿主预算 | 只给诊断等待计时，未计入启动 | diagnosticsWaitMs 作为总预算；工具另有 25 秒总时限 | no-init 钩子在 80 ms 预算附近 fail open，原编辑成功 |
| 重启无限或配置替换累积 | stopped client 被直接替换，历史预算丢失；旧指纹条目未关闭 | root/server 记录初始启动+2次重启；设置改变先 stop/移除旧项 | crash-on-hover 第4次返回 LSP_RESTART_LIMIT；配置替换旧PID退出 |
| 最后会话关闭延迟清理 | 旧逻辑等待五分钟空闲；sidecar 在会话关闭后仍常驻 | 最后引用释放立即 await closeWorkspace，另保留空闲回收 | 官方双 runner PID 清理和 idle 重启测试 |
| stop 与等待清理后的 restart 交错 | stop 取消旧 controller，restart 在等待后创建新 controller/child | lifecycleGeneration 在 stop 递增，spawn 前复核，收束启动后再终止 | 定向 gate 测试：排队启动 TOOL_ABORTED，child=null |
| 取消队列尾破坏文档串行 | 调用者取消提前执行 finally，删掉尚未执行完成的底层队列 | 只有底层 next settle 后才删除队列项 | 首读被 gate 暂停，取消第二次后第三次不能越过；最终 version2 为新内容 |
| pull 缓存不随依赖变化刷新 | a.ts 未变时复用旧诊断，忽略已同步 b.ts 的变化 | 显式标准 pull/TypeScript pull 每次请求，不走文件缓存捷径 | 修改依赖后 a.ts 获取新 FAKE001 |
| Windows 父进程先退出留下管道 | alreadyExited 提前 return，跳过 stream.destroy | 先销毁拥有的管道，再处理退出状态 | 管道销毁数为3的定向测试；后代跨父进程崩溃的系统限制见下节 |
| 测试夹具时序不稳定 | 普通 fixture 将 idle 设为30ms，Windows双根断言前可合法回收一个root | 普通 fixture 2秒；单独30ms idle测试 | 最终 Windows 42通过、容器43通过 |

## 容器获取过程的问题

Docker 客户端已安装但 engine 起初未运行。通过官方 Docker Desktop 启动命令和受跟踪后台进程启动后，engine 可用。Docker Hub Node 镜像拉取十分钟未完成；nodejs.org 归档直连也限速超时。改用本机已有的固定 Debian 镜像，加 npm registry 的锁定 `node-linux-x64@24.14.0` 和 `npm@11.9.0`，校验 SHA-512 后构建；没有使用残缺下载。

这是测试运行时的获取调整，插件本身不下载服务器，也未安装到用户日常插件目录。所有测试容器已通过 `--rm` 退出；测试使用的 Docker Desktop 后台仍可由用户继续使用。

## 结果与证据

| 检查 | 最终结果 | 原始记录 |
|---|---|---|
| JavaScript 语法及版本/贡献路径 | 28个文件通过，manifest/package 0.1.0一致，基线>=0.24.0 | `scripts/check.mjs` |
| Windows完整测试 | 43项：42通过、0失败、1跳过 | `evidence/windows-final.tap` |
| 最终隔离容器测试 | 43项：43通过、0失败、0跳过 | `evidence/container-final.tap`、`container-run.json` |
| 第一轮容器失败 | 36项：35通过、1失败 | `evidence/initial-container-failure.tap`、`initial-container-environment.json` |
| 官方宿主来源与完整性 | 固定提交且源码逐文件哈希验证 | `evidence/host-provenance.json` |
| 最终源码快照 | 29个实现/测试/脚本文件与当前文件逐项SHA-256核对一致 | `evidence/container-source-hashes.json` |
| 性能基准 | 所有样本断言通过，退出后remainingChildren=[] | `evidence/benchmark.json`、`benchmark-run.json` |
| PluginCheck | 已通过；高风险权限需安装时明确授予 | PI-Desktop PluginCheck |

最终封装使用 PI-Desktop `PluginPack(directory="code-intel")`，产物目标为 `dist/local.code-intel-0.1.0.piplug`；未执行生产安装或发布。

## 复现

完整步骤位于 `README.md`。核心命令从插件目录运行：

```powershell
$env:CODE_INTEL_HOST_ROOT = Join-Path $env:PI_SCRATCH_DIR 'PI-Desktop-v0.24.0'
node scripts/run-container.mjs test
node scripts/run-container.mjs benchmark --reuse-image
```

第一条验证固定提交、干净源码、运行时integrity与工具链lock后构建测试镜像。第二条复用同一个镜像。源码发生变化后应重新构建，不复用旧镜像报告新代码。输出环境文件保留完整 `docker run` 参数和镜像 ID。

## 未验证边界

- 未操作生产 Electron 安装版的导入、权限弹窗、热禁用和更新界面。容器官方runner测试不等同于GUI部署。
- 已用真实 pyright 1.1.408 与 gopls v0.21.1 验证跨文件定义与报错→修复；仍缺 macOS 实测与特权环境下的符号链接越界用例。
- Windows 父 LSP 先异常退出、后代脱离后，`taskkill /T` 没有 Job Object 级的跨退出追踪保证；sidecar 被强制杀死时同样没有进程外清理保证。正常会话关闭、停止、配置替换的后代回收已测试。
- 路径限制是插件输入约束，Trusted Extension和用户配置的服务器具有本地进程能力，不构成操作系统沙箱。

## 本轮修复的问题

| 问题 | 触发与根因 | 修复 | 验证证据 |
|---|---|---|---|
| 过滤环境下 Go/C++ 工具链不可用 | `minimalServerEnvironment` 丢掉 `LOCALAPPDATA`/`APPDATA`，`go build` 报 `%LocalAppData% is not defined` | 继承工具链必需目录；`Path`/`PATH`、`SystemRoot`/`SYSTEMROOT` 按候选取一次；禁止项新增 `NODE_PATH`、`LD_*`、`ELECTRON_RUN_AS_NODE` | 单元测试内真实 `go build` 通过；环境键去重断言 |
| Pyright 初始化后完全不应答 | 客户端声明 `capabilities.workspace.workspaceFolders`，pyright 1.1.408 在 `initialized` 之后停止输出任何响应（放宽到 60 秒仍无答复）；用最简客户端逐项二分定位 | 不再声明该能力（本客户端只有固定根，也从不发送 `didChangeWorkspaceFolders`）；服务器主动请求目录时照常应答 | 真实 Pyright 测试通过；`initialize` 载荷回归断言 |
| GBK 源码被静默改写 | `bytes.toString("utf8")` 把非法字节换成 U+FFFD，所有位置漂移；UTF-8 BOM 未剥离使首行列号偏移 | `decodeDocument()` 严格 UTF-8，BOM 标记的 UTF-16LE/BE 单独处理，非法编码返回 `UNSUPPORTED_ENCODING` | 单元测试：GBK 报错、BOM 剥离后首字符正确 |
| 依赖变更后仍返回新鲜的空诊断 | 只比较被查询文件自身的版本，经 Bash/git/外部编辑器改动的依赖不可见 | 客户端级 `workspaceRevision` + 查询前 `refreshOpenDocuments()` 按 size/mtime 对齐所有已打开文档，删除的文件发 `didClose` | 集成测试：改坏未重新查询的依赖后 `a.ts` 仍取得 `FAKE001` |
| 请求在途时依赖变化仍被标为新鲜 | 响应返回时才取 `workspaceRevision` | 发请求前记录 revision，返回后按 `#isFresh` 复核 | 集成测试：迟到的 pull 响应 `fresh:false`，重新查询才 `fresh:true` |
| 配额满后新文件永久失败 | 达到上限即报错，没有 `didClose` 回收路径 | 按 `lastUsedAt` 淘汰并 `didClose`；配额非法时返回 `LSP_DOCUMENT_LIMIT` | 集成测试：配额 1 连续查询多个文件全部成功 |
| 依赖巡检污染 LRU 顺序 | `refreshOpenDocuments` 无变化时也更新 `lastUsedAt` | 拆出 `touch` 选项，只有真正被查询的文件更新 recency | 集成测试：a→b→a→c 后淘汰 b 而非 a |
| 并发打开越过配额 | 淘汰与插入之间存在 `await` | 淘汰改为同步执行 | 集成测试：并发打开两个文件后仍只有 1 个文档 |
| `prepareDocument` 重复读盘 | 同步目标→巡检→再同步目标，第三次读同一文件 | 巡检后直接复用缓存文档并更新 recency | 集成测试：未变化的文件每次查询只读一次 |
| 编辑钩子覆盖原始结果 | `event.content` 非数组时返回内容块会整体替换工具结果 | 非数组一律 fail-open 返回 `undefined` | 集成测试：缺失/字符串/对象三种 content 都保持原样 |
| 严重诊断被 hints 挤掉 | `filter → slice → sort` 先截断后排序 | 改为 `map → sort → slice` | 单元测试：100 条 hint 之后 error 仍保留 |
| 服务器 UI 请求被当作错误 | `window/workDoneProgress/create`、`window/showMessageRequest` 返回 `-32601` | 回 `result: null`；`client/registerCapability` 仍回 `-32601`（本客户端不发 `didChangeWatchedFiles`，假成功会让服务器停掉自己的监视） | 集成测试：progress 应答为 `result: null` |
| `shutdown` 后没有 `exit` | 只做强制进程树清理 | `shutdown` 成功后发 `exit`，再兜底清理 | 进程树与服务器残留进程断言 |

## 0.2.0：Java（jdtls）支持

按上一轮核对结论实现三项改动，并用真实 jdtls + JDK 25 验证：

| 改动 | 实现 | 验证 |
|---|---|---|
| args 占位符 | `${workspace}` / `${workspaceHash}`（12 位稳定短哈希，Windows 大小写不敏感）/ `${dataRoot}`；未知占位符原样保留；入口解析与 spawn 共用展开后的命令行 | 单元 + 集成：假服务器回报的 argv 是展开后的真实路径 |
| 无版本推送的新鲜度 | 文档与诊断记录新增 `syncCount`；无 `version` 的推送只有「晚于该文档最近一次同步」才算新鲜 | 集成双向用例；真实 jdtls：定义跳转、诊断 `fresh:true`、编辑钩子附加 `ERROR n:n` |
| 内置 Java 配方 | `jdtls` 默认停用，args 用 `${dataRoot}/jdtls/${workspaceHash}`；环境白名单新增 `JAVA_HOME`/`JDK_HOME`/`MAVEN_HOME`/`M2_HOME`/`GRADLE_USER_HOME` | 真实 jdtls：两个工作区并行、PID 不同且都存活 |

改前用共享 `-data` 复现过冲突：第二个实例启动后第一个失活，jdtls 日志出现 `JavaLanguageServerPlugin.getInstance()` 为 null 的 NPE 和 "workspace will exit with unsaved changes"；改成按工作区隔离 `-data` 后通过。

未验证：Maven/Gradle 大工程首次导入是否落在 25 秒工具预算内；macOS/Linux 的 jdtls 路径与 `config_linux` 未实测。
