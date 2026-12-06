export class CodeIntelError extends Error {
  constructor(code, message, retryable = false) {
    super(message);
    this.name = "CodeIntelError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function fail(code, message, retryable = false) {
  throw new CodeIntelError(code, message, retryable);
}

export function publicError(error) {
  const known = error instanceof CodeIntelError;
  return {
    ok: false,
    code: known ? error.code : "LSP_INTERNAL_ERROR",
    message: known
      ? error.message
      : "Code Intelligence could not complete this operation. Run code_intel status for the configured server state.",
    retryable: known ? error.retryable : false,
  };
}

export function abortError() {
  return new CodeIntelError("TOOL_ABORTED", "The LSP operation was cancelled.", true);
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}
