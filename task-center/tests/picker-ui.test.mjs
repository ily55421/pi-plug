import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { installFixture, runBrowserChecks, runEscapeChecks } from "./picker-ui-fixture.mjs";

// 禁止回退到系统临时目录或使用真实浏览器 profile。
assert.ok(process.env.PI_SCRATCH_DIR, "必须设置 PI_SCRATCH_DIR；wrapper、profile、截图和结果只写入该目录");
const scratch = path.resolve(process.env.PI_SCRATCH_DIR);
assert.ok(existsSync(scratch) && statSync(scratch).isDirectory(), "PI_SCRATCH_DIR 必须指向已存在目录");
const candidates = process.env.CHROME_PATH ? [process.env.CHROME_PATH] : [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe"), path.join(process.env.LOCALAPPDATA, "Microsoft/Edge/Application/msedge.exe")] : []),
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];
const browser = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
assert.ok(browser, "未找到 Chromium 浏览器；请设置 CHROME_PATH 为 Chrome/Edge/Chromium 可执行文件路径（不会静默跳过）");
const runRoot = mkdtempSync(path.join(scratch, "task-center-picker-ui-"));
const renderer = fileURLToPath(new URL("../renderer/", import.meta.url));
const production = readFileSync(path.join(renderer, "picker.html"), "utf8");
const escapeAttribute = (value) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const script = (source) => `<script>${source.replace(/<\/script/gi, "<\\/script")}</script>`;
const decode = (value) => value.replace(/&(?:amp|lt|gt|quot|#39|#(?:x[0-9a-f]+|[0-9]+));/gi, (entity) => {
  const named = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
  if (named[entity]) return named[entity];
  const hex = entity.startsWith("&#x");
  return String.fromCodePoint(parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10));
});
const cases = [
  { name: "picker-320", width: 320 },
  { name: "picker-440", width: 440 },
  { name: "picker-english-720", width: 720, english: true },
  { name: "picker-idle-focus", width: 440, idle: true },
  { name: "picker-stale-token", width: 440, stale: true },
  { name: "picker-pagehide", width: 440, pagehide: true },
  { name: "picker-escape", width: 440, escape: true },
  { name: "picker-pending-error", width: 320, pendingError: true },
  { name: "picker-no-bridge", width: 320, noBridge: true },
];

for (const scenario of cases) {
  test(scenario.name, { timeout: 65000 }, (context) => {
    const directory = path.join(runRoot, scenario.name);
    mkdirSync(directory);
    const wrapperPath = path.join(directory, "picker-wrapper.html");
    // 生产 DOM/CSS/CSP 保持原样；仅重写相对资源 URI 和注入合成桥接与断言。
    const wrapper = production.replace(/\b(src|href)=(['"])(\.\.?\/[^'"]+)\2/g, (_match, attribute, quote, relative) =>
      `${attribute}=${quote}${pathToFileURL(path.resolve(renderer, relative)).href}${quote}`)
      .replace("<head>", "<head>" + script(`(${installFixture.toString()})(${JSON.stringify(scenario)});`))
      .replace("</body>", script(`(${(scenario.escape ? runEscapeChecks : runBrowserChecks).toString()})();`) + "</body>");
    writeFileSync(wrapperPath, wrapper);
    const previewPath = path.join(directory, "preview.html");
    writeFileSync(previewPath, `<!doctype html><html><head><meta charset="UTF-8"><title>Picker regression</title>
<style>body{margin:0;padding:16px;background:#ccd1d8;font:12px sans-serif}iframe{display:block;width:${scenario.width}px;height:520px;border:0;background:#191c22}pre{max-width:95vw;white-space:pre-wrap;overflow-wrap:anywhere}</style></head>
<body><iframe title="真实选择面板页面" src="${escapeAttribute(pathToFileURL(wrapperPath).href)}"></iframe><pre id="result">WAITING</pre></body></html>`);
    const screenshot = path.join(directory, "screenshot.png");
    const width = Math.max(1024, scenario.width + 80);
    const height = 640;
    const child = spawnSync(browser, [
      "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
      "--disable-background-networking", "--no-proxy-server", "--allow-file-access-from-files",
      "--force-device-scale-factor=1", "--force-prefers-reduced-motion", "--run-all-compositor-stages-before-draw",
      `--user-data-dir=${path.join(directory, "profile")}`, `--crash-dumps-dir=${directory}`,
      "--virtual-time-budget=12000", `--window-size=${width},${height}`, `--screenshot=${screenshot}`,
      "--dump-dom", pathToFileURL(previewPath).href,
    ], {
      timeout: 60000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: "utf8",
      env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory },
    });
    writeFileSync(path.join(directory, "browser-stderr.txt"), child.stderr || "");
    writeFileSync(path.join(directory, "dump.html"), child.stdout || "");
    assert.ifError(child.error);
    assert.equal(child.status, 0, `Chromium 退出失败：${child.stderr}`);
    const match = child.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/);
    assert.ok(match, `未找到浏览器结果；详见 ${directory}`);
    const payload = decode(match[1]);
    assert.notEqual(payload, "WAITING", `浏览器检查未完成；详见 ${directory}`);
    const result = JSON.parse(payload);
    writeFileSync(path.join(directory, "result.json"), JSON.stringify(result, null, 2));
    assert.equal(result.ok, true, `${result.error || "浏览器检查失败"}\n已通过 ${result.assertions?.length || 0} 项；详见 ${directory}`);
    const png = readFileSync(screenshot);
    assert.ok(png.length > 24 && png.subarray(1, 4).toString() === "PNG", "截图必须为 PNG");
    assert.equal(png.readUInt32BE(16), width, "截图宽度符合预期");
    assert.equal(png.readUInt32BE(20), height, "截图高度符合预期");
    context.diagnostic(`${result.assertions.length} 项浏览器断言通过；PNG ${width}×${height}；${path.join(directory, "result.json")}`);
  });
}
