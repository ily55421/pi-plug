import pathModule from "node:path";
import { CodeIntelError, publicError, throwIfAborted } from "./errors.mjs";
import { UNTRUSTED_NOTICE, boundedResult, clipText, formatFreshDiagnostics, hoverText, normalizeLocations, normalizeSymbols } from "./diagnostics.mjs";
import { toPosition } from "./workspace.mjs";

export const CODE_INTEL_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["status", "diagnostics", "hover", "definition", "references", "documentSymbols", "workspaceSymbols"],
      description: "LSP operation in the calling session's workspace.",
    },
    path: { type: "string", description: "Workspace-relative source file path. Never a server command or workspace root." },
    line: { type: "integer", minimum: 1, description: "1-based document line." },
    utf16Column: { type: "integer", minimum: 1, description: "1-based UTF-16 column, matching LSP character units." },
    query: { type: "string", maxLength: 512, description: "Symbol search text for workspaceSymbols. Only symbols from documents the language server has already loaded are returned; open a file first (hover/definition) or use Grep for a workspace-wide scan." },
    includeDeclaration: { type: "boolean", description: "Include declarations in reference results." },
  },
  required: ["action"],
  additionalProperties: false,
};

const METHODS = {
  hover: ["textDocument/hover", "hoverProvider"],
  definition: ["textDocument/definition", "definitionProvider"],
  references: ["textDocument/references", "referencesProvider"],
  documentSymbols: ["textDocument/documentSymbol", "documentSymbolProvider"],
  workspaceSymbols: ["workspace/symbol", "workspaceSymbolProvider"],
};

function requireString(value, name) {
  if (typeof value !== "string" || !value) throw new CodeIntelError("INVALID_ARGUMENT", `${name} is required.`, false);
  return value;
}

function textResult(value) {
  const bounded = boundedResult(value);
  // 截断会安静地丢掉尾部条目，必须提示调用方改走更省的做法。
  if (bounded.truncated) bounded.hint = "Result exceeded the 12000-character budget; narrow the query (one file, smaller symbol search) or use Grep for a workspace-wide scan.";
  return { content: [{ type: "text", text: JSON.stringify(bounded) }], details: bounded };
}

export async function executeCodeIntel(options) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 25000);
  timer.unref?.();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  try {
    return await options.manager.withSession(options.sessionId, signal, (owned) => executeAction({ ...options, signal: owned }));
  } catch (error) { return textResult({ ...publicError(error), trust: UNTRUSTED_NOTICE }); }
  finally { clearTimeout(timer); }
}

