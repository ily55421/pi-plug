# Code Intelligence（local.code-intel）

为 PI-Desktop **0.24.0 及以上**提供会话工作区内的 LSP 查询和 Agent 编辑后诊断。运行时是零第三方依赖的 `.mjs` Trusted Agent Extension；语言服务器由用户安装。兼容性测试固定官方 `v0.24.0` 提交 `516814bf519994b2677bc2addbdd9fb93fa51e18`。

## 安装与配置

在 PI-Desktop 导入 `dist/local.code-intel-0.2.2.piplug`，授予 `agent.extension`、`agent.prompt.inject` 并启用。升级后完全退出 PI-Desktop（含托盘）再重新打开，开启新会话以加载新版扩展。插件管理语言服务器进程，读取本次会话的项目文件；需要信任插件及所配置的服务器。

**0.2.2 变更**：内置 jdtls 配方与 README 示例补全 JVM 资源上限（`-XX:CICompilerCount=2`、GC 线程 4/1、`MaxMetaspaceSize=384m`、`ReservedCodeCacheSize=128m`）与 JDT 导入排除设置（排除 `node_modules`/`Temp`/`target` 等、关闭 Gradle 扫描、不生成 `.project`），降低多核机器上索引/构建期 CPU 尖峰与常驻内存；生产 settings.json 已在 2026-12-25 按同配方调优。详见 `reports/JDT-资源调优.md`。

**0.2.1 修复**：宿主最终退出时立即清理无引用服务器，保留其他活动会话的共享实例；共享初始化和查询结束后补做空闲池数量检查，并等待正在执行的淘汰任务收尾。

默认配方按文件类型使用已安装的 `typescript-language-server --stdio`、`pyright-langserver --stdio`、`gopls`；`jdtls` 提供默认停用的配方，需按下文覆盖为 `java -jar` 启动。没有匹配的可执行文件时返回 `SERVER_NOT_FOUND`，插件不会安装程序。三家默认服务器都用真实二进制实测了跨文件定义与“报错→修复”诊断闭环：**typescript-language-server 5.1.3 + TypeScript 5.7.3**、**pyright 1.1.408**、**gopls v0.21.1**；Java 侧用真实 **jdtls 快照 + JDK 25** 实测了定义跳转、无版本诊断回流编辑钩子，以及两个工作区各自 `-data` 并行。客户端不在 `initialize` 中声明 `workspace.workspaceFolders`：每个客户端只有一个固定根，也从不发送 `didChangeWorkspaceFolders`，而 pyright 1.1.408 收到该声明后会在 `initialized` 之后停止应答任何请求（服务器仍可主动请求目录，客户端照常应答）。

插件设置：

| 设置 | 默认值 | 用途 |
|---|---|---|
| `serversJson` | `{}` | 用户配方；同 id 完整替换内置项，`enabled:false` 停用 |
| `diagnosticsAfterEdit` | `true` | 成功 Agent Edit/Write 后追加新鲜错误和警告 |
| `diagnosticsWaitMs` | `1500` | 钩子总预算，范围 0–5000 ms；设为 0 停用自动等待 |

例如，在 Windows 设置里将 `serversJson` 填为以下 JSON 文本；替换为本机已经安装的绝对路径：

```json
{
  "schemaVersion": 1,
  "servers": [
    {
      "id": "typescript",
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["D:\\tools\\node_modules\\typescript-language-server\\lib\\cli.mjs", "--stdio"],
      "extensions": [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"],
      "languageId": "typescript",
      "initializationOptions": {
        "disableAutomaticTypingAcquisition": true,
        "tsserver": { "useSyntaxServer": "never" }
      }
    },
    { "id": "pyright", "enabled": false },
    { "id": "gopls", "enabled": false },
    { "id": "jdtls", "enabled": false }
  ]
}
```

Windows 内置 npm 配方会从 PATH 对应的已安装包中解析 Node 脚本入口；自定义 `.cmd`/`.bat` 不受支持，可按上述方式使用 `node.exe` 与脚本参数。命令不经 Shell 拼接。自定义环境仅接受无敏感键名的字符串项；API 密钥、`NODE_OPTIONS`、`NODE_PATH`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`PATH` 覆盖等会被拒绝。服务器继承 `PATH`、`HOME`、`TEMP` 以及 Windows 的 `LOCALAPPDATA`/`APPDATA`/`ProgramFiles`——Go 的 `GOCACHE` 与 clangd 的索引目录都由 `%LocalAppData%` 派生，缺了它 `go build` 会以 `%LocalAppData% is not defined` 失败。

