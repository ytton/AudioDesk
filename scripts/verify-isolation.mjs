// 验证语音页三个模式的结果列表互相隔离。
// 用法：node scripts/verify-isolation.mjs [width] [height]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const width = Number(process.argv[2] || 1400);
const height = Number(process.argv[3] || 900);
const port = 9448;
const profile = "logs/cdp-isolation";
mkdirSync("logs/shots", { recursive: true });
rmSync(profile, { recursive: true, force: true });

const chrome = spawn(CHROME, [
  `--remote-debugging-port=${port}`,
  "--headless=new",
  "--hide-scrollbars",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  `--user-data-dir=${process.cwd()}/${profile}`,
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
if (!page) { console.error("no page target"); chrome.kill(); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); }
};
await new Promise((r) => { ws.onopen = r; });
const send = (method, params = {}) => new Promise((r) => {
  const id = ++seq;
  pending.set(id, r);
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || "evaluate failed");
  return res.result?.value;
};
const clickByText = (text) => `(() => {
  const wanted = ${JSON.stringify(text)};
  const nodes = [...document.querySelectorAll("button,a,div[role=tab],span")];
  const hit = nodes.find((node) => node.textContent.trim() === wanted);
  if (!hit) return "not found: " + wanted;
  hit.click();
  return "clicked " + wanted;
})()`;
const shot = async (name) => {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  const path = `logs/shots/${name}.png`;
  writeFileSync(path, Buffer.from(data, "base64"));
  console.log("saved", path);
};
/** 读出结果面板里所有任务卡的 id、状态与标题，用于判断是否串台。 */
const readResults = `(() => {
  const panel = document.querySelector('[aria-label="生成结果"],[aria-label="试听结果"]');
  if (!panel) return { panel: null };
  const cards = [...panel.querySelectorAll("[data-task-id]")].map(card => ({
    id: card.dataset.taskId.slice(0, 12),
    status: card.dataset.taskStatus,
    title: card.querySelector("h4")?.textContent || "",
  }));
  return { panel: panel.getAttribute("aria-label"), count: cards.length, cards };
})()`;

await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
await send("Page.enable");
await send("Page.navigate", { url: "http://127.0.0.1:5199/?__trace" });
await sleep(3000);

// 首屏渲染有延迟，点击需要重试直到目标出现。
const clickWhenReady = async (text, tries = 25) => {
  for (let i = 0; i < tries; i++) {
    const result = await evaluate(clickByText(text));
    if (!String(result).startsWith("not found")) return result;
    await sleep(300);
  }
  return `timeout: ${text}`;
};

console.log(await clickWhenReady("语音创作"));
await sleep(1000);

for (const mode of ["文字配音", "音色卡", "声音设计"]) {
  console.log(await clickWhenReady(mode));
  await sleep(1200);
  console.log(mode, "→", JSON.stringify(await evaluate(readResults)));
  await shot(`isolation-${width}x${height}-${mode}`);
}

ws.close();
chrome.kill();
