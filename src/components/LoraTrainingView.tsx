import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  FolderOpen,
  Layers,
  Music2,
  Play,
  RefreshCw,
  Sparkles,
  Square,
  Tags,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { unloadAll } from "@/lib/engineApi";
import { isTrackLabelComplete } from "@/lib/loraLabeling";
import { AppError, native, onEvent } from "@/lib/native";
import { queue } from "@/lib/queue";
import type {
  AppTask,
  DatasetTrack,
  HardwareInfo,
  LoraPair,
  LoraTrainEnvStatus,
  LoraTrainRecipe,
  LoraTrainSnapshot,
  SavedRunSummary,
  Settings,
  TrainingStepPoint,
} from "@/lib/types";

export const YUE2_LORA_TRAINER_PACK_ID = "yue2_lora_trainer_pack";

const DEFAULT_RECIPE: LoraTrainRecipe = {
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

const PIPELINE_STAGES: { id: string; label: string }[] = [
  { id: "latents", label: "VAE 编码" },
  { id: "codes", label: "语义码" },
  { id: "scores", label: "旋律谱" },
  { id: "prepare", label: "打包数据" },
  { id: "train", label: "联合训练" },
];

// 与 lora_train.rs 的 LoraTrainRecipe::resolved 保持一致
const PRESET_SAVES: Partial<Record<LoraTrainRecipe["preset"], number>> = { fast: 10, balanced: 10, thorough: 10 };

const PRESET_CARDS: { id: LoraTrainRecipe["preset"]; title: string; meta: string }[] = [
  { id: "fast", title: "快速试样", meta: "100 步 · LoKr 128" },
  { id: "balanced", title: "均衡推荐", meta: "200 步 · LoKr 128" },
  { id: "thorough", title: "深度精训", meta: "300 步 · 8 曲/步" },
  { id: "custom", title: "自定义", meta: "自由调参" },
];

function LossChart({ steps }: { steps: TrainingStepPoint[] }) {
  if (steps.length < 2) {
    return (
      <div className="ad-train-chart-empty">
        等待训练输出至少 2 步后自动绘制 AR CE / NAR MSE 实时曲线
      </div>
    );
  }
  const width = 520;
  const height = 148;
  const padL = 34;
  const padR = 12;
  const padT = 12;
  const padB = 22;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const minStep = steps[0].step;
  const maxStep = Math.max(steps[steps.length - 1].step, minStep + 1);
  const allVals = steps.flatMap((s) => [s.arCe, s.narMse]);
  const maxVal = Math.max(...allVals, 0.1) * 1.08;
  const minVal = Math.max(0, Math.min(...allVals) * 0.9);
  const rangeVal = Math.max(maxVal - minVal, 0.05);

  const sx = (step: number) => padL + ((step - minStep) / (maxStep - minStep)) * innerW;
  const sy = (val: number) => padT + innerH - ((val - minVal) / rangeVal) * innerH;

  const arPath = steps.map((s, i) => `${i === 0 ? "M" : "L"}${sx(s.step).toFixed(1)},${sy(s.arCe).toFixed(1)}`).join(" ");
  const narPath = steps.map((s, i) => `${i === 0 ? "M" : "L"}${sx(s.step).toFixed(1)},${sy(s.narMse).toFixed(1)}`).join(" ");
  const last = steps[steps.length - 1];

  return (
    <div className="ad-train-chart-wrap">
      <div className="ad-train-chart-legend">
        <span><i className="is-ar" /> AR CE {last.arCe.toFixed(3)}</span>
        <span><i className="is-nar" /> NAR MSE {last.narMse.toFixed(4)}</span>
        <span className="text-muted-foreground">AR KL {last.arKl.toFixed(3)}</span>
        {last.stepMs != null && (
          <span className="ml-auto tabular-nums text-muted-foreground">
            {(last.stepMs / 1000).toFixed(1)}s / 步
          </span>
        )}
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="ad-train-chart-svg" aria-label="AR 与 NAR 训练损失曲线">
        {[0, 0.5, 1].map((ratio) => {
          const y = padT + innerH * ratio;
          const v = maxVal - rangeVal * ratio;
          return (
            <g key={ratio}>
              <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="var(--line)" strokeDasharray="3 3" />
              <text x={padL - 5} y={y + 3.5} textAnchor="end" fontSize="9.5" fill="var(--ink-3)">
                {v.toFixed(2)}
              </text>
            </g>
          );
        })}
        <path d={arPath} fill="none" stroke="var(--speech)" strokeWidth="1.9" strokeLinejoin="round" />
        <path d={narPath} fill="none" stroke="var(--sfx)" strokeWidth="1.9" strokeLinejoin="round" />
        <text x={padL} y={height - 5} fontSize="9.5" fill="var(--ink-3)">Step {minStep}</text>
        <text x={width - padR} y={height - 5} textAnchor="end" fontSize="9.5" fill="var(--ink-3)">Step {maxStep}</text>
      </svg>
    </div>
  );
}

export function LoraTrainingView(props: {
  settings: Settings;
  datasetDir: string;
  tracks: DatasetTrack[];
  runName: string;
  trigger: string;
  onRunNameChange: (v: string) => void;
  onTriggerChange: (v: string) => void;
  onPickDataset: () => void;
  onGoLabeling: () => void;
  onNotice: (m: string) => void;
  onNeedModel: (packageId: string) => void;
  onLorasChanged: () => void;
  onApplyPair: (pair: LoraPair) => void;
}) {
  const [env, setEnv] = useState<LoraTrainEnvStatus | null>(null);
  const [hw, setHw] = useState<HardwareInfo | null>(null);
  const [snap, setSnap] = useState<LoraTrainSnapshot | null>(null);

  const [recipe, setRecipe] = useState<LoraTrainRecipe>(DEFAULT_RECIPE);
  const [unloadBeforeTrain, setUnloadBeforeTrain] = useState(true);
  const [busyAction, setBusyAction] = useState(false);
  const [cudaPercent, setCudaPercent] = useState<number | null>(null);
  const [packDownload, setPackDownload] = useState<AppTask | null>(null);
  const logsEndRef = useRef<HTMLDivElement>(null);
  const prevPackDownloadStatus = useRef<string>("");

  const refreshEnv = useCallback(async () => {
    try {
      const [status, currentSnap, hardware] = await Promise.all([
        native.loraTrainEnvStatus(),
        native.loraTrainStatus(),
        native.hardware().catch(() => null),
      ]);
      setEnv(status);
      setSnap(currentSnap);
      if (hardware) setHw(hardware);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    }
  }, [props.onNotice]);

  useEffect(() => {
    void refreshEnv();
    let unlisten: (() => void) | null = null;
    void onEvent<LoraTrainSnapshot>("lora-train-update", (next) => {
      setSnap(next);
      if (next.status !== "running") {
        void native.loraTrainEnvStatus().then(setEnv).catch(() => undefined);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [refreshEnv]);

  useEffect(() => {
    return queue.subscribe((tasks) => {
      const dl = tasks.find(
        (t) => t.kind === "download" && t.snapshot.packageId === YUE2_LORA_TRAINER_PACK_ID,
      ) ?? null;
      setPackDownload(dl);
      const nextStatus = dl?.status ?? "";
      if (nextStatus === "completed" && prevPackDownloadStatus.current && prevPackDownloadStatus.current !== "completed") {
        void refreshEnv();
      }
      prevPackDownloadStatus.current = nextStatus;
    });
  }, [refreshEnv]);

  useEffect(() => {
    if (snap?.status === "running") {
      // 只滚动日志框自身；scrollIntoView 会把整页一起拽走
      const box = logsEndRef.current?.parentElement;
      if (box) box.scrollTop = box.scrollHeight;
    }
  }, [snap?.logs.length, snap?.status]);

  const isRunning = snap?.status === "running";
  const cudaGpu = useMemo(
    () => hw?.gpus.find((g) => g.nvidia || /nvidia|rtx|gtx|quadro|tesla/i.test(`${g.vendor} ${g.name}`)) ?? hw?.gpus[0] ?? null,
    [hw],
  );
  const labeledCount = useMemo(
    () => props.tracks.filter(isTrackLabelComplete).length,
    [props.tracks],
  );
  const styledCount = useMemo(
    () => props.tracks.filter((t) => t.style.trim().length > 0).length,
    [props.tracks],
  );

  const checkpointCount =
    PRESET_SAVES[recipe.preset] ?? Math.max(1, Math.ceil(recipe.steps / Math.max(1, recipe.saveEvery)));

  async function startTraining(resumeRun?: SavedRunSummary) {
    if (!env?.packReady) {
      props.onNotice("请先安装 YuE2 联合 LoRA 训练套件（约 7.3 GB）。");
      props.onNeedModel(YUE2_LORA_TRAINER_PACK_ID);
      return;
    }
    if (!env.cudaRuntimeReady) {
      props.onNotice("训练器还缺显卡运行库，请先点「安装显卡运行库」。");
      return;
    }
    const targetDir = resumeRun ? resumeRun.datasetDir : props.datasetDir;
    if (!targetDir) {
      props.onNotice("请先在「数据集与打标」中选择歌曲文件夹并完成标注。");
      props.onGoLabeling();
      return;
    }
    if (!resumeRun && styledCount === 0) {
      props.onNotice("当前数据集还没有任何曲目完成风格打标，请先到「数据集与打标」完成标注再训练。");
      props.onGoLabeling();
      return;
    }
    setBusyAction(true);
    try {
      if (unloadBeforeTrain) {
        await unloadAll().catch(() => undefined);
      }
      const nextRecipe: LoraTrainRecipe = resumeRun
        ? {
            ...resumeRun.recipe,
            preset: "custom",
            steps: Math.max(resumeRun.recipe.steps + 100, (resumeRun.resumableStep ?? 0) + 100),
          }
        : recipe;
      const started = await native.loraTrainStart({
        name: resumeRun ? resumeRun.name : props.runName.trim() || "YuE2 LoRA",
        datasetDir: targetDir,
        trigger: resumeRun ? resumeRun.trigger : props.trigger.trim(),
        recipe: nextRecipe,
        resumeRunDir: resumeRun ? resumeRun.runDir : null,
      });
      setSnap(started);
      props.onNotice(resumeRun ? `已从第 ${resumeRun.resumableStep} 步继续训练「${resumeRun.name}」` : "YuE2 联合 LoRA 训练已启动");
    } catch (err) {
      if (err instanceof AppError && err.payload.code === "model_missing" && err.payload.details) {
        props.onNeedModel(err.payload.details);
      }
      props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  }

  async function installCuda() {
    setCudaPercent(0);
    const unlisten = await onEvent<number>("lora-cuda-progress", setCudaPercent);
    try {
      await native.loraTrainInstallCuda();
      props.onNotice("显卡运行库已就绪，可以开始训练。");
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      unlisten();
      setCudaPercent(null);
      await refreshEnv();
    }
  }

  async function cancelTraining() {
    setBusyAction(true);
    try {
      const next = await native.loraTrainCancel();
      setSnap(next);
      props.onNotice("已发送停止训练指令，已保存的检查点会保留在磁盘。");
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  }

  async function adoptAndMaybeApply(
    runDir: string,
    step: number,
    baseName: string,
    runTrigger: string,
    applyImmediately: boolean,
  ) {
    try {
      const pair = await native.loraTrainAdoptCheckpoint(
        runDir,
        step,
        `${baseName || "YuE2 LoRA"} step${step}`,
        runTrigger,
      );
      props.onLorasChanged();
      if (applyImmediately) {
        props.onApplyPair(pair);
      } else {
        props.onNotice(`已收入 LoRA 库：${pair.name}（AR + NAR 双轨）`);
      }
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async function deleteRun(run: SavedRunSummary) {
    try {
      await native.loraTrainDeleteRun(run.runDir);
      await refreshEnv();
      props.onNotice(`已删除训练记录「${run.name}」`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="ad-train-layout">
      {/* 左列：依赖检测 + 数据集制备 + 配方配置 */}
      <div className="cp-sheet">
      <div className="ad-train-col tool-scroll">
        <section className="ad-music-section">
          <div className="ad-music-section-head">
            <div><Cpu /><span>训练环境</span></div>
            <button
              type="button"
              className="ad-cue-toggle"
              onClick={() => void refreshEnv()}
              title="刷新环境与训练记录"
            >
              <RefreshCw className="size-3" /> 刷新
            </button>
          </div>
          <div className="ad-train-env-grid">
            <div className="ad-train-env-item">
              <span>检测显卡</span>
              <strong>
                {cudaGpu
                  ? `${cudaGpu.name}${cudaGpu.dedicatedBytes > 0 ? ` · ${(cudaGpu.dedicatedBytes / (1024 ** 3)).toFixed(0)} GB` : ""}`
                  : "需 NVIDIA CUDA 显卡（≥ 11 GB 显存）"}
              </strong>
            </div>
            <div className="ad-train-env-item">
              <span>训练套件状态</span>
              {env?.packReady ? (
                <strong className="inline-flex items-center gap-1 text-success">
                  <CheckCircle2 className="size-3.5" /> 已就绪（含训练器与底模）
                </strong>
              ) : (
                <strong className="text-warning">
                  未就绪{env ? `（缺 ${env.missingFiles.length} 项）` : ""}
                </strong>
              )}
            </div>
          </div>
          {env?.packReady && !env.cudaRuntimeReady && (
            <div className="cp-ask">
              <span>
                {cudaPercent != null
                  ? cudaPercent >= 100 ? "正在校验并解压显卡运行库…" : `正在下载显卡运行库 (${cudaPercent}%)`
                  : "训练器需要 CUDA 13 运行库才能使用显卡，本机没有找到（约 430 MB，来自 llama.cpp 官方发布）。"}
              </span>
              <Button size="sm" disabled={cudaPercent != null} onClick={() => void installCuda()}>
                <Download className="size-3.5" />
                {cudaPercent != null ? "安装中..." : "安装显卡运行库"}
              </Button>
            </div>
          )}
          {!env?.packReady && (
            <div className="cp-ask">
              <span>
                {packDownload && ["queued", "running"].includes(packDownload.status)
                  ? `正在下载训练套件：${packDownload.downloadMessage || "准备中..."}${packDownload.downloadPercent != null ? ` (${Math.round(packDownload.downloadPercent)}%)` : ""}`
                  : "首次训练需下载原生 CUDA 训练器 + INT8 训练底模 + 语义编码器（约 7.3 GB，支持断点续传）。"}
              </span>
              <Button
                size="sm"
                disabled={Boolean(packDownload && ["queued", "running"].includes(packDownload.status))}
                onClick={() => props.onNeedModel(YUE2_LORA_TRAINER_PACK_ID)}
              >
                <Download className="size-3.5" />
                {packDownload && ["queued", "running"].includes(packDownload.status) ? "下载中..." : "一键下载训练套件"}
              </Button>
            </div>
          )}
        </section>

        <section className="ad-music-section">
          <div className="ad-music-section-head">
            <div><Music2 /><span>数据集</span></div>
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="outline" disabled={isRunning} onClick={props.onGoLabeling}>
                <Tags className="size-3.5" /> 去打标
              </Button>
              <Button size="sm" variant="outline" disabled={isRunning} onClick={props.onPickDataset}>
                <FolderOpen className="size-3.5" /> {props.datasetDir ? "更换目录" : "选择目录"}
              </Button>
            </div>
          </div>

          {props.datasetDir ? (
            <div className="grid gap-2">
              <div className="ad-train-env-grid">
                <div className="ad-train-env-item">
                  <span>歌曲目录</span>
                  <strong className="truncate font-mono text-[12px]" title={props.datasetDir}>{props.datasetDir}</strong>
                </div>
                <div className="ad-train-env-item">
                  <span>打标完成度</span>
                  {props.tracks.length > 0 && labeledCount === props.tracks.length ? (
                    <strong className="inline-flex items-center gap-1 text-success">
                      <CheckCircle2 className="size-3.5" /> {labeledCount}/{props.tracks.length} 首已全部完整打标
                    </strong>
                  ) : (
                    <strong className="inline-flex items-center gap-1 text-warning">
                      <AlertTriangle className="size-3.5" /> 已标完 {labeledCount}/{props.tracks.length} 首（有风格 {styledCount} 首）
                    </strong>
                  )}
                </div>
              </div>
              {styledCount === 0 && (
                <div className="cp-ask">
                  <span>尚未打标的音频无法有效训练 LoRA。请先回到「数据集与打标」运行自动打标或填写风格与歌词。</span>
                  <Button size="sm" onClick={props.onGoLabeling}>去打标</Button>
                </div>
              )}
              {styledCount > 0 && labeledCount < props.tracks.length && (
                <p className="text-[12px] text-warning">
                  提示：仍有 {props.tracks.length - labeledCount} 首缺少完整风格或歌词标注；建议先补全再训练，或仅以已标注曲目继续。
                </p>
              )}
            </div>
          ) : (
            <p className="cp-note">还没有数据集。选一个歌曲文件夹，打标后就能训练。</p>
          )}
        </section>

        <section className="ad-music-section">
          <div className="ad-music-section-head">
            <div><Layers /><span>配方</span></div>
            <span className="text-[12px] text-muted-foreground">产出标准双轨 .safetensors</span>
          </div>

          <div className="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
            <label className="ad-field">
              <span>LoRA 名称</span>
              <Input
                value={props.runName}
                disabled={isRunning}
                onChange={(e) => props.onRunNameChange(e.target.value)}
                placeholder="例如：国风摇滚 / 专属女声"
              />
            </label>
            <label className="ad-field">
              <span>触发词</span>
              <Input
                value={props.trigger}
                disabled={isRunning}
                onChange={(e) => props.onTriggerChange(e.target.value)}
                placeholder="例如：my_band（创作时放风格开头）"
              />
            </label>
          </div>

          <div className="ad-train-presets" role="radiogroup" aria-label="训练配方预设">
            {PRESET_CARDS.map((p) => (
              <button
                key={p.id}
                type="button"
                disabled={isRunning}
                className={`ad-train-preset ${recipe.preset === p.id ? "is-active" : ""}`}
                onClick={() => setRecipe((prev) => ({ ...prev, preset: p.id }))}
              >
                <strong>{p.title}</strong>
                <span>{p.meta}</span>
              </button>
            ))}
          </div>

          <p className="text-[12px] text-muted-foreground">
            预计保存 {checkpointCount} 个检查点，约占 {checkpointCount} GB 磁盘（含续训数据，每个约 1 GB）；训练后可在历史记录里删除。
          </p>

          {recipe.preset === "custom" && (
            <div className="grid grid-cols-3 gap-2.5 border-t border-border/60 pt-2.5 max-[680px]:grid-cols-2">
              <label className="ad-field">
                <span>适配器类型</span>
                <AppSelect
                  value={recipe.adapter}
                  onValueChange={(v) => setRecipe((p) => ({ ...p, adapter: v === "lora" ? "lora" : "lokr" }))}
                  items={[
                    { value: "lokr", label: "LoKr（推荐）" },
                    { value: "lora", label: "标准 LoRA" },
                  ]}
                />
              </label>
              <label className="ad-field">
                <span>总更新步数</span>
                <Input
                  type="number"
                  min={10}
                  max={2000}
                  value={recipe.steps}
                  onChange={(e) => setRecipe((p) => ({ ...p, steps: Math.max(1, Number(e.target.value) || 200) }))}
                />
              </label>
              <label className="ad-field">
                <span>保存间隔（步）</span>
                <Input
                  type="number"
                  min={5}
                  max={500}
                  value={recipe.saveEvery}
                  onChange={(e) => setRecipe((p) => ({ ...p, saveEvery: Math.max(1, Number(e.target.value) || 20) }))}
                />
              </label>
              <label className="ad-field">
                <span>每步平均曲数</span>
                <Input
                  type="number"
                  min={1}
                  max={16}
                  value={recipe.gradAccum}
                  onChange={(e) => setRecipe((p) => ({ ...p, gradAccum: Math.max(1, Number(e.target.value) || 4) }))}
                />
              </label>
              <label className="ad-field">
                <span>{recipe.adapter === "lokr" ? "LoKr Dim" : "LoRA Rank"}</span>
                <Input
                  type="number"
                  min={4}
                  max={512}
                  value={recipe.adapter === "lokr" ? recipe.lokrDim : recipe.rank}
                  onChange={(e) => {
                    const n = Math.max(4, Number(e.target.value) || 64);
                    setRecipe((p) => (p.adapter === "lokr" ? { ...p, lokrDim: n } : { ...p, rank: n }));
                  }}
                />
              </label>
              <label className="ad-field">
                <span>学习率</span>
                <Input
                  type="number"
                  step="0.00001"
                  value={recipe.learningRate}
                  onChange={(e) => setRecipe((p) => ({ ...p, learningRate: Number(e.target.value) || 0.0001 }))}
                />
              </label>
            </div>
          )}

          <div className="ad-music-switch-row">
            <div>
              <strong>训练前自动卸载推理模型</strong>
              <span>释放推理显存，避免与 11GB+ 训练进程争抢显卡</span>
            </div>
            <Switch checked={unloadBeforeTrain} onCheckedChange={setUnloadBeforeTrain} aria-label="训练前卸载推理模型" />
          </div>
        </section>
      </div>
        <footer className="cp-foot">
          <p>{snap?.status === "running" ? `训练中 ${snap.currentStep}/${snap.totalSteps}` : !props.tracks.length ? "先选择歌曲文件夹" : styledCount === 0 ? "先完成打标" : `${styledCount} 首可用于训练`}</p>
            {isRunning ? (
              <Button variant="destructive" disabled={busyAction} onClick={() => void cancelTraining()}>
                <Square className="size-3.5" /> 停止训练（保留检查点）
              </Button>
            ) : (
              <Button disabled={busyAction || !props.tracks.length || styledCount === 0} onClick={() => void startTraining()}>
                <Play className="size-3.5" /> 开始联合训练 AR + NAR
              </Button>
            )}
        </footer>
      </div>

      {/* 右列：实时进度 + Loss 曲线 + 检查点入库 + 历史训练 */}
      <div className="ad-train-col tool-scroll">
        <section className="ad-music-section">
          <div className="ad-music-section-head">
            <div><Sparkles /><span>训练监控{snap?.runName ? ` · ${snap.runName}` : ""}</span></div>
            <span className={`ad-chip ${snap?.status === "completed" ? "ad-chip-success" : snap?.status === "failed" ? "ad-chip-danger" : ""}`}>
              {snap?.status === "running"
                ? `运行中 ${snap.currentStep}/${snap.totalSteps}`
                : snap?.status === "completed"
                  ? "已完成"
                  : snap?.status === "cancelled"
                    ? "已停止"
                    : snap?.status === "failed"
                      ? "失败"
                      : "待命"}
            </span>
          </div>

          <div className="ad-train-stepper">
            {PIPELINE_STAGES.map((st, idx) => {
              const active = snap?.status === "running" && snap.stage === st.id;
              const done =
                snap?.status === "completed" ||
                (snap != null && snap.stageTotal === 5 && snap.stageIndex > idx + 1) ||
                (snap != null && snap.stageTotal === 1 && st.id !== "train");
              return (
                <div key={st.id} className={`ad-train-step ${active ? "is-active" : done ? "is-done" : ""}`}>
                  <span>{idx + 1}</span>
                  <em>{st.label}</em>
                </div>
              );
            })}
          </div>

          {snap?.subStage && (
            <p className="text-[12px] text-secondary">{snap.subStage}</p>
          )}
          {snap?.error && (
            <p className="rounded-md border border-danger-line bg-danger-soft px-2.5 py-2 text-[12px] text-destructive">
              {snap.error}
            </p>
          )}

          <LossChart steps={snap?.steps ?? []} />

          {snap && snap.checkpoints.length > 0 && snap.runDir && (
            <div className="grid gap-1.5 border-t border-border/60 pt-2.5">
              <div className="flex items-center justify-between text-[12px] font-medium text-foreground">
                <span>本次已产出检查点（{snap.checkpoints.length}）</span>
                <span className="text-[12px] font-normal text-muted-foreground">可直接收入 LoRA 库或挂载试听</span>
              </div>
              <div className="grid gap-1.5">
                {snap.checkpoints.map((ck) => (
                  <div key={ck.step} className="ad-train-ckpt-row">
                    <div className="min-w-0 flex-1">
                      <strong className="text-[12px]">Step {ck.step}</strong>
                      <span className="ml-2 text-[12px] text-muted-foreground">AR + NAR 双轨 .safetensors</span>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void adoptAndMaybeApply(snap.runDir!, ck.step, snap.runName || "YuE2", snap.trigger, false)}
                    >
                      收入 LoRA 库
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => void adoptAndMaybeApply(snap.runDir!, ck.step, snap.runName || "YuE2", snap.trigger, true)}
                    >
                      挂载试听
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <details open={isRunning}>
            <summary className="cursor-pointer text-[12px] text-muted-foreground">
              实时训练日志（{snap?.logs.length ?? 0} 行）
            </summary>
            <div className="ad-train-log tool-scroll mt-2">
              {(snap?.logs.length ? snap.logs : ["暂无训练日志，选好歌曲文件夹并点击「开始联合训练」即可启动。"]).map((line, i) => (
                <div key={i}>{line}</div>
              ))}
              <div ref={logsEndRef} />
            </div>
          </details>
        </section>

        <section className="ad-music-section">
          <div className="ad-music-section-head">
            <div><Layers /><span>历史训练记录（{env?.runs.length ?? 0}）</span></div>
            {env?.runsDir && (
              <button
                type="button"
                className="ad-emotion-toggle"
                onClick={() => void native.openPath(env.runsDir).catch(() => undefined)}
              >
                打开目录
              </button>
            )}
          </div>
          {!env?.runs.length ? (
            <p className="text-[12px] text-muted-foreground">还没有保存的 YuE2 LoRA 训练记录。</p>
          ) : (
            <div className="grid gap-2">
              {env.runs.map((run) => (
                <div key={run.runDir} className="ad-train-run-card">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <strong className="truncate text-[13px] text-foreground">{run.name}</strong>
                        {run.trigger && <span className="ad-chip">触发词: {run.trigger}</span>}
                        <span className="ad-chip">{run.checkpoints.length} 个检查点</span>
                      </div>
                      <p className="mt-0.5 truncate text-[12px] text-muted-foreground" title={run.datasetDir}>
                        {run.datasetDir || run.runDir}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {run.resumableStep != null && !isRunning && (
                        <Button size="sm" variant="outline" onClick={() => void startTraining(run)}>
                          从 {run.resumableStep} 步续训
                        </Button>
                      )}
                      <button
                        type="button"
                        className="ad-tone-btn is-danger"
                        title="删除训练记录"
                        disabled={isRunning}
                        onClick={() => void deleteRun(run)}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  </div>
                  {run.checkpoints.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 border-t border-border/50 pt-2">
                      {run.checkpoints.slice(0, 6).map((ck) => (
                        <button
                          key={ck.step}
                          type="button"
                          className="ad-cue-chip is-take"
                          title={`将 Step ${ck.step} 的 AR+NAR LoRA 收入库并挂载到创作页`}
                          onClick={() => void adoptAndMaybeApply(run.runDir, ck.step, run.name, run.trigger, true)}
                        >
                          Step {ck.step} · 挂载试听
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
