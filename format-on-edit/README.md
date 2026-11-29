# Format on Edit —— 编辑后格式化与验证

> `local.format-on-edit` v0.4.1 · 权限：`agent.extension` · 两项功能各自默认关闭

成功的 `Edit` / `Write` 可以自动运行 formatter 和项目 checker。格式化失败、验证失败及跳过原因会出现在工具结果中，原工具的成功/失败状态保持不变。升级步骤及历史版本见 [升级记录](docs/UPGRADE.md)。

## v0.4.1 安全修复

| 已复现问题 | 当前处理 |
| --- | --- |
| 只改文本头，宿主 JSON 和 `details` 仍带旧 tag | 同步目标路径的 `tag`、`header`、已有字节数和行数；JSON 保持独立可解析，保留 diff/review |
| 新 tag 配合旧行号导致改错行 | 后处理改变内容、回执过期或最终状态未知时，拦截该文件后续 `Edit`，直到成功 `Read` |
| formatter 直接写源码，覆盖交错更新 | 从 stdin 读取快照、向 stdout 生成候选内容；Windows 持排他写句柄比较完整原字节，再原地写入 |
| checker 的 `--fix` 等修改未进入最终 tag | 验证结束后再次读取目标；返回最终状态，变化时要求重读 |
| 只终止父进程，孙进程稍后继续写盘 | Windows 将挂起创建的进程加入 Job Object 后再运行；退出、超时或取消时清理后代进程 |

同文件后处理排队执行；`Read` / `Edit` / `Write` 等待正在运行的后处理。格式化内容未变化时不提交，也不额外要求重读。会话关闭会取消处理，迟到输出不得提交。

## 使用方式

在插件设置中独立开启：

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `formatOnEdit` | `false` | 编辑后格式化；受保护源码提交当前仅支持 Windows |
| `verifyOnEdit` | `false` | 编辑后运行 checker，成功与失败均可见 |
| `verifyCommand` | 空字符串 | 留空使用内置 TypeScript checker，也可配置自定义命令 |

内容变化后的流程是 **Edit/Write → 后处理 → Read → 下一次 Edit**。返回新 tag 不代表旧行号仍可用。成功的局部 `Read` 也可解除插件保护；后续仍应使用宿主实际读到的当前行，遵守宿主的行来源检查。

`format_on_edit_status` 是只读工具，报告插件版本、两个开关、统计、最近决策和待完成的重读数量。设置关闭后，新处理不会启动；已经存在的重读要求仍需成功 `Read`，成功 `Write` 可重置该文件的保护。

## formatter 与项目条件

| formatter | 扩展名 | 前置要求 |
| --- | --- | --- |
| Prettier | js/jsx/ts/tsx/json/css/md/yaml/html… | 项目声明并安装 `prettier` |
| Biome | js/ts/json/css/md | 项目有 `biome.json` 或 `biome.jsonc`，并安装 `@biomejs/biome` |
| Ruff | py/pyi | 项目声明 `ruff`，命令可执行 |
| gofmt | go | Go 工具链命令可执行 |
| rustfmt | rs | Rust 工具链命令可执行 |
| shfmt | sh/bash | 命令可执行 |

重叠扩展名依次检查项目条件：没有 Prettier 时可选择已有配置的 Biome；选定 formatter 执行失败后不自动切换。内置 JS 工具通过项目 `node_modules` 中的包入口交给当前 Node 执行，缺少安装时显式失败，不使用全局同名版本或自动下载。

路径按会话 cwd 解析，依赖扫描不越过 cwd 边界。跳过 `node_modules`、`dist`、`build`、`out`、`target`、`vendor`、`.git`、`coverage`。失败、删除或移动文件的工具结果不触发处理。

## 验证命令

留空时，TypeScript 使用项目本地 `tsc --noEmit`，需要声明并安装 `typescript`。插件定位最近的 `tsconfig.json`，显式传入 `--project` 并使用其目录作为 cwd；找不到配置则报告跳过。

自定义命令以会话 cwd 执行，默认不追加文件路径。文件级检查使用 `{file}`：

```text
node "scripts/check.cjs"
checker --file "{file}"
checker --file={file}
```

