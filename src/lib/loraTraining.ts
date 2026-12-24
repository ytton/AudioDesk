import { unloadAll } from "./engineApi";
import { hasActiveQueueTasks } from "./engineInstall";
import { isTrackLabelComplete, trackMissingReasons } from "./loraLabeling";
import { native } from "./native";
import type { LoraTrainRecipe, LoraTrainSnapshot } from "./types";

export const YUE2_LORA_TRAINER_PACK_ID = "yue2_lora_trainer_pack";

export const DEFAULT_LORA_RECIPE: LoraTrainRecipe = {
  preset: "balanced",
  adapter: "lokr",
  steps: 200,
  saveEvery: 20,
  gradAccum: 4,
  rank: 64,
  alpha: 256,
  lokrDim: 128,
  lokrFactor: 4,
  learningRate: 0.0001,
  seed: 42,
};

type Outcome = { ok: true; value: unknown } | { ok: false; error: string };

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const fail = (error: string): Outcome => ({ ok: false, error });

let runtimeInstall: { running: boolean; error: string | null } = { running: false, error: null };

/** 只给 agent 需要的进度，逐步损失和完整日志体积太大。 */
function progress(snap: LoraTrainSnapshot) {
  const last = snap.steps.at(-1);
  return {
    status: snap.status,
    name: snap.runName,
    runDir: snap.runDir,
    stage: snap.stage,
    stageIndex: snap.stageIndex,
    stageTotal: snap.stageTotal,
    currentStep: snap.currentStep,
    totalSteps: snap.totalSteps,
    loss: last?.loss ?? null,
    checkpoints: snap.checkpoints.map((item) => item.step),
    startedAt: snap.startedAt,
    finishedAt: snap.finishedAt,
    error: snap.error,
    recentLogs: snap.logs.slice(-5),
  };
}

async function scan(datasetDir: string): Promise<Outcome> {
  const tracks = await native.loraTrainScanDataset(datasetDir);
  return {
    ok: true,
    value: {
      datasetDir,
      total: tracks.length,
      labeled: tracks.filter(isTrackLabelComplete).length,
      tracks: tracks.map((track) => ({
        filePath: track.audioPath,
        durationSec: track.durationSec,
        style: track.style,
        genre: track.genre,
        bpm: track.bpm,
        key: track.key,
        signature: track.signature,
        lyrics: track.lyrics,
        instrumental: track.instrumental,
        missing: trackMissingReasons(track),
      })),
    },
  };
}

async function label(datasetDir: string, args: Record<string, unknown>): Promise<Outcome> {
  const filePath = text(args.filePath);
  // 只允许改扫描得到的歌曲，避免在任意位置写标注文件
  const track = (await native.loraTrainScanDataset(datasetDir)).find((item) => item.audioPath.toLowerCase() === filePath.toLowerCase());
  if (!track) return fail(`数据集里没有这首歌：${filePath || "（空）"}。请用 action="scan" 返回的 filePath。`);
  const pick = (key: "style" | "lyrics" | "genre" | "bpm" | "key" | "signature") =>
    args[key] == null ? track[key] : String(args[key]).trim();
  const instrumental = typeof args.instrumental === "boolean" ? args.instrumental : track.instrumental;
  await native.loraTrainSaveSidecar(track.audioPath, pick("style"), pick("lyrics"), instrumental, {
    genre: pick("genre"),
    bpm: pick("bpm"),
    key: pick("key"),
    signature: pick("signature"),
  });
  const saved = { style: pick("style"), lyrics: pick("lyrics"), instrumental };
  return { ok: true, value: { filePath: track.audioPath, missing: trackMissingReasons(saved) } };
}

