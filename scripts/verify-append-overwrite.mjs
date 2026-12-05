// 验证「补充到已有音色卡」时同名语气的处理：
//   - 与普通语气撞名 → 提示「将覆盖」，允许保存
//   - 与代表段撞名   → 提示错误，禁止保存
// 用法：node scripts/verify-append-overwrite.mjs [width] [height]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const width = Number(process.argv[2] || 1280);
const height = Number(process.argv[3] || 900);
const port = 9460;
// profile 必须放在项目目录之外：Vite 监听整个项目，Chrome 持续写 profile 会触发无限热重载。
const profile = join(tmpdir(), "audiodesk-cdp-append");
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
const clickByText = (text) => `(() => {
  const wanted = ${JSON.stringify(text)};
  const nodes = [...document.querySelectorAll("button,a,div[role=tab],span")];
  const hit = nodes.find((node) => node.textContent.trim() === wanted);
  if (!hit) return "not found: " + wanted;
  hit.click();
  return "clicked " + wanted;
})()`;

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

const setTone = (index, tone) => `(() => {
  const dialog = document.querySelector("[role=dialog]");
  const scope = dialog || document;
  const inputs = [...scope.querySelectorAll("input")].filter(i => (i.placeholder || "").includes("语气名"));
  const input = inputs[${index}];
  if (!input) return "no tone input " + ${index} + " (have " + inputs.length + ")";
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(input, ${JSON.stringify(tone)});
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return "set tone " + ${JSON.stringify(tone)};
})()`;

const dialogHint = `(() => {
  const dialog = document.querySelector("[role=dialog]");
  if (!dialog) return "no dialog";
  const hints = [...dialog.querySelectorAll("p")].map(p => p.textContent.trim()).filter(Boolean);
  const save = [...dialog.querySelectorAll("button")].find(b => /补充语气|新建音色卡/.test(b.textContent));
  return JSON.stringify({ hints, saveDisabled: save ? save.disabled : null });
})()`;

await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
await send("Page.enable");
await send("Page.navigate", { url: "http://127.0.0.1:5199/?__trace" });
await sleep(2800);

console.log(await evaluate(clickByText("语音创作")));
await sleep(900);
console.log(await evaluate(clickByText("音色卡")));
await sleep(1300);

// 先建一张含「平静（代表段）」+「生气」的卡，供后面补丁使用。
console.log(await evaluate(FEED_AUDIO(0, "平静.wav")));
await sleep(1200);
console.log(await evaluate(`(() => {
  const area = [...document.querySelectorAll("textarea")].find(a => (a.placeholder||"").includes("这段录音"));
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  setter.call(area, "你好"); area.dispatchEvent(new Event("input", { bubbles: true }));
  return "filled take1";
})()`));
await sleep(400);
console.log(await evaluate(clickByText("再加一段语气（1/6）")));
await sleep(600);
console.log(await evaluate(setTone(1, "生气")));
await sleep(400);
console.log(await evaluate(FEED_AUDIO(1, "生气.wav")));
await sleep(1000);
console.log(await evaluate(`(() => {
  const areas = [...document.querySelectorAll("textarea")].filter(a => (a.placeholder||"").includes("这段录音"));
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  setter.call(areas[areas.length - 1], "走开"); areas[areas.length - 1].dispatchEvent(new Event("input", { bubbles: true }));
  return "filled take2";
})()`));
await sleep(500);

console.log(await evaluate(clickByText("存成音色卡")));
await sleep(700);
console.log(await evaluate(`(() => {
  const input = [...document.querySelectorAll("[role=dialog] input")].find(i => (i.placeholder||"").includes("例如"));
  if (!input) return "no name input";
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(input, "覆盖测试卡"); input.dispatchEvent(new Event("input", { bubbles: true }));
  return "named";
})()`));
await sleep(400);
console.log(await evaluate(clickByText("新建音色卡")));
await sleep(1600);

// 再收集一段「生气」语气，去补丁到刚才那张卡 → 应该提示「将覆盖」。
console.log(await evaluate(FEED_AUDIO(0, "新生气.wav")));
await sleep(1200);
console.log(await evaluate(`(() => {
  const area = [...document.querySelectorAll("textarea")].find(a => (a.placeholder||"").includes("这段录音"));
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  setter.call(area, "滚出去"); area.dispatchEvent(new Event("input", { bubbles: true }));
  return "filled new take";
})()`));
await sleep(500);

console.log(await evaluate(clickByText("存成音色卡")));
await sleep(700);
console.log(await evaluate(clickByText("补充到已有音色卡")));
await sleep(500);

// 选中目标卡
console.log(await evaluate(`(() => {
  const dialog = document.querySelector("[role=dialog]");
  const trigger = [...dialog.querySelectorAll("button")].find(b => /选择音色|覆盖测试卡/.test(b.textContent));
  if (!trigger) return "no voice select";
  trigger.click();
  return "opened voice select";
})()`));
await sleep(600);
console.log(await evaluate(`(() => {
  const opts = [...document.querySelectorAll("[role=option],[data-radix-collection-item]")]
    .filter(n => n.textContent.includes("覆盖测试卡"));
  if (!opts.length) return "no option (found " + document.querySelectorAll("[role=option]").length + ")";
  opts[0].click();
  return "picked 覆盖测试卡";
})()`));
await sleep(700);

console.log("撞名普通语气 →", await evaluate(dialogHint));
await shot(`append-${width}-overwrite-hint`);

// 改成与代表段撞名 → 应该禁止保存
console.log(await evaluate(setTone(0, "平静")));
await sleep(600);
console.log("撞名代表段 →", await evaluate(dialogHint));
await shot(`append-${width}-primary-clash`);

ws.close();
chrome.kill();
