export function frameMessage(message) {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${payload.byteLength}\r\n\r\n`, "ascii"),
    payload,
  ]);
}

/**
 * Incremental LSP Base Protocol decoder. It never treats stdout as NDJSON.
 * A fatal transport error is sticky so a caller cannot continue with a
 * desynchronised stream.
 */
export class LspFrameDecoder {
  constructor({ maxFrameBytes = 4 * 1024 * 1024, maxHeaderBytes = 16 * 1024 } = {}) {
    this.maxFrameBytes = maxFrameBytes;
    this.maxHeaderBytes = maxHeaderBytes;
    this.buffer = Buffer.alloc(0);
    this.failed = null;
  }

  push(chunk) {
    if (this.failed) throw this.failed;
    this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    const messages = [];
    try {
      for (;;) {
        const boundary = this.buffer.indexOf("\r\n\r\n");
        if (boundary < 0) {
          if (this.buffer.length > this.maxHeaderBytes) {
            throw new Error("LSP header exceeds the configured limit.");
          }
          return messages;
        }
        if (boundary > this.maxHeaderBytes) throw new Error("LSP header exceeds the configured limit.");
        const header = this.buffer.subarray(0, boundary).toString("ascii");
        const lengths = [];
        for (const line of header.split("\r\n")) {
          const match = /^Content-Length:[ \t]*(\d+)[ \t]*$/i.exec(line);
          if (match) lengths.push(Number(match[1]));
        }
        if (lengths.length !== 1 || !Number.isSafeInteger(lengths[0])) {
          throw new Error("LSP header must contain exactly one valid Content-Length.");
        }
        const length = lengths[0];
        if (length > this.maxFrameBytes) throw new Error("LSP frame exceeds the configured limit.");
        const bodyStart = boundary + 4;
        if (this.buffer.length < bodyStart + length) {
          if (this.buffer.length > this.maxHeaderBytes + this.maxFrameBytes) {
            throw new Error("LSP input exceeds the configured limit.");
          }
          return messages;
        }
        const payload = this.buffer.subarray(bodyStart, bodyStart + length);
        this.buffer = this.buffer.subarray(bodyStart + length);
        if (length === 0) throw new Error("LSP frame must not be empty.");
        const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("LSP JSON-RPC payload must be an object.");
        }
        messages.push(parsed);
      }
    } catch (error) {
      this.failed = error;
      this.buffer = Buffer.alloc(0);
      throw error;
    }
  }
}
