import "@/styles/compose.css";
import {
  FolderOpen,
  Music2,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { LoraDatasetLabelView } from "@/components/LoraDatasetLabelView";
import { LoraTrainingView } from "@/components/LoraTrainingView";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { isTrackLabelComplete } from "@/lib/loraLabeling";
import { openContextMenu } from "@/lib/contextMenu";
import { revealFile } from "@/lib/fileActions";
import { native, onEvent } from "@/lib/native";
import type {
  DatasetTrack,
  LoraEntry,
  LoraInventory,
  LoraPair,
  LoraTrainSnapshot,
  Settings,
} from "@/lib/types";
import { formatBytes } from "@/lib/utils";

export type MusicLoraSeed =
  | { kind: "pair"; pair: LoraPair }
  | { kind: "single"; item: LoraEntry };

type LoraTab = "dataset" | "train" | "library";

const LORA_FILTER = [["LoRA 权重", ["safetensors", "pt", "ckpt", "bin"]]] as [string, string[]][];

function roleLabel(role: string) {
  if (role === "ar") return "AR 规划";
  if (role === "nar") return "NAR 声学";
  return "通用 / 单轨";
}

function roleClass(role: string) {
  if (role === "ar") return "is-ar";
  if (role === "nar") return "is-nar";
  return "is-generic";
}

function parentDir(path: string) {
  return path.replace(/[\\/][^\\/]+$/, "");
}

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

export function LoraPage(props: {
  settings: Settings;
  onNotice: (message: string) => void;
  onNeedModel: (packageId: string) => void;
  onApplyToMusic: (seed: MusicLoraSeed) => void;
}) {
  const [tab, setTab] = useState<LoraTab>("dataset");
  const [inventory, setInventory] = useState<LoraInventory>({ dir: "", items: [], pairs: [] });
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<{ name: string; run: () => Promise<void> } | null>(null);

  // ① 数据集与打标 ↔ ② 联合训练共享的数据集状态
  const [datasetDir, setDatasetDir] = useState("");
  const [tracks, setTracks] = useState<DatasetTrack[]>([]);
  const [runName, setRunName] = useState("");
  const [trigger, setTrigger] = useState("");
  const [trainingRunning, setTrainingRunning] = useState(false);

  const refreshLoras = useCallback(async () => {
    try {
      setInventory(await native.listLoras());
    } catch {
      // 模型目录尚未就绪时忽略
    }
  }, []);

  useEffect(() => {
    void refreshLoras();
  }, [refreshLoras, props.settings.paths.modelsRoot]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void native.loraTrainStatus().then((snap) => {
      const running = snap.status === "running";
      setTrainingRunning(running);
      if (running) setTab("train");
    }).catch(() => undefined);
    void onEvent<LoraTrainSnapshot>("lora-train-update", (snap) => {
      setTrainingRunning(snap.status === "running");
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  const refreshDataset = useCallback(
    async (dirOverride?: string) => {
      const target = dirOverride ?? datasetDir;
      if (!target) return;
      try {
        const scanned = await native.loraTrainScanDataset(target);
        setTracks(scanned);
        if (!scanned.length) {
          props.onNotice("该目录下未找到 WAV/FLAC/MP3/M4A/AAC/OGG/OPUS 音频文件。");
        }
      } catch (err) {
        props.onNotice(err instanceof Error ? err.message : String(err));
      }
    },
    [datasetDir, props.onNotice],
  );

  const pickDataset = useCallback(async () => {
    const dir = await native.pickFolder("选择包含歌曲音频的数据集文件夹");
    if (!dir) return;
    setDatasetDir(dir);
    const folderName = dir.split(/[\\/]/).filter(Boolean).pop() || "my_style";
    setRunName((cur) => cur.trim() || folderName);
    setTrigger((cur) => {
      if (cur.trim()) return cur;
      return folderName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 20) || "custom_style";
    });
    await refreshDataset(dir);
  }, [refreshDataset]);

  const handleTrackUpdated = useCallback((updated: DatasetTrack) => {
    setTracks((prev) => prev.map((item) => (item.audioPath === updated.audioPath ? updated : item)));
  }, []);

  async function importSingleLora() {
    try {
      const picked = await native.pickFile("导入 LoRA / LoKr 权重文件到 AudioDesk LoRA 库", LORA_FILTER);
      if (!picked) return;
      setBusy(true);
      const added = await native.importLora(picked);
      await refreshLoras();
      props.onNotice(`已导入 LoRA：${added.name}（识别角色：${roleLabel(added.role)}）`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeLoraPair(pair: LoraPair) {
    try {
      const dir = parentDir(pair.arPath);
      await native.deleteLora(dir);
      await refreshLoras();
      props.onNotice(`已删除双轨 LoRA「${pair.name}」`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async function removeLoraItem(item: LoraEntry) {
    try {
      await native.deleteLora(item.path);
      await refreshLoras();
      props.onNotice(`已删除 LoRA 文件「${item.fileName}」`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    }
  }

  const labeledCount = useMemo(() => tracks.filter(isTrackLabelComplete).length, [tracks]);
  const totalCount = inventory.pairs.length + inventory.items.filter((i) => !i.pairGroup).length;

  return (
    <div className="ad-lora-page-shell">
      <div className="ad-lora-page-bar">
        <div className="ad-lora-page-tabs" role="tablist" aria-label="LoRA 训练阶段">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "dataset"}
            onClick={() => setTab("dataset")}
          >
            数据集与打标
            {tracks.length > 0 && (
              <span className={`ad-lora-tab-count ${labeledCount === tracks.length ? "is-ok" : ""}`}>
                {labeledCount}/{tracks.length}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "train"}
            onClick={() => setTab("train")}
          >
            训练
            {trainingRunning && (
              <span className="size-2 shrink-0 animate-pulse rounded-full bg-success" title="训练进行中" />
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "library"}
            onClick={() => {
              setTab("library");
              void refreshLoras();
            }}
          >
            LoRA 库
            {totalCount > 0 && <span className="ad-lora-tab-count">{totalCount}</span>}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void importSingleLora()}>
            <Plus className="size-3.5" /> 导入 LoRA
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void native.openLoraDir().catch((err) => props.onNotice(err instanceof Error ? err.message : String(err)))}
          >
            <FolderOpen className="size-3.5" /> 目录
          </Button>
        </div>
      </div>

      {/* ① 数据集与打标工作台（保持挂载不丢勾选/播放状态） */}
      <div className={tab === "dataset" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
        <LoraDatasetLabelView
          settings={props.settings}
          datasetDir={datasetDir}
          tracks={tracks}
          runName={runName}
          trigger={trigger}
          trainingRunning={trainingRunning}
          onRunNameChange={setRunName}
          onTriggerChange={setTrigger}
          onPickDataset={() => void pickDataset()}
          onRefreshDataset={() => void refreshDataset()}
          onTrackUpdated={handleTrackUpdated}
          onTracksReplaced={setTracks}
          onNeedModel={props.onNeedModel}
          onNotice={props.onNotice}
          onProceedToTrain={() => setTab("train")}
        />
      </div>

      {/* ② 联合训练与监控（保持挂载不丢日志与 Loss 曲线） */}
      <div className={tab === "train" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
        <LoraTrainingView
          settings={props.settings}
          datasetDir={datasetDir}
          tracks={tracks}
          runName={runName}
          trigger={trigger}
          onRunNameChange={setRunName}
          onTriggerChange={setTrigger}
          onPickDataset={() => void pickDataset()}
          onGoLabeling={() => setTab("dataset")}
          onNotice={props.onNotice}
          onNeedModel={props.onNeedModel}
          onLorasChanged={() => void refreshLoras()}
          onApplyPair={(pair) => props.onApplyToMusic({ kind: "pair", pair })}
        />
      </div>

      {/* ③ 本地 LoRA 库 */}
      {tab === "library" && (
        <div className="ad-lora-lib-scroll tool-scroll">
          <section className="ad-music-section">
            <div className="ad-music-section-head">
              <div><Sparkles /><span>双轨配对 LoRA（YuE2 AR + NAR 联合套组）</span></div>
              <button type="button" className="ad-cue-toggle" onClick={() => void refreshLoras()}>
                <RefreshCw className="size-3" /> 刷新
              </button>
            </div>
            {inventory.pairs.length === 0 ? (
              <p className="ad-music-hint">
                暂无双轨配对 LoRA。完成联合训练后点击任意检查点的「收入 LoRA 库」，或在 LoRAs 目录下创建子文件夹放入成对的 AR / NAR <code>.safetensors</code> 即可自动识别。
              </p>
            ) : (
              <div className="ad-lora-pair-grid">
                {inventory.pairs.map((pair) => (
                  <div key={pair.group} className="ad-lora-pair-card" onContextMenu={(event) => openContextMenu(event, { label: `${pair.name} 的操作`, entries: [
                    { id: "apply", label: "挂载去写歌", icon: Music2, run: () => props.onApplyToMusic({ kind: "pair", pair }) },
                    { id: "reveal", label: "打开文件所在位置", icon: FolderOpen, run: () => revealFile(pair.arPath) },
                    "separator",
                    { id: "remove", label: "删除双轨 LoRA…", icon: Trash2, danger: true, run: () => setRemoving({ name: pair.name, run: () => removeLoraPair(pair) }) },
                  ] })}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-semibold text-foreground">{pair.name}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-muted-foreground">
                          <span className="ad-lora-role-pill is-ar">AR + NAR</span>
                          {pair.trigger && (
                            <span className="rounded bg-accent px-1.5 py-0.5 font-mono text-[11px] text-primary">
                              触发词: {pair.trigger}
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="ad-tone-btn is-danger"
                        title="从本地 LoRA 库删除该双轨目录"
                        onClick={() => setRemoving({ name: pair.name, run: () => removeLoraPair(pair) })}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                    <div className="grid gap-1 rounded-md bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                      <div className="truncate" title={pair.arPath}>AR: {fileName(pair.arPath)}</div>
                      <div className="truncate" title={pair.narPath}>NAR: {fileName(pair.narPath)}</div>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <span className="text-[12px] text-muted-foreground">{pair.updatedAt}</span>
                      <Button size="sm" onClick={() => props.onApplyToMusic({ kind: "pair", pair })}>
                        <Music2 className="size-3.5" /> 挂载去写歌
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="ad-music-section">
            <div className="ad-music-section-head">
              <div><SlidersHorizontal /><span>全部本地权重文件（{inventory.items.length}）</span></div>
              <span className="truncate font-mono text-[12px] text-muted-foreground" title={inventory.dir}>
                {inventory.dir || "未配置模型目录"}
              </span>
            </div>
            {inventory.items.length === 0 ? (
              <p className="ad-music-hint">
                本地 LoRAs 目录还是空的。可以点击右上角「导入 LoRA」导入社区下载的 YuE2 / ACE-Step <code>.safetensors</code>，或从「数据集与打标」开始用自己的歌曲训练专属 LoRA。
              </p>
            ) : (
              <div className="ad-lora-file-list">
                {inventory.items.map((item) => (
                  <div key={item.path} className="ad-lora-file-row" onContextMenu={(event) => openContextMenu(event, { label: `${item.name} 的操作`, entries: [
                    { id: "apply", label: "挂载去写歌", icon: Music2, run: () => props.onApplyToMusic({ kind: "single", item }) },
                    { id: "reveal", label: "打开文件所在位置", icon: FolderOpen, run: () => revealFile(item.path) },
                    "separator",
                    { id: "remove", label: "删除文件…", icon: Trash2, danger: true, run: () => setRemoving({ name: item.fileName, run: () => removeLoraItem(item) }) },
                  ] })}>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`ad-lora-role-pill ${roleClass(item.role)}`}>{roleLabel(item.role)}</span>
                        <span className="truncate text-[13px] font-medium text-foreground">{item.name}</span>
                        {item.trigger && (
                          <span className="rounded bg-accent px-1.5 py-0.5 font-mono text-[11px] text-primary">
                            {item.trigger}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">
                        <span className="truncate font-mono" title={item.path}>{item.fileName}</span>
                        <span>· {formatBytes(item.sizeBytes)}</span>
                        {item.updatedAt && <span>· {item.updatedAt}</span>}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => props.onApplyToMusic({ kind: "single", item })}
                      >
                        <Music2 className="size-3.5" /> 去写歌挂载
                      </Button>
                      <button
                        type="button"
                        className="ad-tone-btn is-danger"
                        title="删除此 LoRA 文件"
                        onClick={() => setRemoving({ name: item.fileName, run: () => removeLoraItem(item) })}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
      <Dialog open={Boolean(removing)} onOpenChange={(open) => { if (!open) setRemoving(null); }}>
        <DialogContent>
          <DialogTitle>删除「{removing?.name}」？</DialogTitle>
          <DialogDescription>权重文件会从磁盘上删除，不能恢复。已经生成的歌曲不受影响。</DialogDescription>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setRemoving(null)}>保留</Button>
            <Button variant="destructive" onClick={() => { void removing?.run(); setRemoving(null); }}>删除文件</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