`args` 支持三个占位符：`${workspace}`（会话工作区根）、`${workspaceHash}`（该根的 12 位稳定短标识，Windows 下大小写不敏感）、`${dataRoot}`（插件数据目录 `<PI_DESKTOP_DATA_DIR>/plugins/data/local.code-intel`）。未知占位符原样保留；`command` 不参与展开。

**Java**：内置 `jdtls` 配方默认停用（`enabled: false`），因为 jdtls 必须自带 `-data` 目录且依赖 JDK（最新快照要求 Java 25，较旧的里程碑可用 21）。按下面的方式覆盖后即可使用，`${dataRoot}/jdtls/${workspaceHash}` 会让每个工作区拿到独立数据目录——jdtls 的 `-data` 同一时刻只能被一个实例持有，多个项目共享会互踩：

```json
{
  "id": "jdtls",
  "command": "C:/Program Files/Eclipse Adoptium/jdk-25/bin/java.exe",
  "args": [
    "-Declipse.application=org.eclipse.jdt.ls.core.id1",
    "-Dosgi.bundles.defaultStartLevel=4",
    "-Declipse.product=org.eclipse.jdt.ls.core.product",
    "-Dosgi.checkConfiguration=true",
    "-Dosgi.sharedConfiguration.area=C:/tools/jdtls/config_win",
    "-Dosgi.sharedConfiguration.area.readOnly=true",
    "-Dosgi.configuration.cascaded=true",
    "-Xms256m", "-Xmx1G",
    "-XX:+UseG1GC", "-XX:+UseStringDeduplication",
    "-XX:CICompilerCount=2", "-XX:ParallelGCThreads=4", "-XX:ConcGCThreads=1",
    "-XX:MaxMetaspaceSize=384m", "-XX:ReservedCodeCacheSize=128m",
    "--add-modules=ALL-SYSTEM",
    "--add-opens", "java.base/java.util=ALL-UNNAMED",
    "--add-opens", "java.base/java.lang=ALL-UNNAMED",
    "-jar", "C:/tools/jdtls/plugins/org.eclipse.equinox.launcher_1.8.0.jar",
    "-data", "${dataRoot}/jdtls/${workspaceHash}"
  ],
    "initializationOptions": {
      "settings": {
        "java": {
          "autobuild": { "enabled": true },
          "maxConcurrentBuilds": 1,
          "import": {
            "exclusions": ["**/node_modules/**", "**/Temp/**", "**/target/**", "**/build/**", "**/dist/**", "**/.git/**"],
            "maven": { "enabled": true },
            "gradle": { "enabled": false },
            "generatesMetadataFilesAtProjectRoot": false
          },
          "eclipse": { "downloadSources": false },
          "maven": { "downloadSources": false }
        }
      }
    },
  "extensions": [".java"],
  "languageId": "java",
  "environment": { "JAVA_HOME": "C:/Program Files/Eclipse Adoptium/jdk-25" }
}
```

**Java 资源调优**：示例里的 `-XX` 参数在多核机器上把 JIT 编译线程限制为 2、GC 线程 4/1，并给 Metaspace（384m）与 CodeCache（128m）封顶——jdtls 索引/构建期默认会启用十多个编译线程，峰值 CPU 可达数核，上限把尖峰压回约 1–2 核；`-XX:+UseStringDeduplication` 靠去重索引期大量重复字符串降低堆占用。`initializationOptions.settings` 的排除项让 jdtls 不扫描 `node_modules`、`target`、`build`、工作区 `Temp` 等目录，并关闭 Gradle 扫描与源码下载，减少导入与每次构建的无关工作；`autobuild` 保持开启，否则 Agent 编辑后的诊断回流会失去跨文件语义错误。首次导入大型 Maven 工程时的索引是一次性成本，完成后空闲 CPU 回零；工作区内若有正在运行的服务持续写构建输出目录，排除它们可避免反复重建。

`JAVA_HOME` 已在继承白名单内（还有 `JDK_HOME`、`MAVEN_HOME`、`M2_HOME`、`GRADLE_USER_HOME`），只有启动插件的进程本身没有该变量时才需要在 `environment` 里补。

设置读取位置为 `PI_DESKTOP_DATA_DIR/plugins/data/local.code-intel/settings.json`，未设置数据根时使用 `~/.pi-desktop`。开发版宿主使用其他数据根时需提供 `PI_DESKTOP_DATA_DIR`。设置变更在后续请求中生效，会停止已替换的服务器。

