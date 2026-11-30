/* 在仓库根运行：node --test tests/token-meter-ui.test.mjs
 * 仅 Node 内置模块 + 已安装 Chrome/Edge；所有临时数据留在 PI scratch。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { installFixture, runBrowserChecks } from "./token-meter-ui-fixture.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(root, "token-meter");
const version = JSON.parse(fs.readFileSync(path.join(plugin, "manifest.json"), "utf8")).version;
const scratch = process.env.TOKEN_METER_TEST_TMP || process.env.PI_SCRATCH_DIR;
if (!scratch) throw new Error("请设置 PI_SCRATCH_DIR 或 TOKEN_METER_TEST_TMP，禁止默认写系统临时目录。");
const chrome = [process.env.CHROME_PATH, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"].find((p) => p && fs.existsSync(p));
if (!chrome) throw new Error("未找到 Chromium，请设置 CHROME_PATH 指向已有 Chrome/Edge。");
const out = fs.mkdtempSync(path.join(scratch, "token-meter-ui-"));
const uri = (file) => pathToFileURL(file).href;
const cases = [
  { name: "panel-320", width: 320, height: 820 },
  { name: "panel-380", width: 380, height: 820 },
  { name: "panel-560", width: 560, height: 820 },
  { name: "panel-960", width: 960, height: 820 },
  { name: "panel-fallback", width: 380, height: 820, direct: false },
  { name: "panel-no-bridge", width: 380, height: 820, noBridge: true },
  { name: "widget-232", width: 232, height: 120, widget: true },
];
const results = [];
for (const item of cases.filter((c) => !process.env.TOKEN_METER_UI_CASE || c.name === process.env.TOKEN_METER_UI_CASE)) {
  test(item.name + "：原始模板、真实 DOM 与布局回归", { timeout: 75000 }, () => {
    const config = { ...item, version };
    const dir = path.join(out, item.name); fs.mkdirSync(dir);
    const bootstrap = path.join(dir, "fixture.js");
    const driver = path.join(dir, "checks.js");
    fs.writeFileSync(bootstrap, "(" + installFixture.toString() + ")(" + JSON.stringify(config) + ");\n");
    fs.writeFileSync(driver, "(" + runBrowserChecks.toString() + ")();\n");
    const template = fs.readFileSync(path.join(plugin, "views", item.widget ? "widget.html" : "index.html"), "utf8");
    // 保留产品 CSP、DOM 和全部生产脚本，只把相对资源路径变为真实源码路径。
    const page = template.replace(/(src|href)="([^":]+\.(?:js|css))"/g, (_, attr, file) => attr + '="' + uri(path.join(plugin, "views", file)) + '"')
      .replace("<head>", '<head>\n<script src="' + uri(bootstrap) + '"></script>')
      .replace("</body>", '<script src="' + uri(driver) + '"></script>\n</body>');
    const framePath = path.join(dir, "page.html"); fs.writeFileSync(framePath, page);
    const wrapper = path.join(dir, "preview.html");
    fs.writeFileSync(wrapper, '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Token Meter UI ' + item.name + '</title><style>body{margin:0;padding:20px;background:#101215;color:#ddd;font:14px system-ui}h1{font-size:16px;margin:0 0 12px}iframe{display:block;border:0;border-radius:12px;width:' + item.width + 'px;height:' + item.height + 'px}pre{display:none}</style></head><body><h1>Token 计量 0.6.0 · ' + item.name + ' · 模拟数据</h1><iframe title="Token Meter" src="' + uri(framePath) + '"></iframe><pre id="result">WAITING</pre></body></html>');
    const screenshot = path.join(dir, "screenshot.png");
    const launched = spawnSync(chrome, [
      "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
      "--disable-background-networking", "--no-proxy-server", "--allow-file-access-from-files",
      "--force-device-scale-factor=1", "--force-prefers-reduced-motion", "--run-all-compositor-stages-before-draw",
      "--user-data-dir=" + path.join(dir, "profile"), "--virtual-time-budget=12000",
      "--window-size=" + Math.max(1024, item.width + 80) + ",1000", "--screenshot=" + screenshot,
      "--dump-dom", uri(wrapper),
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch } });
    fs.writeFileSync(path.join(dir, "browser.log"), launched.stderr || "");
    if (launched.error) throw launched.error;
    assert.equal(launched.status, 0, "Chromium 进程异常：" + String(launched.stderr).slice(-1000));
    const match = launched.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/);
    assert.ok(match && match[1] !== "WAITING", "浏览器未返回结果，检查 " + wrapper);
    const text = match[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const result = JSON.parse(text);
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
    results.push({ name: item.name, ...result, preview: wrapper, screenshot });
    assert.equal(result.ok, true, "已通过 " + result.checks.length + " 项；" + result.error + "; runtime=" + JSON.stringify(result.runtimeErrors));
    const png = fs.readFileSync(screenshot);
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.equal(png.readUInt32BE(16), Math.max(1024, item.width + 80));
    assert.equal(png.readUInt32BE(20), 1000);
    console.log(item.name + ": " + result.checks.length + " 项浏览器断言通过；metrics=" + JSON.stringify(result.metrics));
  });
}
test.after(() => {
  fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify(results, null, 2));
  console.log("浏览器证据目录：" + out);
});
