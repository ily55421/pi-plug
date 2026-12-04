# pi-anywhere · PI-Desktop 版

把 pi-anywhere 作为 PI-Desktop 插件使用：右侧面板管理手机局域网远程访问，手机浏览器查看并操作当前 PI-Desktop 会话。

插件 id `local.pi-anywhere`，版本 0.8.0。

## 组成

| 部分 | 运行位置 | 职责 |
|---|---|---|
| `renderer/index.html` + `panel.js`/`panel.css` | 沙箱渲染进程（右侧停靠视图） | 状态、二维码、启停按钮、可视化配置 |
| `main.cjs` | 插件进程 | 读写设置、调宿主能力（打开浏览器 / 剪贴板）、转发面板请求 |
| `dist-desktop/index.mjs` | Agent sidecar（`contributes.agentExtensions`） | 真正的 HTTP + WebSocket 服务、`/anywhere` 命令 |

扩展与面板之间没有共享内存，也没有可用总线，因此用插件私有数据目录里的两个 JSON 文件通信：

- `panel-state.json`：扩展写（运行状态、地址、二维码 SVG、绑定会话、连接数），面板轮询读。
- `panel-control.json`：面板写（`start` / `stop` / `restart`），扩展每 1.2 秒轮询执行。

两个文件都按「临时文件 + rename」原子写入；控制请求带 30 秒有效期，插件重启后不会补放过期请求。

## 安装

1. 构建（改了 `desktop/`、`src/` 后需要重新执行）：

   ```powershell
   npm ci --ignore-scripts
   npm run build:desktop
   ```

2. 二选一：
   - 开发插件：PI-Desktop → 插件 → 添加本地插件，选择本目录。
   - 安装包：`dist/local.pi-anywhere-<version>.piplug`。

3. 安装时确认权限：
   - `agent.extension`（高风险）：扩展在 Agent sidecar 内运行，不受插件沙箱保护。
   - `ui.view`：右侧面板视图。
   - `shell.openExternal`、`clipboard.write`：仅在你点击对应按钮时使用。

## 使用

打开右侧面板里的「手机远程」视图（也可用命令面板的「Pi Anywhere：打开手机远程面板」）。

- **状态卡**：运行状态、已连接设备数、二维码、手机访问地址、监听地址、绑定会话、模型、更新时间。
- **按钮**：启动 / 停止 / 重启 / 打开二维码页 / 复制手机地址。
- **配置**（保存后写进插件设置，下次启动生效）：
  - 监听端口：0 表示随机，固定端口便于手机收藏和配置防火墙。
  - 允许局域网访问：关闭后只监听 127.0.0.1，手机连不上（仅本机调试用）。
  - 打开会话时自动启动：会话加载插件即启动并绑定，无需输入命令。
  - 端口或监听范围改动后如果服务正在运行，面板会提示需要「重启」。
- 面板每 2 秒刷新一次；页面不可见时暂停轮询。

也可以在对话框手动控制：

```text
/anywhere          # 启动并绑定当前会话
/anywhere status   # 显示地址
/anywhere restart  # 重启（换新 token）
/anywhere stop     # 停止
```

服务绑定到启动它的会话。在另一个会话执行 `/anywhere` 或在面板点启动时，会换绑到当前会话，端口和 token 保持不变，手机端自动刷新。

先在 PI-Desktop 里对话一次：扩展在会话开始后才会加载，没加载时面板会显示「扩展未加载」并给出提示。

## 与 pi CLI 版的差异

PI-Desktop 的 ExtensionAPI 适配层（`docs/spec/07-plugins/16-trusted-extensions.md` §5、§6）不提供部分 CLI 能力，手机端会隐藏这些入口，并在首次连接时显示一条说明。

| 功能 | PI-Desktop 版 | 原因 |
|---|---|---|
| 实时同步回复、工具调用、状态 | 支持 | |
| 手机发消息、⏹ 中止 | 支持 | 消息进入宿主队列，思考中会排队 |
| 上下文用量条、一键压缩 | 支持 | 压缩在下一轮对话开始前执行 |
| 历史回放 | 部分支持 | `sessionManager` 读接口为空，历史取自每轮请求前的 `context` 事件。插件启动后、电脑端开始新一轮对话前，手机端只能看到启动之后的消息 |
| 切换模型、思考等级 | 不支持 | `modelRegistry` 只暴露当前模型；会话配置会覆盖思考等级 |
| 发送图片 | 不支持 | `sendUserMessage` 只转发文本 |
| 会话树、新会话 | 不支持 | `navigateTree` 不可用 |
| 斜杠命令 | 不支持 | 手机消息按普通文本进入队列 |
| Cloudflare 公网隧道 | 未包含 | 只做局域网 |
| 会话名同步 | 不支持 | 宿主只在扩展自己改名时发事件 |

## 安全

- 服务默认监听 `0.0.0.0`，所有请求由 URL 中随机的 24 位十六进制 token 校验：`/connect` 页面与 WebSocket 都会校验；静态页本身不含会话数据。
- 同一网络里拿到该 URL 的人可以读取绑定会话并发消息。不用时请停止服务。
- 局域网走明文 HTTP，不要在不可信网络（公共 Wi-Fi）上使用。
- 二维码 SVG 由扩展生成，面板插入前会做白名单校验（根节点必须是 `svg`，拒绝脚本、事件属性与外部引用）。
- 手机端页面从 `cdn.jsdelivr.net` 加载 Markdown 渲染库（与 CLI 版相同）；手机离线时退回纯文本显示。

## 开发

```powershell
npm run build:desktop                                    # 类型检查 + 打包扩展
npm i --no-save jiti@2.7.0                               # 测试用的宿主同款 loader
npm run test:desktop                                     # 扩展集成测试（10 项）
node --test tests/panel.test.mjs                         # 面板链路测试（6 项）
```

文件分工：

- `desktop/index.ts`：PI-Desktop 扩展入口（会话绑定、事件转发、历史快照、`/anywhere` 命令、二维码、面板状态与控制轮询）。
- `desktop/panel-state.ts`：`panel-state.json` / `panel-control.json` 的读写与校验。
- `desktop/settings.ts`：读插件设置（端口、局域网开关、自动启动）。
- `desktop/qr.ts`：二维码 SVG，复用 `qrcode-terminal` 自带的 QRCode 实现。
- `main.cjs`：插件进程侧面板通道（`anywhere.snapshot` / `anywhere.save` / `anywhere.control` / `anywhere.openConnectPage` / `anywhere.copyPhoneUrl`）与命令注册。
- `renderer/`：右侧视图页面、样式与交互。
- `src/server.ts`、`src/session-sync.ts`、`src/public/index.html`：与 CLI 版共用。新增的 `bindHost`、`clientCount`、`capabilities`、`notice`、`/connect` 都是可选或向后兼容的，CLI 版行为不变。
- `scripts/build-desktop.mjs`：用 esbuild 把入口和 `ws` 打成单文件，插件包不携带 `node_modules`。
