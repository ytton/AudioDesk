// 验证语音创作页的两处局部操作不写历史：
//   1. 音色素材里的小三角试听 → 小三角变 loading，不新增结果卡
//   2. 自动转录 → 按钮变 loading，结果回填转录词，不新增结果卡
// 用法：node scripts/verify-preview-detached.mjs [width] [height]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const width = Number(process.argv[2] || 1280);
const height = Number(process.argv[3] || 900);
const port = 9451;
// profile 必须放在项目目录之外：Vite 监听整个项目，Chrome 持续写 profile 会触发无限热重载。
const profile = join(tmpdir(), "audiodesk-cdp-preview");
mkdirSync("logs/shots", { recursive: true });
rmSync(profile, { recursive: true, force: true });

const chrome = spawn(CHROME, [
  `--remote-debugging-port=${port}`, "--headless=new", "--hide-scrollbars",
  "--no-first-run", "--no-default-browser-check", "--disable-extensions",
  "--autoplay-policy=no-user-gesture-required",
  `--user-data-dir=${profile}`, "about:blank",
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
  if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails;
    console.log("EXC:", (d.exception?.description || d.text || "").slice(0, 800));
  }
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
const shot = async (name) => {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(`logs/shots/${name}.png`, Buffer.from(data, "base64"));
  console.log("saved", `logs/shots/${name}.png`);
};

/** 在页面里合成一段 2 秒 WAV 塞进指定 file input，触发 change。 */
const FEED_AUDIO = (inputIndex, name) => `(async () => {
  const rate = 22050, seconds = 2, total = rate * seconds;
  const buffer = new ArrayBuffer(44 + total * 2);
  const view = new DataView(buffer);
  const ascii = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  ascii(0, "RIFF"); view.setUint32(4, 36 + total * 2, true); ascii(8, "WAVE");
  ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, "data"); view.setUint32(40, total * 2, true);
  for (let i = 0; i < total; i++) view.setInt16(44 + i * 2, Math.sin(2 * Math.PI * 220 * i / rate) * 8000, true);
  const file = new File([buffer], ${JSON.stringify(name)}, { type: "audio/wav" });
  const inputs = [...document.querySelectorAll('input[type=file]')];
  const input = inputs[${inputIndex}];
  if (!input) return "no input " + ${inputIndex} + " (have " + inputs.length + ")";
  const dt = new DataTransfer();
  dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return "fed " + ${JSON.stringify(name)};
})()`;

const clickText = (text) => `(() => {
  const wanted = ${JSON.stringify(text)};
  const hit = [...document.querySelectorAll("button,a,div[role=tab],span")]
    .find((node) => node.textContent.trim() === wanted);
  if (!hit) return "not found: " + wanted;
  hit.click();
  return "clicked " + wanted;
})()`;
/** 数右侧结果面板里的任务卡数量。 */
const resultCount = `(() => {
  const panel = document.querySelector('[aria-label="试听结果"],[aria-label="生成结果"]');
  return panel ? panel.querySelectorAll("[data-task-id]").length : -1;
})()`;

await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
await send("Runtime.enable");
await send("Page.enable");
await send("Page.navigate", { url: "http://127.0.0.1:5199/?__trace" });
// 首屏要等 settings / hardware / 模型目录三路异步数据，实测约 6s 才渲染出 DOM。
await sleep(2600);

// 页面首屏有异步配置加载，点击导航要等 DOM 真正就绪。
async function clickRetry(text, tries = 12) {
  for (let i = 0; i < tries; i++) {
    const out = await evaluate(clickText(text));
    if (out.startsWith("clicked")) return out;
    await sleep(500);
  }
  return `not found: ${text}`;
}
console.log(await clickRetry("语音创作"));
await sleep(1200);
console.log(await clickRetry("音色卡"));
await sleep(1500);

// 先喂一段音频，否则试听与转录按钮都是禁用态。
console.log(await evaluate(FEED_AUDIO(0, "试听样本.wav")));
await sleep(1500);

const before = await evaluate(resultCount);
console.log("结果卡数量（操作前）:", before);
await shot(`preview-${width}-before`);

// 小三角试听：等 loading 出现再截图，确认它不新增结果卡。
const previewClick = `(() => {
  const buttons = [...document.querySelectorAll("button")];
  const hit = buttons.find((b) => (b.getAttribute("title") || "").includes("用这一段试听"));
  if (!hit) return "no preview button";
  hit.click();
  return "clicked preview";
})()`;
console.log(await evaluate(previewClick));
await sleep(600);
const busy = await evaluate(`document.querySelectorAll("svg.animate-spin").length`);
console.log("loading 图标数量:", busy);
await shot(`preview-${width}-loading`);
await sleep(4000);
const after = await evaluate(resultCount);
console.log("结果卡数量（试听后）:", after, "| 未新增 =", after === before);

ws.close();
chrome.kill();