async function start(datasetDir: string, args: Record<string, unknown>): Promise<Outcome> {
  const env = await native.loraTrainEnvStatus();
  if (!env.packReady) {
    return fail(`还没有安装 YuE2 LoRA 训练套件（约 7.3 GB）。征得用户同意后调用 download_model(packageId="${YUE2_LORA_TRAINER_PACK_ID}")。`);
  }
  if (!env.cudaRuntimeReady) return fail('训练器还缺显卡运行库，请先调用 action="install_runtime"，再用 action="status" 等它就绪。');
  if ((await native.loraTrainStatus()).status === "running") return fail('已有训练在进行，请用 action="status" 查看进度，或先 action="cancel"。');
  if (hasActiveQueueTasks()) return fail("还有生成任务在排队或运行，训练会抢占显存，请等它们结束后再开始。");
  const tracks = await native.loraTrainScanDataset(datasetDir);
  if (!tracks.length) return fail("这个文件夹里没有可训练的歌曲。");
  if (!tracks.some((track) => track.style.trim())) return fail('还没有歌曲写了风格描述，请先用 action="label" 给每首歌标注 style 和 lyrics。');
  const preset = text(args.preset) || DEFAULT_LORA_RECIPE.preset;
  if (!["fast", "balanced", "thorough"].includes(preset)) return fail(`未知 preset：${preset}（可用 fast / balanced / thorough）`);
  await unloadAll().catch(() => undefined);
  const snap = await native.loraTrainStart({
    name: text(args.name) || "YuE2 LoRA",
    datasetDir,
    trigger: text(args.trigger),
    recipe: { ...DEFAULT_LORA_RECIPE, preset: preset as LoraTrainRecipe["preset"] },
    resumeRunDir: null,
  });
  return { ok: true, value: progress(snap) };
}

async function adopt(args: Record<string, unknown>): Promise<Outcome> {
  const env = await native.loraTrainEnvStatus();
  const runDir = text(args.runDir) || (await native.loraTrainStatus()).runDir || "";
  const run = env.runs.find((item) => item.runDir.toLowerCase() === runDir.toLowerCase());
  if (!run) return fail(`没有找到训练记录：${runDir || "（空）"}。请用 action="status" 查看 runs。`);
  // 历史记录按步数从大到小排，不能按位置取“最后一个”
  const latest = run.checkpoints.length ? Math.max(...run.checkpoints.map((item) => item.step)) : undefined;
  const step = typeof args.step === "number" ? args.step : latest;
  if (step == null || !run.checkpoints.some((item) => item.step === step)) {
    return fail(`没有第 ${step ?? "?"} 步的检查点，可选：${run.checkpoints.map((item) => item.step).join("、") || "无"}`);
  }
  const pair = await native.loraTrainAdoptCheckpoint(run.runDir, step, text(args.name) || `${run.name || "YuE2 LoRA"} step${step}`, run.trigger);
  return { ok: true, value: { ...pair, message: "已收入 LoRA 库，可把 arPath / narPath 传给 submit_music 的 arLora / narLora。" } };
}

/** MCP 工具 manage_lora_training：扫描、标注、训练、收入库，和 LoRA 训练页走同一套后端。 */
export async function manageLoraTraining(args: Record<string, unknown>): Promise<Outcome> {
  const action = text(args.action) || "status";
  const datasetDir = text(args.datasetDir);
  if (["scan", "label", "start"].includes(action) && !datasetDir) return fail("缺少 datasetDir 参数（歌曲文件夹的绝对路径）");
  switch (action) {
    case "status": {
      const [env, snap] = await Promise.all([native.loraTrainEnvStatus(), native.loraTrainStatus()]);
      return {
        ok: true,
        value: {
          packReady: env.packReady,
          runtimeReady: env.cudaRuntimeReady,
          runtimeInstall,
          training: progress(snap),
          runs: env.runs.map((run) => ({
            name: run.name,
            trigger: run.trigger,
            datasetDir: run.datasetDir,
            runDir: run.runDir,
            createdAt: run.createdAt,
            checkpoints: run.checkpoints.map((item) => item.step),
          })),
        },
      };
    }
    case "scan":
      return scan(datasetDir);
    case "label":
      return label(datasetDir, args);
    case "install_runtime": {
      if ((await native.loraTrainEnvStatus()).cudaRuntimeReady) return { ok: true, value: { runtimeReady: true } };
      if (!runtimeInstall.running) {
        runtimeInstall = { running: true, error: null };
        void native.loraTrainInstallCuda().then(
          () => (runtimeInstall = { running: false, error: null }),
          (err: unknown) => (runtimeInstall = { running: false, error: err instanceof Error ? err.message : String(err) }),
        );
      }
      return { ok: true, value: { started: true, message: '正在后台安装显卡运行库，用 action="status" 查看 runtimeReady。' } };
    }
    case "start":
      return start(datasetDir, args);
    case "cancel":
      return { ok: true, value: progress(await native.loraTrainCancel()) };
    case "adopt":
      return adopt(args);
    default:
      return fail(`未知 action：${action}（可用 status / scan / label / install_runtime / start / cancel / adopt）`);
  }
}