## 使用

工具名为 `code_intel`，路径使用会话项目内的相对路径，行号和 UTF-16 列均从 1 开始：

```json
{ "action": "hover", "path": "src/main.ts", "line": 12, "utf16Column": 7 }
```

| action | 输入 | 输出 |
|---|---|---|
| `status` | 无 | 启用状态、运行状态、能力、PID、错误码 |
| `diagnostics` | `path` | 当前文件诊断及 `fresh` 标志 |
| `hover` | `path`、`line`、`utf16Column` | 符号类型及说明 |
| `definition` | 同上 | 定义位置 |
| `references` | 同上，可选 `includeDeclaration` | 引用位置 |
| `documentSymbols` | `path` | 文件符号 |
| `workspaceSymbols` | `query`，可选 `path` 选择语言服务器 | 名称匹配符号 |

多个语言并存时，`workspaceSymbols` 带 `path` 可以明确选用该文件的服务器；省略时优先复用支持此能力的已启动服务器，再尝试启用配方。

Agent 成功执行 `Edit` 或 `Write` 后，插件同步文件并等待诊断。只追加最多 8 条错误/警告和 4096 UTF-8 字节，不改变原始编辑的 `details`、`isError` 和内容块。无错误、超时或服务器不可用时返回原编辑结果。钩子只覆盖 Agent 文件工具，不监听外部编辑器或任意 Shell 修改。

## 结果与生命周期

LSP/项目输出均标为不可信数据。每次工具输出最多 12000 字符，单帧 4 MiB，单文档 2 MiB，每服务器最多同时打开 32 个文件，每文件最多 100 条诊断。超出打开文档配额时按最久未用淘汰并发 `textDocument/didClose`，不会让后续文件全部失败。诊断超过 100 条时先按严重度排序再截断，因此 error 不会被同文件的 hint 挤掉。源码必须是 UTF-8 或带 BOM 的 UTF-16：带 BOM 的文件会剥离 BOM（否则第 1 行列号会偏移 1），GBK 等无法安全转换的编码返回 `UNSUPPORTED_ENCODING` 而不是静默乱码。

`fresh:true` 要求推送记录与服务器视图对应当前文档。带 `version` 的推送按版本号比对；不带 `version` 的推送（如 jdtls）改为按“推送发生在该文档最近一次同步之后”比对，早于最新同步的推送仍然判为过期，不会冒充新鲜结果。每次查询前都会用 `mtime`/`size` 对齐所有已打开文档；任何打开/修改/关闭都会推进工作区版本使旧记录失效，因此经 Bash、`git checkout` 或外部编辑器改动的依赖不会继续显得新鲜。TypeScript 通过服务器公布的 `typescript.tsserverRequest` 固定拉取语法及语义诊断（实测 typescript-language-server 5.1.3 + TypeScript 5.7.3）；Agent 不能传任意服务器命令。

同一规范化工作区可由多个会话复用服务器，不同工作区分别启动。单次取消不影响共享初始化；有活动会话时服务器保持常驻，不因工具空闲而回收。普通释放最后一个会话后，工作区默认保温 10 分钟；管理器按最近使用顺序淘汰超额的空闲工作区，目标上限为 1。共享初始化真正结束及每次会话操作结束后，都会重新检查空闲数量，跳过的忙碌实例转为空闲后也会补做淘汰；活动会话不受空闲上限驱逐。到期或被淘汰后，下次查询重新启动服务器。最终清理还会等待正在关闭的淘汰任务。60 秒内允许初始启动加两次重启。验证记录见 `reports/生命周期修复状态.md`。

PI-Desktop 0.24 的 `TrustedExtensionRunner.dispose()` 发送 `session_shutdown` 且 `reason: "quit"`。该路径立即等待无引用工作区停止，不等待保温期限；同根仍有会话使用时保留共享服务器，其他活动工作区不受影响。当管理器已无任何保留会话时，还会等待全部保温实例关闭。该行为已通过官方 runner 和进程树回归测试。

支持本地 Windows/Linux 路径；POSIX 实现也适用于 macOS，但本次未在 macOS 运行验证。UNC、WSL、远程根以及文件 symlink 越界会被拒绝。项目外结果仅返回 `external:true` 和 URI scheme。插件拒绝 `workspace/applyEdit`，不执行 rename、格式化或自动代码修复。

## 服务协商与已知边界

