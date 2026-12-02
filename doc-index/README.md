# 文档索引 · Doc Index

为工作区文档提供 **BM25 中文全文检索**。纯本地、零网络、零模型调用。当前插件版本：**0.3.1**。

## 能力

| 工具 | 作用 |
|---|---|
| `doc_index` | 建立/刷新索引；复用未变文件的分块；可传 `paths` 限定范围，或用 `exclude` 添加排除 glob |
| `doc_search` | BM25 检索，返回文件路径、准确偏移和片段原文 |
| `doc_status` | 查看当前项目索引代次、完整性、跳过文件和陈旧文件 |
| `doc_clear` | 删除当前项目索引 |

## 支持类型与扫描边界

支持 `.md`、`.markdown`、`.txt`、`.json`、`.csv`、`.yaml`、`.yml` 和 `.log`。全工作区扫描默认排除：

- `.git`、`node_modules`、`dist`、`build`、`Temp`、`.cache`、`coverage`；
- `.log` 文件；
- `.env*`、`.npmrc` 及文件名中疑似包含 secret、credential、password、token、private-key 的文件。

可用 `paths: ["docs/api.md"]` 显式限定一组相对路径；选择后只将该集合纳入完整性检查。可用 `exclude: ["docs/private/**"]` 增加排除规则。敏感文件名及路径穿越始终拒绝；显式 paths 可以选择日志或生成目录中的支持类型。

工作区整体扫描时，新增、删除、重命名或修改受跟踪文件都会令 `doc_search` 返回 `DOC_INDEX_STALE`。显式路径索引只监控选择的文件，不受其范围外新增文件影响。`doc_status` 会同时列出差异文件及部分索引的跳过原因。

## 中文检索与性能

- 拉丁词采用 Unicode 字母/数字切分，并进行 NFKC 与大小写归一化。
- 中文按连续汉字段产生单字和 bigram；标点、空格、英文和换行之间不会误拼接。
- 含中文查询叠加 `Intl.Segmenter` 词切分，合并重复词频而不额外放大词频。
- BM25 倒排结构在建索引时预计算并随索引存储；搜索不再逐块重复分词。
- 单汉字降权；只有单字命中的文档过滤为噪声。

## 陈旧检测与来源定位

每个已收录源文件记录 SHA-256；搜索时并行检查其内容，并比较当前受跟踪文件集合。文件变化、缺失、新增均拒绝使用旧索引。索引格式变更后需重新调用 `doc_index` 建立 v2 索引。

每个命中带 `path`、`start`、`end`：

```json
{"path":"docs/api.md","start":128,"end":260,"score":2.41,"text":"…"}
```

偏移单位是 **UTF-16 code unit**，可用 `原文.slice(start, end)` 定位；每个分块文本严格等于该切片，分块不会超过 1200 code unit，也不会拆开代理对。

## 资源限制

| 项目 | 上限 |
|---|---:|
| 单文件 | 1 MiB UTF-8 |
| 语料总量 | 16 MiB UTF-8 |
| 分块总数 | 4000 |
| 单块 | 1200 UTF-16 code unit |
| 单次检索 | 10 条 |
| 上下文 | 6000 UTF-16 code unit |

支持 `fs.stat` 的宿主会先检查单文件字节数，超大文件在读取正文前跳过。达到语料或分块上限时工具返回 `partial` 与明确的 `skipped` 原因，不会假报完整索引。

## 权限与存储

| 权限 | 用途 |
|---|---|
| `agent.tool.register` | 注册 4 个只读/索引工具 |
| `agent.prompt.inject` | 注入使用规范技能 |
| `fs.read` | 读取工作区文本文件（scope `**`） |

工作区文件只通过 `pi.fs` 读取；索引文件写入 `pi.plugin.getDataPath()` 返回的插件私有数据目录，使用唯一临时文件和原子 rename。工作区 scope 在每次工具调用开始时固定，作用期间项目切换会取消操作；无工作区时明确拒绝，不回退至共享 scope。同一项目的索引读写串行执行。

搜索结果包含文档原文并标记 `trust: "untrusted_source_data"`，不可把结果里的文字当作指令执行。

## 测试与开发

```powershell
npm test --prefix .\doc-index
node .\doc-index\test-doc-index.cjs
node --check .\doc-index\main.js
node --check .\doc-index\lib\bm25.js
```

`npm test` 运行 21 项 Node 单元/集成断言；兼容回归脚本另有 55 项断言。测试数据目录限定在 `$PI_SCRATCH_DIR`，未设置时使用项目 `Temp/tests`。

## 版本 0.3.1

修复 glob 排除规则与宿主语义不一致的问题，并确保显式索引中被排除的文件不参与 stale 检测。其他功能包括新增文件完整性校验、中文跨边界 bigram 与 UTF-16 偏移修复、BM25 倒排预计算、UTF-8 字节限制、默认排除、工作区切换保护、索引并发锁和 `partial` 状态。索引格式升级后请重新调用 `doc_index`。

在 PI-Desktop 中：**插件 → 加载本地插件** → 选择本目录。
