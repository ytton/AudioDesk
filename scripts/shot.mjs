// 通过 CDP 在 headless Chrome 里截图，用于验证界面布局。
// 用法：node scripts/shot.mjs <url> <out.png> [width] [height] [clickText1|clickText2...]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const [, , url, out, wArg, hArg, clickArg] = process.argv;
const width = Number(wArg || 1280);
const height = Number(hArg || 900);
const port = 9445;

mkdirSync(dirname(out), { recursive: true });
// profile 必须放在项目目录之外：Vite 会监听整个项目，Chrome 持续写 profile 会触发无限热重载
const profile = join(tmpdir(), "audiodesk-cdp-shot");
rmSync(profile, { recursive: true, force: true });

const chrome = spawn(CHROME, [
  `--remote-debugging-port=${port}`,
  "--headless=new",
  "--hide-scrollbars",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-background-networking",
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
if (!page) {
  console.error("找不到可用的页面 target");
  chrome.kill();
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg.result);
    pending.delete(msg.id);
  }
};
await new Promise((r) => { ws.onopen = r; });
const send = (method, params = {}) =>
  new Promise((r) => {
    const id = ++seq;
    pending.set(id, r);
    ws.send(JSON.stringify({ id, method, params }));
  });

await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
await send("Page.enable");
await send("Page.navigate", { url });
await sleep(2600);

for (const text of clickArg ? clickArg.split("|") : []) {
  const expression = `(() => {
    const wanted = ${JSON.stringify(text)};
    const nodes = [...document.querySelectorAll("button,a,div[role=tab],span")];
    const hit = nodes.find((node) => node.textContent.trim() === wanted);
    if (!hit) return "not found";
    hit.click();
    return "clicked " + hit.tagName;
  })()`;
  const result = await send("Runtime.evaluate", { expression, returnByValue: true });
  console.log(`click ${text}: ${result.result?.value}`);
  await sleep(1500);
}

const { data } = await send("Page.captureScreenshot", { format: "png" });
writeFileSync(out, Buffer.from(data, "base64"));
ws.close();
chrome.kill();
console.log("saved", out);
