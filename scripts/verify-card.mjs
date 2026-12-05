// 语音创作「音色卡」模式的可视化验证：填两段语气 → 打开保存对话框。
// 用法：node scripts/verify-card.mjs [width] [height]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const width = Number(process.argv[2] || 1280);
const height = Number(process.argv[3] || 900);
const port = 9446;
// profile 必须放在项目目录之外：Vite 会监听整个项目，Chrome 持续写 profile 会触发无限热重载
const profile = join(tmpdir(), "audiodesk-cdp-verify");
mkdirSync("logs/shots", { recursive: true });
rmSync(profile, { recursive: true, force: true });

const chrome = spawn(CHROME, [
  `--remote-debugging-port=${port}`,
  "--headless=new",
  "--hide-scrollbars",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--autoplay-policy=no-user-gesture-required",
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

/** 在页面里合成一段 2 秒 220Hz 的 WAV 并塞进指定 file input，触发 change。 */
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

await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
await send("Page.enable");
await send("Page.navigate", { url: "http://127.0.0.1:5199/?__trace" });
await sleep(2600);

console.log(await evaluate(clickByText("语音创作")));
await sleep(900);
console.log(await evaluate(clickByText("音色卡")));
await sleep(1200);

// 第 1 段：填音频 + 转录词
console.log(await evaluate(FEED_AUDIO(0, "陈千语-平静.wav")));
await sleep(1500);
console.log(await evaluate(`(() => {
  const areas = [...document.querySelectorAll("textarea")];
  const target = areas.find(a => a.placeholder.includes("这段录音"));
  if (!target) return "no textarea";
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  setter.call(target, "怎么样？我有没有打破最快晋升记录？");
  target.dispatchEvent(new Event("input", { bubbles: true }));
  return "filled take1";
})()`));
await sleep(600);

// 第 2 段：再加一段语气，填音频与转录词
console.log(await evaluate(clickByText("再加一段语气（1/6）")));
await sleep(900);
console.log(await evaluate(`(() => {
  const inputs = [...document.querySelectorAll("input[list=ad-tone-presets]")];
  const target = inputs[1];
  if (!target) return "no tone input 2";
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(target, "生气");
  target.dispatchEvent(new Event("input", { bubbles: true }));
  return "set tone 生气";
})()`));
await sleep(500);
console.log(await evaluate(FEED_AUDIO(1, "陈千语-生气.wav")));
await sleep(1500);
console.log(await evaluate(`(() => {
  const areas = [...document.querySelectorAll("textarea")].filter(a => a.placeholder.includes("这段录音"));
  const target = areas[1];
  if (!target) return "no textarea 2";
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  setter.call(target, "滚开，我不想再听你解释。");
  target.dispatchEvent(new Event("input", { bubbles: true }));
  return "filled take2";
})()`));
await sleep(700);

await shot(`card-${width}x${height}-filled`);

// 打开保存对话框，验证「新建 / 补充」二选一引导
console.log(await evaluate(clickByText("存成音色卡")));
await sleep(900);
await shot(`card-${width}x${height}-save`);

// 切到「补充到已有音色卡」分支
console.log(await evaluate(`(() => {
  const append = document.querySelectorAll(".ad-save-option")[1];
  if (!append) return "no append option";
  append.click();
  return "clicked append";
})()`));
await sleep(700);
await shot(`card-${width}x${height}-append`);

// 重新打开保存对话框，走「新建」分支落库，验证音色库能立刻看到新卡
console.log(await evaluate(clickByText("取消")));
await sleep(600);
await shot(`card-${width}x${height}-cancelled`);
console.log(await evaluate(clickByText("存成音色卡")));
await sleep(1200);
await shot(`card-${width}x${height}-reopened`);
console.log(await evaluate(`(() => {
  const dialog = document.querySelector("[role=dialog]");
  if (!dialog) return "no dialog";
  const inputs = [...dialog.querySelectorAll("input")];
  return "n=" + inputs.length + " ph=" + JSON.stringify(inputs.map(i => i.placeholder));
})()`));
console.log(await evaluate(`(() => {
  const input = [...document.querySelectorAll("[role=dialog] input")].find(i => i.placeholder.includes("陈千语"));
  if (!input) return "no name input";
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(input, "陈千语");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return "named";
})()`));
await sleep(400);
console.log(await evaluate(clickByText("新建音色卡")));
await sleep(1800);
await shot(`card-${width}x${height}-saved`);

// 确认音色库里出现了这张新卡
console.log(await evaluate(clickByText("音色库")));
await sleep(1600);
await shot(`card-${width}x${height}-library`);

ws.close();
chrome.kill();
