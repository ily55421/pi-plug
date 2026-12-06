import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodeIntelError, abortError, throwIfAborted } from "./errors.mjs";
import { LspFrameDecoder, frameMessage } from "./jsonrpc.mjs";
import { expandServerArgs, minimalServerEnvironment, LIMITS } from "./config.mjs";
import { fileUri, rootUri } from "./workspace.mjs";
import { normalizeDiagnostics } from "./diagnostics.mjs";
import { terminateChildTree } from "./process-tree.mjs";
import { serverLaunch } from "./server-command.mjs";

const UTF8 = new TextDecoder("utf-8", { fatal: true });
const UTF16LE = new TextDecoder("utf-16le");
const UTF16BE = new TextDecoder("utf-16be");

/**
 * BOM 决定 UTF-16；其余输入必须是有效 UTF-8，避免替换非法字节后破坏位置。
 */
export function decodeDocument(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return UTF16LE.decode(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return UTF16BE.decode(bytes);
  try { return UTF8.decode(bytes); }
  catch {
    throw new CodeIntelError(
      "UNSUPPORTED_ENCODING",
      "This document is not valid UTF-8 or BOM-marked UTF-16 text; code_intel cannot synchronize it without corrupting positions.",
      false,
    );
  }
}

function cancellable(promise, signal) {
  throwIfAborted(signal);
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(abortError()); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** 一个客户端拥有一棵服务器进程树；请求取消不取消共享的初始化。 */
export class LspClient {
  constructor({ root, server, dataRoot = "", limits = {}, spawnImpl = spawn, terminate = terminateChildTree, readDocument = readFile }) {
    this.root = root;
    this.dataRoot = dataRoot;
    this.server = server;
    this.limits = { ...LIMITS, ...limits };
    this.spawnImpl = spawnImpl;
    this.terminate = terminate;
    this.readDocument = readDocument;
    this.lifecycleGeneration = 0;
    this.child = null;
    this.state = "stopped";
    this.capabilities = {};
    this.pending = new Map();
    this.documents = new Map();
    this.documentQueues = new Map();
    this.diagnostics = new Map();
    this.diagnosticWaiters = new Map();
    this.nextId = 1;
    this.startPromise = null;
    this.stopPromise = null;
    this.terminationPromise = null;
    this.lastErrorCode = null;
    // 任意文档的开/改/关都会推进它；服务器视图一变，旧的推送记录就不再新鲜。
    this.workspaceRevision = 0;
    this.documentUseSequence = 0;
  }

  async start(signal) {
    throwIfAborted(signal);
    if (this.stopPromise) throw new CodeIntelError("LSP_SERVER_CRASHED", "The language server is shutting down.", true);
    if (this.state === "ready") return this;
    if (!this.startPromise) {
      this.startPromise = this.#start(this.lifecycleGeneration).catch(async (error) => {
        this.lastErrorCode = error.code ?? "SERVER_START_FAILED";
        await this.#terminate();
        throw error;
      }).finally(() => { this.startPromise = null; });
    }
    return cancellable(this.startPromise, signal);
  }

  async #start(generation) {
    if (this.terminationPromise) await this.terminationPromise;
    if (generation !== this.lifecycleGeneration) throw abortError();
    this.state = "starting";
    this.decoder = new LspFrameDecoder({ maxFrameBytes: this.limits.maxFrameBytes });
    this.capabilities = {};
    this.startController = new AbortController();
    try {
      const environment = minimalServerEnvironment(this.server.environment);
      // 用同一份环境既解析脚本入口又启动进程，也避免解析与启动看到不同的 PATH。
      // 占位符先展开：入口解析与 spawn 共用同一份命令行。
      const args = expandServerArgs(this.server.args, { workspace: this.root, dataRoot: this.dataRoot });
      const launch = await serverLaunch({ ...this.server, args }, { environment });
      if (generation !== this.lifecycleGeneration) throw abortError();
      const child = this.spawnImpl(launch.command, launch.args, {
        cwd: this.root, env: environment,
        stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true,
        detached: process.platform !== "win32",
      });
      this.child = child;
      child.on("error", (error) => {
        const code = error.code === "ENOENT" ? "SERVER_NOT_FOUND" : "SERVER_START_FAILED";
        this.#closed(child, new CodeIntelError(code, `Configured ${this.server.id} executable could not be started; check plugin settings.`, true));
      });
      child.on("exit", () => this.#closed(child));
      child.stdin?.on("error", () => this.#closed(child));
      child.stdout?.on("data", (chunk) => {
        if (this.child !== child || this.state === "stopped") return;
        try { for (const message of this.decoder.push(chunk)) this.#receive(message); }
        catch {
          this.#closed(child, new CodeIntelError("LSP_FRAME_TOO_LARGE", "The language server sent an invalid or oversized LSP frame.", true));
        }
      });
      child.stderr?.on("data", () => { /* 消费 stderr，但不向 Agent 转发服务器文本。 */ });
      this.state = "initializing";
      const result = await this.request("initialize", {
        processId: process.pid, rootUri: rootUri(this.root),
        workspaceFolders: [{ uri: rootUri(this.root), name: "workspace" }],
        capabilities: {
          general: { positionEncodings: ["utf-16"] },
          textDocument: {
            synchronization: { didSave: false, willSave: false },
            publishDiagnostics: { relatedInformation: false, versionSupport: true },
            hover: { contentFormat: ["plaintext", "markdown"] },
            definition: { linkSupport: true }, references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true }, diagnostic: {},
          },
          // 不声明 workspaceFolders：每个客户端只有一个固定根，也从不发送
          // workspace/didChangeWorkspaceFolders；而 Pyright 1.1.408 收到该声明后会在
          // initialized 之后停止应答任何请求。服务器仍可主动请求目录，客户端照常应答。
          workspace: { symbol: {}, applyEdit: false, configuration: true },
        },
        initializationOptions: this.server.initializationOptions,
        clientInfo: { name: "local.code-intel", version: "0.2.1" },
      }, this.startController.signal, this.limits.startupTimeoutMs);
      this.capabilities = result?.capabilities && typeof result.capabilities === "object" ? result.capabilities : {};
      if (this.capabilities.positionEncoding && this.capabilities.positionEncoding !== "utf-16") {
        throw new CodeIntelError("LSP_METHOD_UNSUPPORTED", "Only UTF-16 language-server positions are supported.");
      }
      this.notify("initialized", {});
      this.state = "ready";
      this.lastErrorCode = null;
      return this;
    } catch (error) {
      if (error.code === "LSP_REQUEST_TIMEOUT") throw new CodeIntelError("SERVER_START_TIMEOUT", "The language server did not initialize within the configured limit.", true);
      if (error instanceof CodeIntelError) throw error;
      throw new CodeIntelError("SERVER_START_FAILED", `The ${this.server.id} language server could not be started.`, true);
    }
  }

  #receive(message) {
    if (message.id !== undefined && ("result" in message || "error" in message)) {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));
      pending.cleanup();
      if (message.error) pending.reject(new CodeIntelError("LSP_REQUEST_FAILED", `The language server rejected ${pending.method} (JSON-RPC ${Number(message.error.code) || "unknown"}).`, true));
      else pending.resolve(message.result);
      return;
    }
    if (message.id !== undefined && typeof message.method === "string") {
      if (message.method === "workspace/configuration") {
        // 回 {} 而不是 null：pyright 1.1.408 在部分环境收到 null 后会停在解释器
        // 发现阶段并不再应答任何请求（实测同一工作区回 {} 正常返回）。{} 是合法的
        // “空设置”值，其它服务器同样接受。
        this.send({ jsonrpc: "2.0", id: message.id, result: (message.params?.items ?? []).slice(0, 100).map(() => ({})) });
      } else if (message.method === "workspace/workspaceFolders") {
        this.send({ jsonrpc: "2.0", id: message.id, result: [{ uri: rootUri(this.root), name: "workspace" }] });
      } else if (message.method === "window/workDoneProgress/create" || message.method === "window/showMessageRequest") {
        // 纯 UI 请求：成功应答但不显示任何东西，避免服务器把 "能力缺失" 记进日志。
        this.send({ jsonrpc: "2.0", id: message.id, result: null });
      } else {
        // client/registerCapability 故意报错：本客户端从不发送 didChangeWatchedFiles，
        // 谎报注册成功会让服务器以为文件变更会被推送，从而停止自行监视。
        this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not supported by local.code-intel" } });
      }
      return;
    }
    if (message.method === "textDocument/publishDiagnostics") {
      const reportedUri = message.params?.uri;
      const uri = this.#documentUri(reportedUri);
      const document = this.documents.get(uri);
      if (!document) return;
      const version = message.params?.version;
      if (version !== undefined && (!Number.isSafeInteger(version) || version !== document.version)) return;
      // 无版本推送可能分多次到达（先语法后语义），不能按“已新鲜”丢弃后续结果。
      const record = {
        items: normalizeDiagnostics(message.params?.diagnostics, this.limits.maxDiagnosticsPerFile),
        version, syncCount: document.syncCount, revision: this.workspaceRevision, receivedAt: Date.now(),
      };
      this.diagnostics.set(uri, record);
      for (const waiter of [...(this.diagnosticWaiters.get(uri) ?? [])]) waiter(record);
    }
  }

  #documentUri(uri) {
    if (this.documents.has(uri)) return uri;
    try {
      const key = (value) => {
        const file = path.normalize(fileURLToPath(value));
        return process.platform === "win32" ? file.toLowerCase() : file;
      };
      const target = key(uri);
      return [...this.documents.keys()].find((candidate) => key(candidate) === target);
    } catch { return undefined; }
  }

  #rejectPending(error) {
    for (const pending of this.pending.values()) { pending.cleanup(); pending.reject(error); }
    this.pending.clear();
    for (const waiters of this.diagnosticWaiters.values()) for (const waiter of [...waiters]) waiter(null);
    this.diagnosticWaiters.clear();
  }

  #closed(child, error = new CodeIntelError("LSP_SERVER_CRASHED", "The language server exited unexpectedly.", true)) {
    if (this.child !== child || this.state === "stopping" || this.state === "stopped") return;
    this.lastErrorCode = error.code;
    this.state = "stopped";
    this.#rejectPending(error);
    this.documents.clear();
    this.diagnostics.clear();
    // POSIX 进程组也可能在父进程退出后仍有后代存活。
    void this.#terminate();
  }

  send(message) {
    if (!this.child?.stdin?.writable || this.state === "stopped") throw new CodeIntelError("LSP_SERVER_CRASHED", "The language server is not running.", true);
    if (this.child.stdin.writableLength > this.limits.maxFrameBytes) throw new CodeIntelError("LSP_OUTPUT_TRUNCATED", "The language-server transport is backlogged; retry later.", true);
    this.child.stdin.write(frameMessage(message));
  }

  notify(method, params) { this.send({ jsonrpc: "2.0", method, params }); }

  request(method, params, signal, timeoutMs = this.limits.requestTimeoutMs) {
    throwIfAborted(signal);
    if (this.pending.size >= 64) return Promise.reject(new CodeIntelError("LSP_OUTPUT_TRUNCATED", "Too many pending language-server requests.", true));
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const finish = (error) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        try { this.notify("$/cancelRequest", { id }); } catch { /* 服务器可能已退出。 */ }
        reject(error);
      };
      const abort = () => finish(abortError());
      const timer = setTimeout(() => finish(new CodeIntelError("LSP_REQUEST_TIMEOUT", `The ${method} request exceeded its time limit.`, true)), timeoutMs);
      timer.unref?.();
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
      this.pending.set(id, { method, resolve, reject, cleanup });
      signal?.addEventListener("abort", abort, { once: true });
      try { this.send({ jsonrpc: "2.0", id, method, params }); }
      catch (error) { this.pending.delete(id); cleanup(); reject(error); }
    });
  }

  async syncDocument(filePath, signal, { touch = true } = {}) {
    const previous = this.documentQueues.get(filePath) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.#syncDocument(filePath, signal, touch));
    this.documentQueues.set(filePath, next);
    const cleanup = () => { if (this.documentQueues.get(filePath) === next) this.documentQueues.delete(filePath); };
    void next.then(cleanup, cleanup);
    return cancellable(next, signal);
  }

  async #syncDocument(filePath, signal, touch) {
    throwIfAborted(signal);
    const info = await stat(filePath);
    if (!info.isFile()) throw new CodeIntelError("INVALID_ARGUMENT", "The requested document is not a regular file.");
    if (info.size > this.limits.maxDocumentBytes) throw new CodeIntelError("INVALID_ARGUMENT", "The document exceeds the LSP synchronization size limit.");
    const bytes = await this.readDocument(filePath);
    if (bytes.length > this.limits.maxDocumentBytes) throw new CodeIntelError("INVALID_ARGUMENT", "The document exceeds the LSP synchronization size limit.");
    const text = decodeDocument(bytes);
    throwIfAborted(signal);
    const uri = fileUri(filePath);
    const previous = this.documents.get(uri);
    const disk = { diskSize: info.size, diskMtimeMs: info.mtimeMs, lastUsedAt: touch ? ++this.documentUseSequence : previous?.lastUsedAt ?? 0 };
    if (previous?.text === text) return Object.assign(previous, disk);
    // 淘汰与插入之间不能 await，否则不同文件的并发打开会同时占用最后一个空位。
    if (!previous) this.#evictForCapacity();
    const languageId = this.server.id === "typescript"
      ? ({ ".js": "javascript", ".jsx": "javascriptreact", ".tsx": "typescriptreact" }[path.extname(filePath).toLowerCase()] ?? "typescript")
      : this.server.languageId;
    const document = { uri, text, version: (previous?.version ?? 0) + 1, syncCount: (previous?.syncCount ?? 0) + 1, languageId, ...disk };
    const sync = this.capabilities.textDocumentSync;
    const kind = typeof sync === "number" ? sync : sync?.change;
    if (!previous) this.notify("textDocument/didOpen", { textDocument: { uri, languageId, version: document.version, text } });
    else if (kind === 0) throw new CodeIntelError("LSP_METHOD_UNSUPPORTED", "The server does not accept document changes.");
    else this.notify("textDocument/didChange", { textDocument: { uri, version: document.version }, contentChanges: [{ text }] });
    this.workspaceRevision += 1;
    this.documents.set(uri, document);
    return document;
  }

  /** 配额满时按最久未用淘汰，而不是让所有新文件失败。 */
  #evictForCapacity() {
    const limit = this.limits.maxOpenDocumentsPerWorkspace;
    if (!(limit > 0)) throw new CodeIntelError("LSP_DOCUMENT_LIMIT", "maxOpenDocumentsPerWorkspace is not a positive number; no document can be opened.");
    while (this.documents.size >= limit) {
      const oldest = [...this.documents.entries()].sort((a, b) => (a[1].lastUsedAt ?? 0) - (b[1].lastUsedAt ?? 0))[0];
      if (!oldest) return;
      this.#closeDocument(oldest[0]);
    }
  }

  #closeDocument(uri) {
    if (!this.documents.delete(uri)) return;
    this.diagnostics.delete(uri);
    this.workspaceRevision += 1;
    try { this.notify("textDocument/didClose", { textDocument: { uri } }); } catch { /* 服务器可能已退出。 */ }
  }

  /**
   * 把已打开文档的服务器视图与磁盘对齐。没有这一步，经 Bash/git/外部编辑器
   * 修改的依赖文件会一直以旧文本留在服务器里，查询结果陈旧却被判为新鲜。
   */
  async refreshOpenDocuments(signal) {
    let changed = false;
    for (const uri of [...this.documents.keys()]) {
      throwIfAborted(signal);
      const document = this.documents.get(uri);
      if (!document) continue;
      const filePath = fileURLToPath(uri);
      let info;
      try { info = await stat(filePath); }
      catch { this.#closeDocument(uri); changed = true; continue; }
      if (!info.isFile()) { this.#closeDocument(uri); changed = true; continue; }
      if (info.size === document.diskSize && info.mtimeMs === document.diskMtimeMs) continue;
      await this.syncDocument(filePath, signal, { touch: false });
      changed = true;
    }
    return changed;
  }

  /** 同步目标文档、对齐其余已打开文档，再取回目标文档的最新记录。 */
  async prepareDocument(filePath, signal) {
    await this.syncDocument(filePath, signal);
    await this.refreshOpenDocuments(signal);
    const document = this.documents.get(fileUri(filePath));
    if (!document) return this.syncDocument(filePath, signal);
    document.lastUsedAt = ++this.documentUseSequence;
    return document;
  }

  #isFresh(record, document) {
    if (!record) return false;
    const current = this.documents.get(document.uri);
    // 调用方持有的快照必须仍是服务器视图里的当前版本与当前同步次数。
    if (!current || current.version !== document.version || current.syncCount !== document.syncCount) return false;
    if (record.revision !== this.workspaceRevision) return false;
    // 服务器不带 version 时（jdtls 等）无法用版本号比对，改为要求推送发生在该文档
    // 最近一次同步之后：早于最新同步的推送一律按过期处理，旧结果不会冒充新鲜结果。
    return record.version === undefined ? record.syncCount === current.syncCount : record.version === document.version;
  }

  async diagnosticsFor(document, { waitMs = 0, signal } = {}) {
    throwIfAborted(signal);
    const { uri } = document;
    const cached = this.diagnostics.get(uri);
    // 响应返回时可能已有其他查询同步了依赖；不能把旧响应标为新的 revision。
    const revision = this.workspaceRevision;
    const result = (record) => ({ items: record?.items ?? [], fresh: this.#isFresh(record, document), updatedAt: record?.receivedAt ?? null });
    const tsCommand = this.server.id === "typescript" && this.capabilities.executeCommandProvider?.commands?.includes("typescript.tsserverRequest");
    if (tsCommand && waitMs > 0) {
      const reports = await Promise.all(["syntacticDiagnosticsSync", "semanticDiagnosticsSync"].map((command) => this.request("workspace/executeCommand", {
        command: "typescript.tsserverRequest",
        arguments: [command, { file: uri, includeLinePosition: true }, { executionTarget: 0, expectsResult: true }],
      }, signal, waitMs)));
      if (reports.some((report) => report?.success === false || !Array.isArray(report?.body))) {
        throw new CodeIntelError("LSP_REQUEST_FAILED", "TypeScript did not return a complete diagnostic response.", true);
      }
      const raw = reports.flatMap((report) => Array.isArray(report?.body) ? report.body : []);
      const diagnostics = raw.map((item) => {
        const start = item.startLocation ?? item.start;
        const end = item.endLocation ?? item.end;
        return {
          severity: ({ error: 1, warning: 2, suggestion: 4, message: 3 })[item.category] ?? 1,
          source: "typescript", code: item.code, message: item.text ?? item.message,
          range: typeof start === "object" && typeof end === "object" ? {
            start: { line: start.line - 1, character: start.offset - 1 },
            end: { line: end.line - 1, character: end.offset - 1 },
          } : undefined,
        };
      });
      const record = { items: normalizeDiagnostics(diagnostics, this.limits.maxDiagnosticsPerFile), version: document.version, syncCount: document.syncCount, revision, receivedAt: Date.now() };
      if (this.#isFresh(record, document)) this.diagnostics.set(uri, record);
      return result(record);
    }
    if (this.capabilities.diagnosticProvider && waitMs > 0) {
      const report = await this.request("textDocument/diagnostic", {
        textDocument: { uri }, identifier: this.capabilities.diagnosticProvider.identifier,
      }, signal, waitMs);
      if (report?.kind !== "full" || !Array.isArray(report.items)) return result(cached);
      const record = { items: normalizeDiagnostics(report.items, this.limits.maxDiagnosticsPerFile), version: document.version, syncCount: document.syncCount, revision, receivedAt: Date.now() };
      if (this.#isFresh(record, document)) this.diagnostics.set(uri, record);
      return result(record);
    }
    if (this.#isFresh(cached, document)) return result(cached);
    if (waitMs <= 0) return result(cached);
    return new Promise((resolve, reject) => {
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        const waiters = this.diagnosticWaiters.get(uri);
        waiters?.delete(receive);
        if (!waiters?.size) this.diagnosticWaiters.delete(uri);
      };
      const receive = (record) => {
        if (record && !this.#isFresh(record, document)) return;
        cleanup(); resolve(result(record));
      };
      const abort = () => { cleanup(); reject(abortError()); };
      const waiters = this.diagnosticWaiters.get(uri) ?? new Set();
      waiters.add(receive);
      this.diagnosticWaiters.set(uri, waiters);
      timer = setTimeout(() => { cleanup(); resolve(result(this.diagnostics.get(uri))); }, waitMs);
      timer.unref?.();
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  capability(name) { return this.capabilities[name]; }

  async stop() {
    if (!this.stopPromise) {
      this.lifecycleGeneration++;
      this.stopPromise = this.#stop().finally(() => { this.stopPromise = null; });
    }
    return this.stopPromise;
  }

  async #stop() {
    this.startController?.abort();
    if (this.state === "ready") {
      try {
        await this.request("shutdown", null, undefined, Math.min(500, this.limits.requestTimeoutMs));
        // 规范要求 shutdown 之后发 exit，服务器才有机会落盘缓存并正常退出。
        this.notify("exit", undefined);
      } catch { /* 继续强制清理整棵进程树。 */ }
    }
    await this.#terminate();
    if (this.startPromise) await this.startPromise.catch(() => {});
    await this.#terminate();
  }

  async #terminate() {
    if (this.terminationPromise) return this.terminationPromise;
    this.state = "stopping";
    this.#rejectPending(new CodeIntelError("LSP_SERVER_CRASHED", "The language server was stopped.", true));
    const child = this.child;
    this.terminationPromise = (async () => {
      if (child) await this.terminate(child, { timeoutMs: 1000 });
      if (this.child === child) this.child = null;
      this.state = "stopped";
      this.documents.clear();
      this.diagnostics.clear();
    })().finally(() => { this.terminationPromise = null; });
    return this.terminationPromise;
  }

  status() {
    return {
      id: this.server.id, state: this.state, lastErrorCode: this.lastErrorCode,
      pid: this.child?.pid ?? null, openDocuments: this.documents.size, pendingRequests: this.pending.size,
      capabilities: this.state === "ready" ? Object.fromEntries(["hoverProvider", "definitionProvider", "referencesProvider", "documentSymbolProvider", "workspaceSymbolProvider", "diagnosticProvider"].map((key) => [key, Boolean(this.capabilities[key])])) : undefined,
    };
  }
}
