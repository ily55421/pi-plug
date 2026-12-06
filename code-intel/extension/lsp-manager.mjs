import { CodeIntelError, throwIfAborted } from "./errors.mjs";
import { canonicalRoot, workspaceFile } from "./workspace.mjs";
import { serverRegistry, findServer, LIMITS } from "./config.mjs";
import { LspClient } from "./lsp-client.mjs";

/** 同一 sidecar 内共享管理器；所有状态按规范化工作区根隔离。 */
export class LspManager {
  constructor({ settingsProvider, limits = {}, clientFactory } = {}) {
    this.settingsProvider = settingsProvider;
    this.limits = { ...LIMITS, ...limits };
    this.clientFactory = clientFactory ?? ((options) => new LspClient({ ...options, limits: this.limits }));
    this.workspaces = new Map();
    this.retainedSessions = new Map();
    this.retainedRoots = new Map();
    this.sessionAbortControllers = new Map();
    this.idleTimers = new Map();
    this.idleEnforcementPromise = null;
  }

  settings() { return this.settingsProvider(); }
  registry() { return serverRegistry(this.settings().serversJson); }

  async #retainRoot(sessionId, cwd) {
    const existing = this.retainedSessions.get(sessionId);
    if (existing) return existing;
    const canonical = await canonicalRoot(cwd);
    // realpath 期间另一个同会话请求可能已完成保留。
    const root = this.retainedSessions.get(sessionId) ?? canonical;
    const users = this.retainedRoots.get(root) ?? new Set();
    users.add(sessionId);
    this.retainedRoots.set(root, users);
    this.retainedSessions.set(sessionId, root);
    clearTimeout(this.idleTimers.get(root));
    this.idleTimers.delete(root);
    return root;
  }

  #sessionId(ctx) {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (typeof id !== "string" || !id) throw new CodeIntelError("INVALID_ARGUMENT", "The session context is unavailable.");
    return id;
  }

  async retainSession(ctx) { await this.#retainRoot(this.#sessionId(ctx), ctx?.cwd); }

  async releaseSession(ctx) {
    const id = this.#sessionId(ctx);
    // 先取消，再释放工作区；取消覆盖查询和诊断等待的完整生命周期。
    for (const controller of this.sessionAbortControllers.get(id) ?? []) controller.abort();
    this.sessionAbortControllers.delete(id);
    const root = this.retainedSessions.get(id);
    if (!root) return;
    this.retainedSessions.delete(id);
    const users = this.retainedRoots.get(root);
    users?.delete(id);
    if (users?.size) return;
    this.retainedRoots.delete(root);
    this.#scheduleIdleShutdown(root);
    await this.#enforceIdleWorkspaceLimit();
  }

  async withSession(sessionId, signal, operation) {
    throwIfAborted(signal);
    const controller = new AbortController();
    const controllers = this.sessionAbortControllers.get(sessionId) ?? new Set();
    controllers.add(controller);
    this.sessionAbortControllers.set(sessionId, controllers);
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await operation(controller.signal);
    } finally {
      signal?.removeEventListener("abort", abort);
      controllers.delete(controller);
      if (!controllers.size && this.sessionAbortControllers.get(sessionId) === controllers) this.sessionAbortControllers.delete(sessionId);
      await this.#enforceIdleWorkspaceLimit();
    }
  }

  async #workspace(cwd, sessionId) {
    const root = sessionId ? await this.#retainRoot(sessionId, cwd) : await canonicalRoot(cwd);
    let workspace = this.workspaces.get(root);
    if (!workspace) {
      workspace = { root, clients: new Map(), lastUsedAt: Date.now() };
      this.workspaces.set(root, workspace);
    }
    workspace.lastUsedAt = Date.now();
    this.#scheduleIdleShutdown(root);
    return workspace;
  }

  async #reconcile(workspace, registry) {
    for (const [id, entry] of workspace.clients) {
      const server = registry.servers.find((item) => item.id === id && item.enabled);
      if (!server || JSON.stringify(server) !== entry.fingerprint) {
        workspace.clients.delete(id);
        await entry.client.stop();
      }
    }
  }

  async clientFor({ cwd, sessionId, filePath, signal, optional = false }) {
    const workspace = await this.#workspace(cwd, sessionId);
    throwIfAborted(signal);
    const file = await workspaceFile(workspace.root, filePath);
    const registry = this.registry();
    await this.#reconcile(workspace, registry);
    const server = findServer(registry, file);
    if (!server) {
      if (optional) return null;
      throw new CodeIntelError("SERVER_NOT_CONFIGURED", "No enabled language server is configured for this file type.");
    }
    return { root: workspace.root, file, client: await this.#client(workspace, server, signal), server };
  }

  async workspaceSymbolClient({ cwd, sessionId, signal, filePath }) {
    if (filePath) return this.clientFor({ cwd, sessionId, filePath, signal });
    const workspace = await this.#workspace(cwd, sessionId);
    const registry = this.registry();
    await this.#reconcile(workspace, registry);
    const enabled = registry.servers.filter((item) => item.enabled);
    // 优先复用已启动的服务器，再尝试配置项；缺少第一个内置程序不能遮蔽其他服务器。
    enabled.sort((a, b) => Number(workspace.clients.get(b.id)?.client.state === "ready") - Number(workspace.clients.get(a.id)?.client.state === "ready"));
    let lastError;
    for (const server of enabled) {
      throwIfAborted(signal);
      try {
        const client = await this.#client(workspace, server, signal);
        if (!client.capability("workspaceSymbolProvider")) {
          lastError = new CodeIntelError("LSP_METHOD_UNSUPPORTED", "No available server supports workspace/symbol.");
          continue;
        }
        return { root: workspace.root, client, server };
      } catch (error) {
        if (error.code === "TOOL_ABORTED") throw error;
        lastError = error;
      }
    }
    throw lastError ?? new CodeIntelError("SERVER_NOT_CONFIGURED", "No enabled language server is configured.");
  }

  async #client(workspace, server, signal) {
    let entry = workspace.clients.get(server.id);
    if (!entry) {
      entry = { client: this.clientFactory({ root: workspace.root, server, dataRoot: this.settings().dataRoot }), fingerprint: JSON.stringify(server), attempts: [] };
      workspace.clients.set(server.id, entry);
    }
    const client = entry.client;
    if (client.state !== "ready" && !client.startPromise) {
      const now = Date.now();
      entry.attempts = entry.attempts.filter((time) => now - time < this.limits.crashRestartWindowMs);
      if (entry.attempts.length >= this.limits.maxCrashRestarts + 1) {
        throw new CodeIntelError("LSP_RESTART_LIMIT", "The language server reached its restart limit; wait for the restart window or update settings.", true);
      }
      entry.attempts.push(now);
    }
    const waiting = client.start(signal);
    const sharedStart = client.startPromise;
    // 调用方取消只结束 waiting；共享初始化真正完成后仍需补做空闲淘汰。
    if (sharedStart && entry.observedStart !== sharedStart) {
      entry.observedStart = sharedStart;
      const settled = () => this.#enforceIdleWorkspaceLimit();
      void sharedStart.then(settled, settled).catch(() => {});
    }
    await waiting;
    return client;
  }

  async status(cwd) {
    const root = await canonicalRoot(cwd);
    const workspace = this.workspaces.get(root);
    const registry = this.registry();
    if (workspace) await this.#reconcile(workspace, registry);
    return {
      ok: true,
      rootHash: Array.from(root).reduce((hash, char) => ((hash * 31 + char.charCodeAt(0)) >>> 0), 7).toString(16),
      servers: registry.servers.map((server) => ({
        id: server.id, enabled: server.enabled, extensions: server.extensions,
        ...(workspace?.clients.get(server.id)?.client.status() ?? { state: server.enabled ? "not-started" : "disabled" }),
      })),
    };
  }
  #workspaceBusy(root, workspace = this.workspaces.get(root)) {
    return [...(workspace?.clients.values() ?? [])].some(({ client }) => client.pending.size || client.startPromise)
      || [...(this.retainedRoots.get(root) ?? [])].some((id) => this.sessionAbortControllers.get(id)?.size);
  }

  #scheduleIdleShutdown(root) {
    clearTimeout(this.idleTimers.get(root));
    this.idleTimers.delete(root);
    const workspace = this.workspaces.get(root);
    if (!workspace || this.retainedRoots.get(root)?.size) return;
    const timer = setTimeout(async () => {
      this.idleTimers.delete(root);
      const current = this.workspaces.get(root);
      if (!current || this.retainedRoots.get(root)?.size) return;
      if (this.#workspaceBusy(root, current) || Date.now() - current.lastUsedAt < this.limits.idleShutdownMs) {
        this.#scheduleIdleShutdown(root);
        return;
      }
      await this.closeWorkspace(root);
      await this.#enforceIdleWorkspaceLimit();
    }, this.limits.idleShutdownMs);
    timer.unref?.();
    this.idleTimers.set(root, timer);
  }

  async #enforceIdleWorkspaceLimit() {
    if (!this.idleTimers.size) return;
    const maximum = Number.isSafeInteger(this.limits.maxIdleWorkspaces)
      ? Math.max(0, this.limits.maxIdleWorkspaces) : 1;
    // 串行处理忙转闲通知，避免两个完成回调同时按不同快照淘汰。
    const previous = this.idleEnforcementPromise ?? Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      const idle = [...this.workspaces.values()]
        .filter((workspace) => !this.retainedRoots.get(workspace.root)?.size && !this.#workspaceBusy(workspace.root, workspace))
        .map((workspace) => ({ workspace, lastUsedAt: workspace.lastUsedAt }))
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
      for (const { workspace, lastUsedAt } of idle.slice(maximum)) {
        if (this.workspaces.get(workspace.root) !== workspace || workspace.lastUsedAt !== lastUsedAt
          || this.retainedRoots.get(workspace.root)?.size || this.#workspaceBusy(workspace.root, workspace)) continue;
        await this.closeWorkspace(workspace.root);
      }
    });
    this.idleEnforcementPromise = current;
    try { await current; }
    finally {
      if (this.idleEnforcementPromise === current) this.idleEnforcementPromise = null;
    }
  }

  async closeWorkspace(root) {
    clearTimeout(this.idleTimers.get(root));
    this.idleTimers.delete(root);
    const workspace = this.workspaces.get(root);
    this.workspaces.delete(root);
    if (workspace) await Promise.allSettled([...workspace.clients.values()].map(({ client }) => client.stop()));
  }

  async closeAll() {
    for (const controllers of this.sessionAbortControllers.values()) for (const controller of controllers) controller.abort();
    this.sessionAbortControllers.clear();
    this.retainedSessions.clear();
    this.retainedRoots.clear();
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    // 已移出 Map 但尚在关闭的淘汰任务也属于本管理器的最终清理范围。
    await Promise.allSettled([
      ...(this.idleEnforcementPromise ? [this.idleEnforcementPromise] : []),
      ...[...this.workspaces.keys()].map((root) => this.closeWorkspace(root)),
    ]);
  }
}