async function executeAction({ manager, params, signal, cwd, sessionId }) {
  try {
    throwIfAborted(signal);
    const action = requireString(params?.action, "action");
    if (action === "status") {
      const status = await manager.status(cwd);
      return textResult({ ...status, trust: UNTRUSTED_NOTICE });
    }
    if (!CODE_INTEL_SCHEMA.properties.action.enum.includes(action)) {
      throw new CodeIntelError("INVALID_ARGUMENT", "Unknown code_intel action.", false);
    }
    if (action === "workspaceSymbols") {
      const query = requireString(params?.query, "query");
      if (query.length > 512) throw new CodeIntelError("INVALID_ARGUMENT", "query is too long.", false);
      if (params.path !== undefined) requireRelativePath(params.path);
      const { root, client, server } = await manager.workspaceSymbolClient({ cwd, sessionId, signal, filePath: params.path });
      const [method, capability] = METHODS[action];
      if (!client.capability(capability)) {
        throw new CodeIntelError("LSP_METHOD_UNSUPPORTED", `The ${server.id} server does not support ${method}.`, false);
      }
      const result = await client.request(method, { query }, signal);
      const items = normalizeSymbols(result, { root });
      return textResult({
        ok: true,
        serverId: server.id,
        items,
        // 空结果常被误读成“工作区没有该符号”，这里点明真实边界。
        ...(items.length ? {} : { hint: "No symbols matched among documents the language server has loaded. Open the file first (hover/definition), or use Grep for a workspace-wide text scan." }),
        trust: UNTRUSTED_NOTICE,
      });
    }
    const path = requireRelativePath(params?.path);
    const { root, file, client, server } = await manager.clientFor({ cwd, sessionId, filePath: path, signal });
    throwIfAborted(signal);

    if (action === "diagnostics") {
      const document = await client.prepareDocument(file, signal);
      const result = await client.diagnosticsFor(document, {
        waitMs: manager.settings().diagnosticsWaitMs,
        signal,
      });
      return textResult({
        ok: true,
        serverId: server.id,
        path: params.path,
        fresh: result.fresh,
        updatedAt: result.updatedAt,
        items: result.items,
        trust: UNTRUSTED_NOTICE,
      });
    }


    const document = await client.prepareDocument(file, signal);
    if (action === "documentSymbols") {
      const [method, capability] = METHODS[action];
      if (!client.capability(capability)) {
        throw new CodeIntelError("LSP_METHOD_UNSUPPORTED", `The ${server.id} server does not support ${method}.`, false);
      }
      const result = await client.request(method, { textDocument: { uri: document.uri } }, signal);
      return textResult({ ok: true, serverId: server.id, items: normalizeSymbols(result, { root, uri: document.uri }), trust: UNTRUSTED_NOTICE });
    }

    const position = toPosition(document.text, params?.line, params?.utf16Column);
    const [method, capability] = METHODS[action];
    if (!method) throw new CodeIntelError("INVALID_ARGUMENT", "Unknown code_intel action.", false);
    if (!client.capability(capability)) {
      throw new CodeIntelError("LSP_METHOD_UNSUPPORTED", `The ${server.id} server does not support ${method}.`, false);
    }
    const request = { textDocument: { uri: document.uri }, position };
    if (action === "references") request.context = { includeDeclaration: params?.includeDeclaration === true };
    const result = await client.request(method, request, signal);
    if (action === "hover") {
      const clipped = clipText(hoverText(result), 8000);
      return textResult({ ok: true, serverId: server.id, text: clipped.text, truncated: clipped.truncated, trust: UNTRUSTED_NOTICE });
    }
    return textResult({ ok: true, serverId: server.id, items: normalizeLocations(root, result), trust: UNTRUSTED_NOTICE });
  } catch (error) {
    return textResult({ ...publicError(error), trust: UNTRUSTED_NOTICE });
  }
}

/** Never turn a successful Edit/Write into an error because LSP is unavailable. */
export async function diagnosticsAfterEdit({ manager, event, cwd, signal, sessionId }) {
  let timer;
  const controller = new AbortController();
  const abort = () => controller.abort();
  try {
    if (event?.isError || !["Edit", "Write"].includes(event?.toolName)) return undefined;
    const settings = manager.settings();
    if (!settings.diagnosticsAfterEdit) return undefined;
    const waitMs = Math.min(5000, Math.max(0, settings.diagnosticsWaitMs));
    if (!waitMs) return undefined;
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    timer = setTimeout(abort, waitMs);
    timer.unref?.();
    return await manager.withSession(sessionId, controller.signal, async (owned) => {
      const path = event.input?.path ?? event.input?.file_path;
      if (typeof path !== "string" || !path) return undefined;
      const found = await manager.clientFor({ cwd, sessionId, filePath: path, signal: owned, optional: true });
      if (!found) return undefined;
      const document = await found.client.prepareDocument(found.file, owned);
      const result = await found.client.diagnosticsFor(document, { waitMs, signal: owned });
      if (!result.fresh) return undefined;
      const text = formatFreshDiagnostics(result.items);
      // 原始内容块不是数组时不要改写它：content 一旦返回就会整体替换工具结果。
      if (!text || !Array.isArray(event.content)) return undefined;
      return { content: [...event.content, { type: "text", text }] };
    });
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function requireRelativePath(value) {
  requireString(value, "path");
  if (pathModule.isAbsolute(value) || value.includes(":")) throw new CodeIntelError("WORKSPACE_PATH_DENIED", "Tool paths must be workspace-relative.");
  return value;
}