`workspace/configuration` 的每个配置项一律回 `{}`（空设置对象）而不是 `null`。按 LSP 规范两者都合法，但 pyright 1.1.408 在部分环境收到 `null` 后会停在解释器发现阶段、不再应答任何请求（同一工作区回 `{}` 正常）。`window/workDoneProgress/create`、`window/showMessageRequest` 回 `null`（协议允许），`client/registerCapability` 仍回 `-32601`，因为本客户端从不发送 `didChangeWatchedFiles`。

`workspaceSymbols` 只覆盖语言服务器**已加载**的文档，不是工作区全文索引：冷启动可能返回空，先对目标文件做一次 `hover`/`definition` 再查通常就有结果；宽泛的全局扫描仍应使用 Grep。结果超过 12000 字符预算时会从尾部裁掉，并带上 `truncated:true` 与 `hint`；`workspaceSymbols` 空结果也会带 `hint`。看到它们就说明这份清单不完整。


## 测试与复现

运行快速测试时将临时区及 npm 缓存限制在 PI scratch：

```powershell
$env:TEMP = Join-Path $env:PI_SCRATCH_DIR 'code-intel-tests'
$env:TMP = $env:TEMP
$env:npm_config_cache = Join-Path $env:TEMP 'npm-cache'
New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
Set-Location code-intel
npm run check
npm test
```

要连官方宿主和真实语言服务器一起跑，使用下面这些隔离入口变量（都是测试环境变量，不是 Agent 可传的工具参数）：

```powershell
$env:PI_DESKTOP_DATA_DIR = Join-Path $env:PI_SCRATCH_DIR 'code-intel-host-data'  # 隔离宿主数据根
$env:CODE_INTEL_HOST_RUNNER = '...\PI-Desktop\resources\agent-runtime\chunks\runner-*.js'
$env:CODE_INTEL_REAL_LSP_ENTRY = '...\node_modules\typescript-language-server\lib\cli.mjs'
$env:CODE_INTEL_REAL_PYRIGHT_ENTRY = '...\node_modules\pyright\langserver.index.js'
$env:CODE_INTEL_REAL_GOPLS = '...\bin\gopls.exe'
npm test
```

未设置入口对应的用例会显式标记 skip，不会静默算作通过。

默认本机测试会明确跳过未设置入口的官方 loader 和真实服务器用例。完整隔离容器步骤：

```powershell
# 将官方仓库克隆到 scratch，并检出固定提交。
$env:CODE_INTEL_HOST_ROOT = Join-Path $env:PI_SCRATCH_DIR 'PI-Desktop-v0.24.0'
git clone --depth 1 --branch v0.24.0 https://github.com/vastsa/PI-Desktop.git $env:CODE_INTEL_HOST_ROOT

# 仅为测试镜像获取锁定的 Linux 运行时，不安装到生产环境。
$runtime = Join-Path $env:PI_SCRATCH_DIR 'code-intel-node-runtime'
New-Item -ItemType Directory -Force -Path $runtime | Out-Null
npm pack node-linux-x64@24.14.0 --pack-destination $runtime --ignore-scripts --silent
npm pack npm@11.9.0 --pack-destination $runtime --ignore-scripts --silent

# 从 code-intel 目录执行，Docker Desktop / Linux engine 必须可用。
node scripts/run-container.mjs test
node scripts/run-container.mjs benchmark --reuse-image
```

暂存脚本拒绝宿主提交不符或源码改动，校验 Node/npm 完整性；构建使用依赖 lock、官方 runner 源码及独立配置。镜像构建阶段下载测试依赖，实际测试和基准关闭网络，以非 root 用户、只读根、独立 tmpfs、2 CPU、1 GiB 内存运行。日志、镜像 ID、源码哈希和样本数据输出到 PI scratch。

测试依赖在 `tests/container/`，只用于测试镜像，不是插件运行时依赖。宿主 runner 使用官方源码及相同直接依赖版本，未应用宿主对模型供应商 SDK 的补丁；这里验证扩展加载、工具及事件，不调用模型供应商。

详细结果见 `reports/E2E-问题与修复.md`、`reports/容器性能基准.md` 和 `reports/evidence/`。安装包由 PI-Desktop `PluginPack` 生成。

尚未执行生产桌面安装、权限弹窗点击与热禁用 UI 测试。宿主被强制终止时 raw child 的回收不属于 `pi.exec` 保证范围，Windows 父进程先崩溃后再追踪已脱离后代仍有系统级限制。Windows 符号链接越界用例因本机无创建权限而跳过，需在有特权的环境复跑。
