import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CodeIntelError } from "./errors.mjs";

function unsupported(message) {
  return new CodeIntelError("REMOTE_WORKSPACE_UNSUPPORTED", message, false);
}

function denied() {
  return new CodeIntelError("WORKSPACE_PATH_DENIED", "The requested path is outside the calling session workspace.", false);
}

export function assertLocalRoot(root) {
  if (typeof root !== "string" || !root || root.includes("\u0000")) {
    throw new CodeIntelError("NO_PROJECT_ROOT", "This session has no usable local project workspace.", false);
  }
  if (root.startsWith("\\\\") || root.startsWith("//")) {
    throw unsupported("UNC, WSL, and remote workspaces are not supported in this release.");
  }
  if (/^[a-zA-Z]:[^\\/]/.test(root) || root.startsWith("\\\\?\\") || root.startsWith("\\\\.\\")) {
    throw unsupported("Drive-relative and device paths are not supported.");
  }
  if (!path.isAbsolute(root)) {
    throw new CodeIntelError("INVALID_ARGUMENT", "The session workspace must be an absolute local path.", false);
  }
}

export async function canonicalRoot(cwd) {
  assertLocalRoot(cwd);
  let root;
  try {
    root = await realpath(cwd);
    if (!(await stat(root)).isDirectory()) throw new Error("not directory");
  } catch {
    throw new CodeIntelError("NO_PROJECT_ROOT", "The session workspace does not exist or is not a directory.", false);
  }
  assertLocalRoot(root);
  return root;
}

function contained(root, target) {
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normalizedTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const relative = path.relative(normalizedRoot, normalizedTarget);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Resolve and realpath a file; symlink escape is denied, not followed. */
export async function workspaceFile(root, inputPath) {
  if (typeof inputPath !== "string" || !inputPath || inputPath.includes("\u0000")
    || (!path.isAbsolute(inputPath) && inputPath.includes(":"))) {
    throw denied();
  }
  const absolute = path.isAbsolute(inputPath) ? inputPath : path.resolve(root, inputPath);
  if (!path.isAbsolute(absolute) || !contained(root, absolute)) throw denied();
  let resolved;
  try {
    resolved = await realpath(absolute);
    if (!(await stat(resolved)).isFile()) throw new Error("not file");
  } catch {
    throw new CodeIntelError("INVALID_ARGUMENT", "The requested document does not exist or is not a regular file.", false);
  }
  if (!contained(root, resolved)) throw denied();
  return resolved;
}

export function rootUri(root) {
  return pathToFileURL(root).href;
}

export function fileUri(filePath) {
  return pathToFileURL(filePath).href;
}

export function relativePosix(root, target) {
  return path.relative(root, target).split(path.sep).join("/");
}

export function outputPosition(position) {
  return { line: Number(position?.line ?? 0) + 1, utf16Column: Number(position?.character ?? 0) + 1 };
}

export function outputLocation(root, location) {
  const uri = location?.uri ?? location?.targetUri;
  if (typeof uri !== "string") return null;
  const range = location?.range ?? location?.targetSelectionRange;
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:" || url.host) return { external: true, uriScheme: url.protocol.slice(0, -1) };
    const target = fileURLToPath(url);
    if (!contained(root, target)) return { external: true, uriScheme: "file" };
    return {
      path: relativePosix(root, target),
      range: range ? { start: outputPosition(range.start), end: outputPosition(range.end) } : undefined,
    };
  } catch {
    return { external: true, uriScheme: "unknown" };
  }
}

export function toPosition(text, line, utf16Column) {
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(utf16Column) || utf16Column < 1) {
    throw new CodeIntelError("INVALID_ARGUMENT", "line and utf16Column must be positive integers.", false);
  }
  const lines = text.split(/\r\n|\r|\n/);
  if (line > lines.length) throw new CodeIntelError("INVALID_ARGUMENT", "line is beyond the document.", false);
  const column = utf16Column - 1;
  if (column > lines[line - 1].length) {
    throw new CodeIntelError("INVALID_ARGUMENT", "utf16Column is beyond the selected line.", false);
  }
  return { line: line - 1, character: column };
}