支持单/双引号和空参数。插件不提供 shell；管道、重定向、`&&` 等请写进项目脚本。Windows 使用原生可执行程序或 `node "脚本路径"`，不直接启动 `.cmd` / `.bat`。checker 并非只读沙箱：自定义命令若会修复源码，插件会检查目标文件的最终状态；其他文件的副作用仍由该命令负责。

## 执行边界

- 格式化输入、输出上限均为 2 MiB，命令预算 8 秒；验证预算 12 秒；同次后处理含排队的总执行预算为 24 秒，为宿主 30 秒事件窗口留余量。启动和清理同样有成本，剩余预算不足时可能提前结束。
- Windows 使用系统 Windows PowerShell 5 与固定 C# worker 管理 Job Object 和排他写入。命令参数从 JSON 读取，不拼成 shell 脚本；临时数据优先放入 `PI_SCRATCH_DIR`，否则放入项目 `Temp/format-on-edit`，完成后清理。此路径增加了进程启动开销。
- 源码采用 `FileMode.Open`、`FileShare.Read`，不新建已删除文件。持句柄后比较完整字节与文件身份；发现交错更新、占用、重解析路径、junction、符号链接或多硬链接时拒绝提交。正常成功提交保留文件身份及 ACL。
- **不提供崩溃事务保证**。原地提交发生 I/O 错误时会在同一句柄内尽力恢复原字节，但断电或强制终止写入进程可能中断写入。此实现不把“先读再写”冒充原子 CAS。
- 非 Windows 平台的命令执行使用进程组清理；受保护源码提交明确跳过。该平台路径尚未在本次 Windows 发布检查中实机验证。
- 原源码必须是 UTF-8；保留 BOM 和 LF/CRLF 风格，混合换行或孤立 CR 源码跳过格式化。失败、非零退出、超限或取消的候选输出不会提交。formatter 及其插件仍是有本机权限的外部程序，并非安全沙箱。
- 只处理 agent 的 `Edit` / `Write`，不监听用户手动保存或其他工具的写入。最终读取之后仍可能被外部程序再次修改，后续编辑继续依赖宿主的版本与行来源检查。
- 设置读取自 `<PI_DESKTOP_DATA_DIR|~/.pi-desktop>/plugins/data/local.format-on-edit/settings.json`，与宿主落盘路径一致；功能开关要求严格布尔值 `true`。

## tag 与重读

tag 对齐宿主 `crates/host-core/src/tools/hashline/tag.rs`：剥 BOM、统一换行、逐行去除尾随空格/tab/CR，再计算 SHA-256 的低 16 位大写十六进制。格式化可能改变行数而不改变这个短 tag，所以插件同时比较完整字节，并用成功 `Read` 刷新行来源。

最终文件无法读取时，插件移除目标 JSON 中的旧 `tag` / `header`，提示先重读，不伪造可用锚点。其他路径、非文本块及 review/diff 正文不参与 tag 替换。

## 测试与打包

从仓库根目录运行：

```powershell
$env:TEMP = $env:PI_SCRATCH_DIR
$env:TMP = $env:PI_SCRATCH_DIR
$env:TMPDIR = $env:PI_SCRATCH_DIR
node --test .\format-on-edit\tests\*.test.mjs
```

- `core.test.mjs`：tag 向量、formatter 选择、路径闸门及文案。
- `extension.test.mjs`、`optimization.test.mjs`、`verify.test.mjs`：注入执行适配器验证事件、配置、参数、诊断与 I/O 判断。
- `safety.test.mjs`：真实宿主 JSON 结构、重读保护、同文件排队、交错更新、checker 改写与关闭取消。
- `execution.test.mjs`：真实 stdin formatter、条件提交、文件身份、参数编码、输出上限、超时及进程树清理。
- `production.test.mjs`：真实 gofmt 与完整入口流程，覆盖回执刷新、Edit 拦截及 Read 放行。

使用 PI-Desktop 官方 `PluginCheck` / `PluginPack` 校验及生成无压缩 `.piplug`。新 `dist` 产物保留本地，不提交 Git。源码测试不等同于已安装实例升级；导入安装包后应核对 `format_on_edit_status` 的版本与开关。
