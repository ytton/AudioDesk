// Opt-in real YuE2 smoke check: production executeMusic -> real audio.cpp -> saved WAV -> unloaded model.
// Node filesystem/HTTP adapters replace only Tauri IPC; generation and model lifetime use application code.
// Run: node scripts/verify-model-release.mjs
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { createServer } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appData = path.join(process.env.LOCALAPPDATA, "AudioDesk");
const record = JSON.parse(await fs.readFile(path.join(appData, "server-record.json"), "utf8"));
assert.match(record.exe, /audiocpp_server\.exe$/i, "Only use AudioDesk's recorded engine");
const config = JSON.parse(await fs.readFile(path.join(appData, "config.json"), "utf8"));
const taskId = `model-release-${Date.now()}`;
const outputRoot = path.join(root, "artifacts", taskId);
const port = await new Promise((resolve, reject) => {
  const probe = createNetServer();
  probe.on("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const selected = probe.address().port;
    probe.close(() => resolve(selected));
  });
});
const base = `http://127.0.0.1:${port}`;
const requests = [];
let loadedBeforeRelease = false;
let child;
let vite;
const engineLog = [];

async function engine(method, route, body, timeout = 900_000) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${(await response.text()).slice(0, 800)}`);
  return response.json();
}

try {
await fs.mkdir(outputRoot, { recursive: true });
const serverConfig = path.join(outputRoot, "server.json");
await fs.writeFile(serverConfig, JSON.stringify({
  backend: "cuda", device: 0, host: "127.0.0.1", port,
  idle_unload_ms: 0, lazy_load: true, max_loaded_models: 1,
  models: [], threads: 4, ui: false, ui_management: true,
  voice_dir: config.paths.voiceDir,
}));
child = spawn(record.exe, ["--config", serverConfig, "--no-ui", "--ui-management"], {
  cwd: path.dirname(record.exe), windowsHide: true,
  env: { ...process.env, PATH: [
    path.dirname(record.exe),
    "C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v13.3\\bin\\x64",
    "C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v13.3\\bin",
    process.env.PATH,
  ].join(";") },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", data => engineLog.push(String(data)));
child.stderr.on("data", data => engineLog.push(String(data)));
let spawnError;
child.on("error", error => { spawnError = error; });
for (let attempt = 0; ; attempt++) {
  if (spawnError) throw spawnError;
  if (child.exitCode !== null) throw new Error(`Isolated engine exited: ${engineLog.join("").slice(-2000)}`);
  try { if ((await engine("GET", "/health", undefined, 2000)).status === "ok") break; } catch {}
  if (attempt >= 60) throw new Error(`Isolated engine startup timeout: ${engineLog.join("").slice(-2000)}`);
  await new Promise(resolve => setTimeout(resolve, 500));
}
console.log(`Isolated engine ${base}, pid=${child.pid}; installed app is untouched`);
const health = await engine("GET", "/health");
assert.equal(health.status, "ok");
const before = await engine("GET", "/v1/models");
assert.ok(!before.data.some(model => model.loaded), "Refusing to interfere with an already-loaded model; run when engine is idle");

async function invoke(command, args = {}) {
  switch (command) {
    case "get_service_status":
      return { healthy: (await engine("GET", "/health")).status === "ok", lifecycle: "ready" };
    case "engine_json": {
      const req = args.req;
      console.log(`${req.method} ${req.path}`);
      if (req.path.includes("unload")) {
        const models = await engine("GET", "/v1/models");
        loadedBeforeRelease ||= models.data.some(model => model.id === "yue2_main_q8_0" && model.loaded);
      }
      const json = await engine(req.method, req.path, req.body, req.timeoutMs);
      requests.push(req.path);
      return { status: 200, json };
    }
    case "file_size":
      return fs.stat(args.path).then(stat => stat.size).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    case "get_app_info":
      return { paths: { cacheDir: path.join(outputRoot, "cache") } };
    case "ensure_dir":
      return fs.mkdir(args.path, { recursive: true });
    case "write_bytes":
      return fs.writeFile(args.path, Buffer.from(args.base64Data, "base64"));
    case "write_text":
      return fs.writeFile(args.path, args.text, "utf8");
    case "commit_pending": {
      const directory = path.join(args.resultsRoot, args.taskId);
      await fs.mkdir(directory, { recursive: true });
      for (const entry of await fs.readdir(args.pendingDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name !== "recovery.json") {
          await fs.copyFile(path.join(args.pendingDir, entry.name), path.join(directory, entry.name));
        }
      }
      const manifestPath = path.join(directory, "task.json");
      await fs.writeFile(manifestPath, JSON.stringify(args.manifest), "utf8");
      return {
        directory, manifestPath,
        audioPath: path.join(directory, args.primaryAudio),
        files: (await fs.readdir(directory)).map(name => path.join(directory, name)),
      };
    }
    default:
      throw new Error(`Unexpected native operation: ${command}`);
  }
}

const events = new EventTarget();
globalThis.window = {
  __TAURI_INTERNALS__: { invoke, convertFileSrc: filename => `asset://localhost/${encodeURIComponent(filename)}` },
  dispatchEvent: event => events.dispatchEvent(event),
};
const warnings = [];
events.addEventListener("model-release-warning", event => warnings.push(event.detail));
vite = await createServer({ root, server: { middlewareMode: true } });
  const { executeMusic } = await vite.ssrLoadModule("/src/lib/jobs.ts");
  const started = Date.now();
  const result = await executeMusic({
    id: taskId, kind: "music", title: "模型自动卸载验证", status: "running",
    snapshot: {
      packageId: "yue2_main_q8_0", mode: "simple", seed: 42,
      prompt: "cute cheerful pop, ukulele, light percussion, clear female vocal",
      lyrics: "[Verse 1]\n阳光落在小窗台\n猫咪伸个懒腰醒过来\n[Chorus]\n跟着微风摇摇摆\n今天也有小小的可爱",
      options: { cot: "off" },
    },
  }, { cancelled: () => false }, {
    paths: { modelsRoot: config.paths.modelsRoot, resultsDir: path.join(outputRoot, "results") },
    engine: { activeVersionDir: config.engine.activeVersionDir },
  });
  const wav = await fs.readFile(result.resultPath);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.ok(wav.length > 44, "Audio must contain actual samples");
  assert.ok(loadedBeforeRelease, "Model must have been loaded during actual generation");
  assert.equal(warnings.length, 0, "Automatic release must succeed");
  assert.ok(requests.includes("/v1/tasks/run"));
  const after = await engine("GET", "/v1/models");
  assert.ok(after.data.every(model => !model.loaded), "All models must be unloaded before executeMusic resolves");
  const report = {
    passed: true, engine: base, elapsedSeconds: (Date.now() - started) / 1000,
    audioPath: result.resultPath, audioBytes: wav.length, loadedBeforeRelease,
    modelsAfter: after.data.map(({ id, loaded }) => ({ id, loaded })), requests,
  };
  await fs.writeFile(path.join(outputRoot, "verification.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await vite?.close();
  if (child && child.exitCode === null) child.kill();
  await fs.writeFile(path.join(outputRoot, "engine.log"), engineLog.join(""));
}
