import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import os from "node:os";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface RemoteModelInfo {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
}

export interface RemoteImage {
  data: string;      // base64（无 data: 前缀）
  mimeType: string;
}

export interface RemoteContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface ServerCallbacks {
  onUserMessage: (text: string, images?: RemoteImage[]) => void | Promise<void>;
  onAbort: () => void | Promise<void>;
  onSwitchModel: (provider: string, modelId: string) => Promise<{ ok: boolean; error?: string }>;
  onSwitchThinkingLevel?: (level: string) => Promise<{ ok: boolean; error?: string }>;
  onCompact?: () => Promise<{ ok: boolean; error?: string }>;
  onNavigateTree?: (entryId: string) => Promise<{ ok: boolean; error?: string; switching?: boolean }>;
  onNewSession?: () => Promise<{ ok: boolean; error?: string; switching?: boolean }>;
  getTree?: () => any[];
  /** 可选：渲染 /connect 连接页（二维码 + 地址），需要带正确 token 才能访问 */
  renderConnectPage?: () => string;
  getInitialState: () => {
    model?: string;
    isIdle: boolean;
    history: any[];
    sessionFile?: string;
    sessionName?: string;
    models?: RemoteModelInfo[];
    modelReasoning?: boolean;
    thinkingLevel?: string;
    contextUsage?: RemoteContextUsage;
    sessionCost?: number;
    publicUrl?: string;
    /** 宿主能力开关；缺省表示全部支持（pi CLI 行为），false 表示前端隐藏对应入口 */
    capabilities?: Record<string, boolean>;
    /** 首次连接时在手机端显示的一条系统提示 */
    notice?: string;
  };
}

export interface AnywhereServer {
  port: number;
  token: string;
  localUrl: string;
  lanUrl: string | null;
  /** 实际监听地址：默认 0.0.0.0，仅本机模式为 127.0.0.1 */
  bindHost: string;
  broadcast: (data: any) => void;
  /** 当前已连接的手机端数量 */
  clientCount: () => number;
  close: () => Promise<void>;
}

export interface ServerOptions {
  /** 监听地址；只允许本机访问时传 "127.0.0.1" */
  bindHost?: string;
}

export function getLanIp(): string | null {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const iface = interfaces[name];
    if (!iface) continue;
    for (const info of iface) {
      if (info.family === "IPv4" && !info.internal &&
        (info.address.startsWith("192.168.") ||
          info.address.startsWith("10.") ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(info.address))) {
        return info.address;
      }
    }
  }
  return null;
}

