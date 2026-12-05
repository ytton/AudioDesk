// 抓取浏览器控制台与页面错误，用于定位白屏。
// 用法：node scripts/console.mjs [url]
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const url = process.argv[2] || "http://127.0.0.1:5199/?__trace";
const port = 9447;
// profile 必须放在项目目录之外：Vite 会监听整个项目，Chrome 持续写 profile 会触发无限热重载
const profile = join(tmpdir(), "audiodesk-cdp-console");
rmSync(profile, { recursive: true, force: true });

const chrome = spawn(CHROME, [
  `--remote-debugging-port=${port}`,
  "--headless=new",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  `--user-data-dir=${profile}`,
  "about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let page;
for (let i = 0; i < 60; i++) {
  try {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    page = targets.find((t) => t.type === "page");
    if (page) break;
  } catch {}
  await sleep(250);
}
if (!page) { console.error("no page"); chrome.kill(); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); return; }
  if (msg.method === "Runtime.consoleAPICalled") {
    const text = msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(" ");
    console.log(`[console.${msg.params.type}]`, text.slice(0, 800));
  }
  if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails;
    console.log("[exception]", d.exception?.description || d.text);
  }
  if (msg.method === "Log.entryAdded") {
    console.log(`[log.${msg.params.entry.level}]`, msg.params.entry.text?.slice(0, 800));
  }
};
await new Promise((r) => { ws.onopen = r; });
const send = (method, params = {}) => new Promise((r) => {
  const id = ++seq;
  pending.set(id, r);
  ws.send(JSON.stringify({ id, method, params }));
});

await send("Page.addScriptToEvaluateOnNewDocument", { source: `
window.__errs = [];
window.addEventListener("error", e => window.__errs.push("error: " + (e.error?.stack || e.message)));
window.addEventListener("unhandledrejection", e => window.__errs.push("rejection: " + (e.reason?.stack || e.reason)));
` });
await send("Runtime.enable");
await send("Log.enable");
await send("Page.enable");
await send("Page.navigate", { url });
await sleep(4000);
for (const expr of [
  "document.body.innerHTML",
  "document.getElementById('root')?.innerHTML.slice(0,600)",
  "document.documentElement.outerHTML.slice(0,400)",
  "(window.__errs||[]).join(' | ').slice(0,1500)", "document.querySelector('vite-error-overlay') ? 'overlay' : 'no-overlay'",
]) {
  const res = await send("Runtime.evaluate", { expression: expr, returnByValue: true });
  console.log("[probe]", expr, "=>", JSON.stringify(res.result?.value)?.slice(0, 900));
}
ws.close();
chrome.kill();
