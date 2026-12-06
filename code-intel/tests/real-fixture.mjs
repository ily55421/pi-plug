import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LspManager } from "../extension/lsp-manager.mjs";
import { executeCodeIntel } from "../extension/tool.mjs";

export const realEntry = process.env.CODE_INTEL_REAL_LSP_ENTRY;
export const mainText = 'import { add } from "./lib";\nexport const result: number = add(1, 2);\nexport const broken: string = result;\n';
export const cleanText = mainText.replace("broken: string", "broken: number");
export async function realFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "code-intel-real-"));
  await writeFile(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true }, include: ["*.ts"] }));
  await writeFile(path.join(root, "lib.ts"), "export function add(a: number, b: number): number { return a + b; }\n");
  await writeFile(path.join(root, "main.ts"), mainText);
  const settings = {
    diagnosticsAfterEdit: true, diagnosticsWaitMs: 5000,
    serversJson: JSON.stringify({ servers: [
      { id: "typescript", command: process.execPath, args: [realEntry, "--stdio"], extensions: [".ts", ".tsx", ".js", ".jsx"], languageId: "typescript", initializationOptions: { disableAutomaticTypingAcquisition: true, tsserver: { useSyntaxServer: "never" } } },
      { id: "pyright", enabled: false }, { id: "gopls", enabled: false },
    ] }),
  };
  const manager = new LspManager({ settingsProvider: () => settings });
  return {
    root, manager, settings,
    run: (params, options = {}) => executeCodeIntel({ manager, params, cwd: root, sessionId: "real", ...options }),
    close: async () => { await manager.closeAll(); await rm(root, { recursive: true, force: true }); },
  };
}
