// 把 PI-Desktop 入口打成单文件 ESM（内联 ws 与二维码实现），插件包无需携带 node_modules。
// 输出 dist-desktop/index.mjs；静态页仍读 src/public（server.ts 的 ../src/public 兜底路径）。
import { build } from "esbuild";

await build({
  entryPoints: ["desktop/index.ts"],
  outfile: "dist-desktop/index.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // ws 的可选原生加速依赖：缺失时 ws 自动回退纯 JS 实现
  external: ["bufferutil", "utf-8-validate"],
  // ws 是 CommonJS，内部 require 内置模块；ESM 产物需要真实的 require
  banner: {
    js: "import { createRequire as __piAnywhereCreateRequire } from 'node:module'; const require = __piAnywhereCreateRequire(import.meta.url);",
  },
  legalComments: "none",
  logLevel: "info",
});