export function startServer(port: number = 0, token: string, callbacks: ServerCallbacks, options: ServerOptions = {}): Promise<AnywhereServer> {
  return new Promise((resolve, reject) => {
    // 静态资源根目录：兼容 dev (src/public) 与 build (dist/public)
    let publicDir = path.join(__dirname, "public");
    if (!fs.existsSync(publicDir)) {
      publicDir = path.join(__dirname, "../src/public");
    }

    const server = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const reqPath = parsedUrl.pathname;

      // 仅允许带 token 访问或静态前端页面
      const reqToken = parsedUrl.searchParams.get("token");

      // 连接页（二维码 + 地址）：页面含 token，必须带正确 token 才返回
      if (reqPath === "/connect" && callbacks.renderConnectPage) {
        if (reqToken !== token) {
          res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Unauthorized");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(callbacks.renderConnectPage());
        return;
      }

      if (reqPath === "/" || reqPath === "/index.html") {
        const filePath = path.join(publicDir, "index.html");
        if (fs.existsSync(filePath)) {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
          });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      }

      // 静态资源兜底
      const safePath = path.normalize(reqPath).replace(/^(\.\.[\/\\])+/, "");
      const filePath = path.join(publicDir, safePath);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath);
        const mimeTypes: Record<string, string> = {
          ".html": "text/html",
          ".js": "application/javascript",
          ".css": "text/css",
          ".json": "application/json",
          ".png": "image/png",
          ".svg": "image/svg+xml",
        };
        res.writeHead(200, { "Content-Type": mimeTypes[ext] || "application/octet-stream" });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
    });

    const wss = new WebSocketServer({ noServer: true });
    const clients = new Set<WebSocket>();

    server.on("upgrade", (req, socket, head) => {
      const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const reqToken = parsedUrl.searchParams.get("token");

      if (reqToken !== token) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });

    wss.on("connection", (ws: WebSocket) => {
      clients.add(ws);

      // 发送首屏初始化状态
      try {
        const initState = callbacks.getInitialState();
        ws.send(JSON.stringify({
          type: "init",
          ...initState,
        }));
      } catch (err) {
        console.error("[pi-anywhere] Error sending init state:", err);
      }

      ws.on("message", async (data: Buffer | string) => {
        try {
          const payload = JSON.parse(data.toString());
          if (payload.type === "send_message" && typeof payload.text === "string") {
            // 可选附带图片：[{data: base64, mimeType}]
            const images: RemoteImage[] = Array.isArray(payload.images)
              ? payload.images
                  .filter((img: any) => img && typeof img.data === "string" && typeof img.mimeType === "string")
                  .slice(0, 4)
              : [];
            await callbacks.onUserMessage(payload.text, images.length > 0 ? images : undefined);
          } else if (payload.type === "abort") {
            await callbacks.onAbort();
          } else if (payload.type === "switch_model" && typeof payload.provider === "string" && typeof payload.modelId === "string") {
            // 仅允许空闲时切换，避免流式过程中产生竞态
            const result = await callbacks.onSwitchModel(payload.provider, payload.modelId);
            ws.send(JSON.stringify({
              type: "model_switch_result",
              provider: payload.provider,
              modelId: payload.modelId,
              ...result,
            }));
          } else if (payload.type === "switch_thinking_level" && typeof payload.level === "string") {
            const result = await callbacks.onSwitchThinkingLevel?.(payload.level)
              ?? { ok: false, error: "当前 pi 版本不支持 thinking level 切换" };
            ws.send(JSON.stringify({ type: "thinking_level_switch_result", level: payload.level, ...result }));
          } else if (payload.type === "compact") {
            const result = await callbacks.onCompact?.() ?? { ok: false, error: "不支持" };
            ws.send(JSON.stringify({ type: "compact_result", ...result }));
          } else if (payload.type === "get_tree") {
            // 分页：默认取最后一页（最新记录），offset 向前回溯更早记录
            const full = callbacks.getTree?.() ?? [];
            const PAGE = 100;
            let offset: number;
            if (payload.offset === undefined || payload.offset === null || payload.offset === "") {
              offset = Math.max(0, full.length - PAGE);
            } else {
              offset = Math.max(0, Math.min(Number(payload.offset) || 0, Math.max(0, full.length - 1)));
            }
            ws.send(JSON.stringify({
              type: "tree",
              nodes: full.slice(offset, offset + PAGE),
              offset,
              total: full.length,
              hasMore: offset > 0,
              prevOffset: Math.max(0, offset - PAGE),
            }));
          } else if (payload.type === "navigate_tree" && typeof payload.entryId === "string") {
            const result = await callbacks.onNavigateTree?.(payload.entryId)
              ?? { ok: false, error: "不支持" };
            ws.send(JSON.stringify({ type: "navigate_tree_result", entryId: payload.entryId, ...result }));
          } else if (payload.type === "new_session") {
            const result = await callbacks.onNewSession?.() ?? { ok: false, error: "不支持" };
            ws.send(JSON.stringify({ type: "new_session_result", ...result }));
          } else if (payload.type === "ping") {
            ws.send(JSON.stringify({ type: "pong" }));
          }
        } catch (e) {
          console.error("[pi-anywhere] Malformed client message:", e);
        }
      });

      ws.on("close", () => {
        clients.delete(ws);
      });

      ws.on("error", () => {
        clients.delete(ws);
      });
    });

    const bindHost = options.bindHost === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0";
    server.listen(port, bindHost, () => {
      const actualPort = (server.address() as any).port;
      const lanIp = bindHost === "0.0.0.0" ? getLanIp() : null;
      const localUrl = `http://127.0.0.1:${actualPort}/?token=${token}`;
      const lanUrl = lanIp ? `http://${lanIp}:${actualPort}/?token=${token}` : null;

      const broadcast = (data: any) => {
        const msg = JSON.stringify(data);
        for (const ws of clients) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(msg);
          }
        }
      };

      const close = async () => {
        for (const ws of clients) {
          try {
            ws.close();
          } catch {}
        }
        clients.clear();
        await new Promise<void>((r) => server.close(() => r()));
      };

      resolve({
        port: actualPort,
        token,
        localUrl,
        lanUrl,
        bindHost,
        broadcast,
        clientCount: () => [...clients].filter((ws) => ws.readyState === WebSocket.OPEN).length,
        close,
      });
    });

    server.on("error", reject);
  });
}
