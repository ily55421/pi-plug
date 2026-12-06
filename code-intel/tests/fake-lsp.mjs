import { spawn } from "node:child_process";
import { LspFrameDecoder, frameMessage } from "../extension/jsonrpc.mjs";

const decoder = new LspFrameDecoder();
const documents = new Map();
const mode = process.env.FAKE_LSP_MODE ?? "normal";
let rootUri;
let initializeParams;
let cancels = 0;
let descendant;
let progressReply = "none";
let configReply = "unanswered";
let progressRequested = false;
if (mode === "tree") descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
const send = (message) => {
  const frame = frameMessage(message);
  if (mode === "fragmented") { process.stdout.write(frame.subarray(0, 7)); setImmediate(() => process.stdout.write(frame.subarray(7))); }
  else process.stdout.write(frame);
};
/** 记录客户端对服务器发起请求的应答，用于断言 workDoneProgress 被接受。 */
function noteServerResponse(message) {
  if (message.id === "srv-progress-1") progressReply = JSON.stringify(message);
  if (message.id === "srv-config-1") configReply = message.result;
}
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
const items = (broken) => broken ? [{ range, severity: mode === "warning" ? 2 : 1, code: "FAKE001", source: "fake-lsp", message: "Fixture type error" }] : [];
function publish(doc) {
  if (["no-diagnostics", "pull"].includes(mode)) return;
  const diagnostic = (version, broken) => send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: {
    uri: doc.uri, ...(version === undefined ? {} : { version }), diagnostics: items(broken),
  } });
  // versionless-silent 只在 didOpen 推送一次：模拟不重新发布诊断的服务器。
  if (mode === "versionless-silent") {
    if (doc.version > 1) return;
    setTimeout(() => diagnostic(undefined, doc.text.includes("BROKEN")), 15);
    return;
  }
  if (mode === "stale-first" && doc.version > 1) setTimeout(() => diagnostic(doc.version - 1, true), 5);
  setTimeout(() => diagnostic(mode === "versionless" ? undefined : doc.version, doc.text.includes("BROKEN")), mode === "stale-first" ? 50 : 15);
}

function handle(message) {
  // 客户端对服务器发起请求的应答（没有 method）。
  if (message.id !== undefined && message.method === undefined) {
    noteServerResponse(message);
    return;
  }
  if (message.method === "initialize") {
    rootUri = message.params.rootUri;
    initializeParams = message.params;
    if (mode === "no-init") return;
    const response = () => reply(message.id, { capabilities: mode === "unsupported" ? { textDocumentSync: 1 } : {
      textDocumentSync: 1, hoverProvider: true, definitionProvider: true, referencesProvider: true,
      documentSymbolProvider: true, workspaceSymbolProvider: true,
      ...(mode === "pull" ? { diagnosticProvider: { identifier: "fake" } } : {}),
    } });
    if (mode === "slow-init") setTimeout(response, 150);
    else response();
    if (mode === "config-gate") send({ jsonrpc: "2.0", id: "srv-config-1", method: "workspace/configuration", params: { items: [{ section: "python" }] } });
    return;
  }
  if (message.method === "textDocument/didOpen") {
    const doc = message.params.textDocument;
    documents.set(doc.uri, doc);
    publish(doc);
    if (mode === "progress" && !progressRequested) {
      progressRequested = true;
      send({ jsonrpc: "2.0", id: "srv-progress-1", method: "window/workDoneProgress/create", params: { token: "fake-progress" } });
    }
    return;
  }
  if (message.method === "textDocument/didClose") {
    documents.delete(message.params.textDocument.uri);
    return;
  }
  if (message.method === "textDocument/didChange") {
    const uri = message.params.textDocument.uri;
    const doc = { ...documents.get(uri), ...message.params.textDocument, text: message.params.contentChanges[0].text };
    documents.set(uri, doc);
    publish(doc);
    return;
  }
  if (message.method === "$/cancelRequest") { cancels++; return; }
  if (message.id === undefined) {
    if (message.method === "exit") process.exit(0);
    return;
  }
  if (message.method === "shutdown") { reply(message.id, null); return; }
  if (mode === "crash-on-hover" && message.method === "textDocument/hover") process.exit(7);
  if (mode === "hang-hover" && message.method === "textDocument/hover") return;
  if (mode === "bad-frame" && message.method === "textDocument/hover") { process.stdout.write("Content-Length: 99999999\r\n\r\n{}"); return; }
  // 模拟 pyright 1.1.408：配置项回 null 时不再应答任何请求。
  if (mode === "config-gate" && message.method === "textDocument/hover" && !(Array.isArray(configReply) && configReply.every((item) => item && typeof item === "object" && !Array.isArray(item)))) return;
  if (message.method === "textDocument/hover") {
    reply(message.id, { contents: { kind: "plaintext", value: mode === "huge" ? "x".repeat(30000) : `Fake semantic hover: ${documents.get(message.params.textDocument.uri)?.text}` } });
  } else if (["textDocument/definition", "textDocument/references"].includes(message.method)) {
    reply(message.id, [{ uri: message.params.textDocument.uri, range }]);
  } else if (message.method === "textDocument/documentSymbol") {
    reply(message.id, [{ name: "fixtureSymbol", kind: 12, range, selectionRange: range }]);
  } else if (message.method === "workspace/symbol") {
    reply(message.id, mode === "empty-symbols" ? [] : [{ name: `symbol:${message.params.query}`, kind: 12, location: { uri: [...documents.keys()][0] ?? new URL("a.ts", rootUri).href, range } }]);
  } else if (message.method === "textDocument/diagnostic") {
    reply(message.id, { kind: "full", items: items([...documents.values()].some((doc) => doc.text.includes("BROKEN"))) });
  } else if (message.method === "request-child-pid") {
    reply(message.id, {
      pid: process.pid, descendant: descendant?.pid, cancels,
      documents: [...documents.values()], progressReply, initialize: initializeParams, configReply,
      argv: process.argv.slice(2),
    });
  } else send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown fake method" } });
}
process.stdin.on("data", (chunk) => {
  try { for (const message of decoder.push(chunk)) handle(message); }
  catch { process.exit(2); }
});
process.stdin.on("end", () => process.exit(0));
