# Format on Edit 升级记录

## v0.4.0

插件 ID：`local.format-on-edit`。最低宿主版本保持 `>=0.15.1-beta.7`，权限仍为 `agent.extension`。本次发布包含 v0.3.0 的编辑后验证功能，以及执行效率和判断精度改进。

### 执行效率

| 场景 | 升级前 | v0.4.0 |
| --- | --- | --- |
| 非 Edit/Write 事件 | 读取设置后才判断工具类型 | 直接返回，不读取设置 |
| 同时开启格式化与验证 | 同一次编辑读取设置 3 次 | 读取 1 次并共享设置快照 |
| 未声明 formatter 的项目 | 读取源码、计算 tag 后才跳过 | 依赖判断先于内容读取和哈希 |
| 超过 2 MiB 的文件 | 读取完整文件后判断大小 | 先检查大小，读取后再次检查 |
| 同次编辑的依赖检测 | 格式化与验证分别读取清单 | 在本次事件内共享清单缓存，下次事件刷新 |
| formatter 未修改内容 | 重复计算新 tag 和行数 | 比较 Buffer，复用旧 tag 和行数差 0 |

这些收益通过 I/O 次数断言验证；未给出整体耗时或吞吐提升比例。

### 判断精度与执行修复

- 重叠扩展名按候选顺序检查项目条件，未声明 Prettier 时可选择已有配置的 Biome；支持 `biome.jsonc`。
- 路径先按会话 cwd 规范化再过滤，避免相对路径漏过生成物目录，也避免 `dist/..` 误杀实际源码。
- 依赖扫描规范化 cwd 并限制边界；普通同名文件不能冒充包依赖。
- Prettier、Biome、tsc 从项目 `node_modules` 包的 `bin` 入口启动，交给当前 Node 执行，绕过 Windows `.cmd` shim。未安装时显式失败，不使用 PATH 中的全局同名工具，不自动下载。
- 内置 tsc 使用最近的 `tsconfig.json`，显式传入 `--project` 并设置相应 cwd；没有配置时报告跳过。
- formatter 被终止、缺少退出码均不会报告成功；checker 缺少退出码也计为失败。
- formatter 失败后仍重新读取最终文件，部分写入时更新 tag 并提示重读行号。只替换目标文件结果头，保留正文与其他文件头。
- 格式化和验证结果分别统计；状态工具保留最近一次跳过原因。

### 从 v0.3.0 升级的配置迁移

`formatOnEdit`、`verifyOnEdit`、`verifyCommand` 的键名不变，两个功能仍各自默认关闭。**自定义验证命令不再隐式追加文件路径**：

| 检查类型 | v0.4.0 配置示例 | 执行语义 |
| --- | --- | --- |
| 项目级 | `npm run check` | 按所填参数执行，不追加文件路径 |
| 文件级 | `checker --file "{file}"` | 在占位符处替换为被编辑文件的绝对路径 |
| 文件参数带前缀 | `checker --file={file}` | 同样支持参数内的占位符 |
| 内置 TypeScript | `verifyCommand` 留空 | 使用项目本地 tsc 和最近的 tsconfig |

原本依赖自动追加文件路径的命令，升级前请在相应参数位置补上 `{file}`。

命令支持单引号、双引号、空参数；未闭合引号和未加引号的 shell 运算符会显式失败。插件不提供 shell，管道、重定向和 `&&` 等组合逻辑请写进项目脚本。

自定义命令以会话 cwd 执行。Windows 的无 shell 执行不能直接启动 `.cmd`，`npm run check` 仅说明项目级参数语义；Windows 用户应填写可直接执行的程序，例如 `node "scripts/check.cjs"`。内置 JS 工具已通过本地包入口绕过这一限制。

### 从 v0.2.0 升级

v0.3.0 引入的编辑后验证一并包含在此次发布中：

- 在插件设置中开启 `verifyOnEdit` 后，成功的 Edit/Write 会在格式化之后运行验证。
- 留空 `verifyCommand` 时使用内置 TypeScript checker，需要项目声明并安装 `typescript`，且存在 `tsconfig.json`。
- checker 成功会追加 `passed`；非零退出、超时、启动错误和无效命令会把失败诊断追加到工具结果。
- 验证超时为 12 秒，格式化超时仍为 8 秒，格式化文件上限仍为 2 MiB。

### 安装、验证与回退

1. 在 PI-Desktop 插件管理页导入 `dist/local.format-on-edit-0.4.0.piplug`，按宿主提示更新同 ID 插件。
2. 核对插件显示版本为 `0.4.0`，并检查格式化/验证开关及自定义命令。开启功能前完成上述文件参数迁移。
3. 编辑临时项目源码后调用 `format_on_edit_status`，核对 formatter/checker、当前 tag 和最近决策；另做一次故意失败的验证，确认诊断可见。
4. 如需回退，使用保留的旧版本安装包，并按宿主流程恢复旧版；如果旧版验证命令会自动追加文件路径，需同步还原该参数配置。

安装包通过 PI-Desktop `PluginPack` 生成，为安装器要求的无压缩 `.piplug`；`dist` 新产物不提交 Git。

### 发布检查

从仓库根目录运行：

```powershell
$env:TEMP = $env:PI_SCRATCH_DIR
$env:TMP = $env:PI_SCRATCH_DIR
$env:TMPDIR = $env:PI_SCRATCH_DIR
node --test .\format-on-edit\tests\*.test.mjs
```

源码回归为 **98/98 通过**，包括真实 Node 子进程执行测试与文件读取次数断言。模块语法检查、`git diff --check`、`PluginCheck` 均通过；`agent.extension` 为原有高权限声明，需要宿主授权，并非新增权限。

本记录中的测试结论不等同于已安装实例验证；包生成后仍需按上方步骤在目标 PI-Desktop 环境确认加载与运行。
