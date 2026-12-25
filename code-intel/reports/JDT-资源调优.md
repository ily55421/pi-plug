# code-intel jdtls 高 CPU/内存调优（2026-12-25）

## 现象

用户报告 `java.exe`（PID 66652）CPU 约 380%（~3.8 核）、内存占用高，进程为 PI-Desktop code-intel 插件启动的 Eclipse JDT 语言服务器（JDK 25），正在索引 Java 项目。

## 诊断证据

| 证据 | 数值/内容 |
|---|---|
| 启动命令行 | `jdk-25/bin/java.exe ... -Xms256m -Xmx1G ... -jar .../org.eclipse.equinox.launcher_1.8.0.v20260804-1928.jar -data C:\Users\dds\.pi-desktop/jdtls-data/74e55ceecc37`，无任何 `-XX` 参数 |
| `-data` 哈希反推工作区根 | `74e55ceecc37` = sha256(小写根) 前 12 位 → **`D:\code\ai\biz-buddy`** |
| 导入项目 | 28 个 Maven 模块（ruoyi 全家桶 + biz-buddy），首次导入耗时 27.6 秒（12-12 日志） |
| 累计 CPU | 启动 10:57:39 后约 7 分钟累计 431 CPU 秒；后续 12 秒采样增量 **0 秒**（索引/构建完成后空闲 CPU 回零） |
| 内存 | WorkingSet 240 MB，Private **1134 MB**（> Xmx1G：堆 1G + 无上限 Metaspace/CodeCache） |
| `jcmd VM.flags`（32 核机器默认） | `CICompilerCount=15`、`ConcGCThreads=6`、`G1ConcRefinementThreads=23`、`ReservedCodeCacheSize=251789312`（240 MB）、无 `MaxMetaspaceSize` |
| `jcmd VM.metaspace` | used ~103 MB（28 模块索引完成后），committed ~105 MB |
| 日志 | `Workspace initialized in 27653ms`；`Importing Maven project(s)`；编辑期每轮 `begin problem / Validated N. Took 200–520 ms` |
| 触发源 | 采样期间 11:03–11:05 有 Java 文件被持续修改（forecast 相关代码，另一会话/编辑器在写）→ 每次修改触发 reconcile + autobuild |

## 根因

1. **32 核机器上的 JVM 默认并行度**：JDT 索引/构建期间，15 个 JIT 编译线程 + 6 个 G1 并发线程 + 23 个精化线程全开，把多核吃满 → 380% 峰值 CPU。
2. **Metaspace 与 CodeCache 无上限**：提交内存超过 Xmx，总 Private 达 1134 MB 且驻留（活动会话常驻设计）。
3. **没有任何 JDT 导入设置**：`initializationOptions` 为空 → 默认全量导入/扫描（Gradle importer 也注册、可能生成 `.project`/`.classpath`、不排除 `node_modules`/`target`/工作区 `Temp` 等目录）。工作区根下有 `Temp`（含完整 JDK）、前端工程与大量 `target` 输出，都会进入扫描与构建范围。
4. **编辑触发 autobuild**：AI 会话密集编辑 Java 文件时，每轮编辑都触发构建（`Validated` 日志），CPU 尖峰与编辑活动直接相关。autobuild 必须保留，否则 Agent 编辑后的跨文件诊断回流会失效。

## 已实施的优化

### 1. 生产 settings.json（立即生效，已备份）

文件：`C:\Users\dds\.pi-desktop\plugins\data\local.code-intel\settings.json`
备份：`settings.backup-pre-jvm-tuning.json`（同目录）

jdtls 配方新增 JVM 参数（实测 Metaspace 用量支撑上限值）：

```
-Xms256m -Xmx1G
-XX:+UseG1GC -XX:+UseStringDeduplication
-XX:CICompilerCount=2 -XX:ParallelGCThreads=4 -XX:ConcGCThreads=1
-XX:MaxMetaspaceSize=384m -XX:ReservedCodeCacheSize=128m
```

新增 `initializationOptions.settings.java`：

```json
{
  "autobuild": { "enabled": true },
  "maxConcurrentBuilds": 1,
  "import": {
    "exclusions": ["**/node_modules/**", "**/Temp/**", "**/target/**",
                   "**/build/**", "**/dist/**", "**/.git/**", "**/.gitee/**"],
    "maven": { "enabled": true },
    "gradle": { "enabled": false },
    "generatesMetadataFilesAtProjectRoot": false
  },
  "eclipse": { "downloadSources": false },
  "maven": { "downloadSources": false }
}
```

新配方已通过插件自身 `parseServersJson` 校验。旧 java.exe（PID 66652）已终止：CPU 立即归零、约 1.1 GB 私有内存释放。**下一次对 `D:\code\ai\biz-buddy` 的 Java 查询会按新参数自动重启**（设置指纹变化触发管理器重建客户端；`-data` 索引缓存复用，重启后构建快于冷启动）。

### 2. 插件源码（对未自定义 jdtls 配方的用户生效）

- [config.mjs](E:/code/ai-platform-amd64/pi-plug/code-intel/extension/config.mjs:55)：内置 jdtls 配方补全上述 `-XX` 参数与 `initializationOptions.settings` 模板。
- [README.md](E:/code/ai-platform-amd64/pi-plug/code-intel/README.md:49)：jdtls 示例同步更新，新增「Java 资源调优」说明段。

## 验证

- `npm run check`：31 个 JS 文件通过，manifest/package 版本一致。
- `npm test`：70 项，62 通过、8 跳过、0 失败。
- 隔离端到端（scratch、真实 jdtls 1.64 + JDK 25、与生产完全一致的配方）：
  - definition 跳转命中 `Greeter.java`；
  - Broken.java 的 `Type mismatch: cannot convert from String to int` 诊断回流正常（autobuild 链路完好）；
  - 启动参数包含全部 7 个 `-XX` 选项；
  - `generatesMetadataFilesAtProjectRoot=false` 生效：项目根未生成 `.project`/`.classpath`（证明 `initializationOptions.settings` 传输链路被 jdtls 采纳）；
  - `closeAll` 后 jdtls 进程树清理干净。

## 预期效果与边界

- **空闲内存**：Metaspace/CodeCache 封顶后，进程提交内存从 ~1.1 GB 降到堆 1G + ≤384 MB + ≤128 MB 的受控范围（仍按需增长，Metaspace 不会立即提交到上限）。
- **CPU 峰值**：JIT 编译线程 15→2、GC 并发线程 6→1：索引与编辑期构建的 CPU 尖峰明显收窄；首次索引仍是一次性成本（受 `maxConcurrentBuilds: 1` 与排除项约束），完成后空闲 CPU 回零。
- **不改变**：Xmx 保持 1G（再小会让 28 模块工程索引 OOM 并触发重启循环）；autobuild 保持开启（Agent 编辑诊断闭环依赖）；活动会话常驻策略（会话重开 351 倍延迟收益的设计权衡）。
- 发布状态：本轮已把版本同步至 0.2.2 并用 PluginCheck/PluginPack 生成 `dist/local.code-intel-0.2.2.piplug`；生产 settings.json 的调优上一轮已立即生效，内置 jdtls 配方与 README 改动随 0.2.2 包进入安装版。
