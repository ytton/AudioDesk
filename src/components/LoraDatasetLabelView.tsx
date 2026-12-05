import { convertFileSrc } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  FileText,
  FolderOpen,
  ListMusic,
  Loader2,
  Music2,
  Play,
  RefreshCw,
  Replace,
  Save,
  Search,
  Sparkles,
  Square,
  Tags,
  Wand2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  applyBatchCaptionOp,
  countLyricLines,
  isTrackLabelComplete,
  lrcPathForAudio,
  normalizeLyricSectionTags,
  parseLrcLyrics,
  previewTriggeredPrompt,
  scaleBpm,
  trackMissingReasons,
  YUE2_SECTION_TAGS,
  YUE2_STYLE_QUICK_TAGS,
} from "@/lib/loraLabeling";
import {
  checkLabelingModelsStatus,
  recognizeMusicLyricsDetailed,
  recognizeMusicLyricsWithSeparation,
  recognizeMusicStyle,
  type LabelingModelsStatus,
} from "@/lib/musicAnalysis";
import { AppError, native } from "@/lib/native";
import { queue } from "@/lib/queue";
import type { DatasetTrack, Settings } from "@/lib/types";
import { formatDuration } from "@/lib/utils";

type LabelScope = "unlabeled" | "selected" | "all";
type MergePolicy = "fill_missing" | "overwrite";
type TrackFilter = "all" | "pending" | "ready" | "instrumental";
type BatchToolTab = "none" | "tags" | "replace";

export function LoraDatasetLabelView(props: {
  settings: Settings;
  datasetDir: string;
  tracks: DatasetTrack[];
  runName: string;
  trigger: string;
  trainingRunning: boolean;
  onRunNameChange: (v: string) => void;
  onTriggerChange: (v: string) => void;
  onPickDataset: () => void;
  onRefreshDataset: () => void;
  onTrackUpdated: (track: DatasetTrack) => void;
  onTracksReplaced: (tracks: DatasetTrack[]) => void;
  onNeedModel: (packageId: string) => void;
  onNotice: (message: string) => void;
  onProceedToTrain: () => void;
}) {
  const [models, setModels] = useState<LabelingModelsStatus | null>(null);
  const [scope, setScope] = useState<LabelScope>("unlabeled");
  const [mergePolicy, setMergePolicy] = useState<MergePolicy>("fill_missing");
  const [wantStyle, setWantStyle] = useState(true);
  const [wantLyrics, setWantLyrics] = useState(true);
  const [wantVocalSep, setWantVocalSep] = useState(false);
  const [wantLrc, setWantLrc] = useState(true);

  const [batchLabeling, setBatchLabeling] = useState(false);
  const [batchProgress, setBatchProgress] = useState({ current: 0, total: 0, text: "" });
  const [batchErrors, setBatchErrors] = useState<string[]>([]);
  const stopRequestedRef = useRef(false);

  const [filter, setFilter] = useState<TrackFilter>("all");
  const [query, setQuery] = useState("");
  const [checkedPaths, setCheckedPaths] = useState<Set<string>>(() => new Set());
  const [selectedPath, setSelectedPath] = useState("");

  // 批量标签操作栏
  const [batchTool, setBatchTool] = useState<BatchToolTab>("none");
  const [batchTagsInput, setBatchTagsInput] = useState("");
  const [findText, setFindText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);

  // 当前选中单曲编辑状态
  const [editStyle, setEditStyle] = useState("");
  const [editGenre, setEditGenre] = useState("");
  const [editBpm, setEditBpm] = useState("");
  const [editKey, setEditKey] = useState("");
  const [editSig, setEditSig] = useState("");
  const [editLyrics, setEditLyrics] = useState("");
  const [editInst, setEditInst] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [singleBusy, setSingleBusy] = useState<"" | "style" | "lyrics" | "save">("");

  // 本地试听播放器
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playingPath, setPlayingPath] = useState("");
  const prevDownloadSigRef = useRef("");

  const refreshModels = useCallback(async () => {
    try {
      setModels(await checkLabelingModelsStatus(props.settings));
    } catch {
      // 忽略尚未初始化模型目录时的错误
    }
  }, [props.settings]);

  useEffect(() => {
    void refreshModels();
  }, [refreshModels]);

  // 模型管理或弹窗下载完打标模型后自动刷新就绪灯
  useEffect(() => {
    return queue.subscribe((tasks) => {
      const sig = tasks
        .filter((t) => t.kind === "download" && t.status === "completed")
        .map((t) => t.id)
        .join(",");
      if (sig && sig !== prevDownloadSigRef.current) {
        prevDownloadSigRef.current = sig;
        void refreshModels();
      }
    });
  }, [refreshModels]);

  const selectedTrack = useMemo(
    () => props.tracks.find((t) => t.audioPath === selectedPath) ?? props.tracks[0] ?? null,
    [props.tracks, selectedPath],
  );

  // 数据集变更时自动选中第一首并清理失效勾选
  useEffect(() => {
    const valid = new Set(props.tracks.map((t) => t.audioPath));
    setCheckedPaths((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const p of prev) {
        if (valid.has(p)) next.add(p);
        else changed = true;
      }
      return changed ? next : prev;
    });
    if (props.tracks.length && (!selectedPath || !valid.has(selectedPath))) {
      setSelectedPath(props.tracks[0].audioPath);
    } else if (!props.tracks.length) {
      setSelectedPath("");
    }
  }, [props.tracks, selectedPath]);

  // 同步当前选中曲目到编辑器
  useEffect(() => {
    if (!selectedTrack) {
      setEditStyle("");
      setEditGenre("");
      setEditBpm("");
      setEditKey("");
      setEditSig("");
      setEditLyrics("");
      setEditInst(false);
      setDirty(false);
      return;
    }
    setEditStyle(selectedTrack.style);
    setEditGenre(selectedTrack.genre);
    setEditBpm(selectedTrack.bpm);
    setEditKey(selectedTrack.key);
    setEditSig(selectedTrack.signature);
    setEditLyrics(selectedTrack.lyrics);
    setEditInst(selectedTrack.instrumental);
    setDirty(false);
  }, [selectedTrack]);

  const labeledCount = useMemo(
    () => props.tracks.filter(isTrackLabelComplete).length,
    [props.tracks],
  );
  const instrumentalCount = useMemo(
    () => props.tracks.filter((t) => t.instrumental).length,
    [props.tracks],
  );
  const lrcCount = useMemo(
    () => props.tracks.filter((t) => t.hasLrc).length,
    [props.tracks],
  );

  const filteredTracks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return props.tracks.filter((t) => {
      if (filter === "ready" && !isTrackLabelComplete(t)) return false;
      if (filter === "pending" && isTrackLabelComplete(t)) return false;
      if (filter === "instrumental" && !t.instrumental) return false;
      if (q && !`${t.fileName} ${t.style} ${t.genre} ${t.lyrics}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [props.tracks, filter, query]);

  const targetTracksForBatchEdit = useMemo(() => {
    if (checkedPaths.size > 0) {
      return props.tracks.filter((t) => checkedPaths.has(t.audioPath));
    }
    return props.tracks;
  }, [props.tracks, checkedPaths]);

  const findMatchCount = useMemo(() => {
    if (!findText) return 0;
    return targetTracksForBatchEdit.filter((t) => {
      if (caseSensitive) return t.style.includes(findText);
      return t.style.toLowerCase().includes(findText.toLowerCase());
    }).length;
  }, [targetTracksForBatchEdit, findText, caseSensitive]);

  const saveSingleTrack = useCallback(
    async (
      track: DatasetTrack,
      next: {
        style: string;
        genre: string;
        bpm: string;
        key: string;
        signature: string;
        lyrics: string;
        instrumental: boolean;
      },
      silent = false,
    ) => {
      await native.loraTrainSaveSidecar(track.audioPath, next.style, next.lyrics, next.instrumental, {
        genre: next.genre,
        bpm: next.bpm,
        key: next.key,
        signature: next.signature,
      });
      const updated: DatasetTrack = {
        ...track,
        style: next.style.replace(/\s+/g, " ").trim(),
        genre: next.genre.trim(),
        bpm: next.bpm.trim(),
        key: next.key.trim(),
        signature: next.signature.trim(),
        lyrics: next.instrumental ? "" : next.lyrics.trim(),
        instrumental: next.instrumental,
        hasSidecar: true,
      };
      props.onTrackUpdated(updated);
      if (!silent) {
        props.onNotice(`已保存「${track.fileName}」的训练标注（.txt + .yue2.txt）`);
      }
      return updated;
    },
    [props.onNotice, props.onTrackUpdated],
  );

  // Ctrl+S 快捷保存当前曲目
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && selectedTrack && dirty) {
        e.preventDefault();
        setSingleBusy("save");
        void saveSingleTrack(selectedTrack, {
          style: editStyle,
          genre: editGenre,
          bpm: editBpm,
          key: editKey,
          signature: editSig,
          lyrics: editLyrics,
          instrumental: editInst,
        })
          .then(() => setDirty(false))
          .catch((err) => props.onNotice(err instanceof Error ? err.message : String(err)))
          .finally(() => setSingleBusy(""));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedTrack, dirty, editStyle, editGenre, editBpm, editKey, editSig, editLyrics, editInst, saveSingleTrack, props.onNotice]);

  function togglePlayTrack(track: DatasetTrack) {
    const el = audioRef.current;
    if (selectedTrack?.audioPath !== track.audioPath) {
      setSelectedPath(track.audioPath);
      setPlayingPath(track.audioPath);
      requestAnimationFrame(() => {
        const player = audioRef.current;
        if (player) {
          player.currentTime = 0;
          void player.play().catch(() => undefined);
        }
      });
      return;
    }
    if (!el) return;
    if (!el.paused && playingPath === track.audioPath) {
      el.pause();
      setPlayingPath("");
    } else {
      setPlayingPath(track.audioPath);
      void el.play().catch(() => undefined);
    }
  }

  function toggleCheck(path: string) {
    setCheckedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function insertStyleTag(tag: string) {
    const next = applyBatchCaptionOp(editStyle, { kind: "append", tags: tag });
    setEditStyle(next);
    setDirty(true);
  }

  function insertLyricSection(tag: string) {
    const prefix = editLyrics.trim() ? `${editLyrics.trimEnd()}\n\n` : "";
    setEditLyrics(`${prefix}${tag}\n`);
    setDirty(true);
  }

  async function importSingleLrc(track: DatasetTrack) {
    try {
      const raw = await native.readText(lrcPathForAudio(track.audioPath));
      const cleaned = parseLrcLyrics(raw);
      if (!cleaned) {
        props.onNotice(`「${track.stem}.lrc」未解析出有效歌词行。`);
        return;
      }
      setEditLyrics(cleaned);
      setEditInst(false);
      setDirty(true);
      props.onNotice(`已从 ${track.stem}.lrc 导入 ${countLyricLines(cleaned)} 行歌词，请核对后保存。`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async function runSingleAiLabel(kind: "style" | "lyrics") {
    if (!selectedTrack) return;
    setSingleBusy(kind);
    try {
      if (kind === "style") {
        const recognized = await recognizeMusicStyle(selectedTrack.audioPath, props.settings);
        const nextStyle = recognized.style || recognized.caption || recognized.genre;
        const nextGenre = recognized.genre || editGenre;
        const nextInst = editInst || /\binstrumental\b|纯音乐|无人声/i.test(nextStyle);
        setEditStyle(nextStyle);
        setEditGenre(nextGenre);
        setEditInst(nextInst);
        await saveSingleTrack(
          selectedTrack,
          {
            style: nextStyle,
            genre: nextGenre,
            bpm: editBpm,
            key: editKey,
            signature: editSig,
            lyrics: editLyrics,
            instrumental: nextInst,
          },
          true,
        );
        setDirty(false);
        props.onNotice(`已完成「${selectedTrack.fileName}」曲风自动打标并保存。`);
      } else {
        const res = wantVocalSep
          ? await recognizeMusicLyricsWithSeparation(selectedTrack.audioPath, props.settings)
          : await recognizeMusicLyricsDetailed(selectedTrack.audioPath, props.settings);
        const nextLyrics = normalizeLyricSectionTags(res.lyrics.trim());
        setEditLyrics(nextLyrics);
        setEditInst(false);
        await saveSingleTrack(
          selectedTrack,
          {
            style: editStyle,
            genre: editGenre,
            bpm: editBpm,
            key: editKey,
            signature: editSig,
            lyrics: nextLyrics,
            instrumental: false,
          },
          true,
        );
        setDirty(false);
        props.onNotice(`已完成「${selectedTrack.fileName}」歌词识别（${countLyricLines(nextLyrics)} 行）并保存。`);
      }
    } catch (err) {
      if (err instanceof AppError && err.payload.code === "model_missing" && err.payload.details) {
        props.onNotice(err.message);
        props.onNeedModel(err.payload.details);
      } else {
        props.onNotice(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSingleBusy("");
    }
  }

  async function runBatchAutoLabel() {
    if (!props.tracks.length) {
      props.onNotice("请先选择歌曲文件夹。");
      return;
    }
    if (!wantStyle && !wantLyrics && !wantLrc) {
      props.onNotice("请至少勾选一项打标内容（曲风 / 歌词 / .lrc）。");
      return;
    }

    // 检查前置模型并在缺包时直接引导安装，不再静默跳过
    const latestModels = await checkLabelingModelsStatus(props.settings);
    setModels(latestModels);
    if (wantStyle && !latestModels.style.installed) {
      props.onNotice(`自动曲风打标需要先安装 ${latestModels.style.name}。`);
      props.onNeedModel(latestModels.style.packageId);
      return;
    }
    if (wantLyrics && !latestModels.asr.installed) {
      props.onNotice(`自动歌词识别需要先安装转录模型（推荐 ${latestModels.asr.name}）。`);
      props.onNeedModel(latestModels.asr.packageId);
      return;
    }
    if (wantLyrics && wantVocalSep && !latestModels.vocalSep.installed) {
      props.onNotice(`已勾选「先人声分离提纯」，需先安装 ${latestModels.vocalSep.name}。`);
      props.onNeedModel(latestModels.vocalSep.packageId);
      return;
    }

    const pool =
      scope === "selected"
        ? props.tracks.filter((t) => checkedPaths.has(t.audioPath))
        : scope === "unlabeled"
          ? props.tracks.filter((t) => !isTrackLabelComplete(t))
          : props.tracks;

    if (!pool.length) {
      props.onNotice(
        scope === "selected"
          ? "当前没有勾选曲目，请先勾选或切换范围。"
          : "范围内所有曲目都已完成标注（如需重打请切换「覆盖重打」）。",
      );
      return;
    }

    stopRequestedRef.current = false;
    setBatchLabeling(true);
    setBatchErrors([]);
    setBatchProgress({ current: 0, total: pool.length, text: "正在准备打标队列…" });

    let successCount = 0;
    const errors: string[] = [];

    try {
      for (let i = 0; i < pool.length; i += 1) {
        if (stopRequestedRef.current) {
          props.onNotice(`已中止自动打标（已完成 ${successCount}/${pool.length} 首）。`);
          break;
        }
        const track = pool[i];
        let style = track.style.trim();
        let genre = track.genre.trim();
        let lyrics = track.lyrics.trim();
        let instrumental = track.instrumental;
        const overwrite = mergePolicy === "overwrite";
        let changed = false;

        try {
          if (wantStyle && (overwrite || !style)) {
            setBatchProgress({
              current: i + 1,
              total: pool.length,
              text: `(${i + 1}/${pool.length}) 曲风识别：${track.fileName}`,
            });
            const recognized = await recognizeMusicStyle(track.audioPath, props.settings);
            style = recognized.style || recognized.caption || recognized.genre;
            if (recognized.genre && (overwrite || !genre)) {
              genre = recognized.genre;
            }
            if (!instrumental && /\binstrumental\b|纯音乐|无人声/i.test(style)) {
              instrumental = true;
            }
            changed = true;
          }

          if (stopRequestedRef.current) break;

          // 若勾选了优先读同名 .lrc 且存在 .lrc，先无耗导入
          if (wantLrc && track.hasLrc && !instrumental && (overwrite || !lyrics)) {
            try {
              const rawLrc = await native.readText(lrcPathForAudio(track.audioPath));
              const parsed = parseLrcLyrics(rawLrc);
              if (parsed) {
                lyrics = normalizeLyricSectionTags(parsed);
                changed = true;
              }
            } catch {
              // 忽略损坏的 lrc，继续走 ASR
            }
          }

          if (wantLyrics && !instrumental && (overwrite || !lyrics)) {
            setBatchProgress({
              current: i + 1,
              total: pool.length,
              text: `(${i + 1}/${pool.length}) ${wantVocalSep ? "人声分离 + 歌词识别" : "歌词识别"}：${track.fileName}`,
            });
            const res = wantVocalSep
              ? await recognizeMusicLyricsWithSeparation(track.audioPath, props.settings)
              : await recognizeMusicLyricsDetailed(track.audioPath, props.settings);
            lyrics = normalizeLyricSectionTags(res.lyrics.trim());
            changed = true;
          }

          if (changed) {
            await saveSingleTrack(
              track,
              {
                style,
                genre,
                bpm: track.bpm,
                key: track.key,
                signature: track.signature,
                lyrics,
                instrumental,
              },
              true,
            );
            successCount += 1;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${track.fileName}：${msg}`);
          setBatchErrors([...errors]);
          // 若遇到缺模型错误则立即停止循环，避免每首重复报错
          if (err instanceof AppError && err.payload.code === "model_missing") {
            if (err.payload.details) props.onNeedModel(err.payload.details);
            break;
          }
        }
      }
      if (!stopRequestedRef.current) {
        props.onNotice(
          errors.length
            ? `自动打标结束：成功 ${successCount} 首，${errors.length} 首需手动检查。`
            : `自动打标完成：共更新 ${successCount} 首曲目的 .txt 与 .yue2.txt 标注。`,
        );
      }
    } finally {
      setBatchLabeling(false);
      setBatchProgress({ current: 0, total: 0, text: "" });
    }
  }

  async function applyBatchMutation(
    label: string,
    transform: (track: DatasetTrack) => Promise<DatasetTrack | null>,
  ) {
    if (!targetTracksForBatchEdit.length) {
      props.onNotice("当前没有可操作的曲目。");
      return;
    }
    setBatchBusy(true);
    let updatedCount = 0;
    const nextList = [...props.tracks];
    try {
      for (const track of targetTracksForBatchEdit) {
        const next = await transform(track);
        if (!next) continue;
        await native.loraTrainSaveSidecar(next.audioPath, next.style, next.lyrics, next.instrumental, {
          genre: next.genre,
          bpm: next.bpm,
          key: next.key,
          signature: next.signature,
        });
        const idx = nextList.findIndex((item) => item.audioPath === next.audioPath);
        if (idx >= 0) nextList[idx] = { ...next, hasSidecar: true };
        updatedCount += 1;
      }
      props.onTracksReplaced(nextList);
      props.onNotice(`${label}：已更新 ${updatedCount} 首曲目。`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  }

  const triggeredPreview = useMemo(
    () => previewTriggeredPrompt(editStyle, props.trigger),
    [editStyle, props.trigger],
  );

  const missingCount = props.tracks.length - labeledCount;

  return (
    <div className="ad-label-shell">
      {/* 顶部双卡：左侧数据集信息，右侧 AI 自动打标引擎与批量控制 */}
      <div className="ad-label-top-grid">
        <section className="ad-music-section">
          <div className="ad-music-section-head">
            <div><FolderOpen /><span>数据集目录与触发词</span></div>
            <div className="flex items-center gap-1.5">
              {props.datasetDir && (
                <button
                  type="button"
                  className="ad-cue-toggle"
                  disabled={batchLabeling}
                  onClick={props.onRefreshDataset}
                  title="重新扫描文件夹与 sidecar 文件"
                >
                  <RefreshCw className="size-3" /> 重新扫描
                </button>
              )}
              <Button size="sm" variant="outline" disabled={batchLabeling || props.trainingRunning} onClick={props.onPickDataset}>
                <FolderOpen className="size-3.5" /> {props.datasetDir ? "更换文件夹" : "选择歌曲文件夹"}
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="ad-field">
              <span>数据集 / LoRA 名称</span>
              <Input
                value={props.runName}
                onChange={(e) => props.onRunNameChange(e.target.value)}
                placeholder="例如：my_indie_band"
                disabled={props.trainingRunning}
              />
            </label>
            <label className="ad-field">
              <span>触发词（Trigger · 自动注入训练条件）</span>
              <Input
                value={props.trigger}
                onChange={(e) => props.onTriggerChange(e.target.value)}
                placeholder="例如：sks_indie"
                disabled={props.trainingRunning}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/35 px-2.5 py-2 text-[11.5px]">
            <div className="min-w-0 flex-1">
              {props.datasetDir ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="max-w-[240px] truncate font-mono text-[11px] text-foreground" title={props.datasetDir}>
                    {props.datasetDir}
                  </span>
                  <span className={`ad-chip ${missingCount === 0 && props.tracks.length > 0 ? "ad-chip-success" : ""}`}>
                    已标完 {labeledCount}/{props.tracks.length}
                  </span>
                  {instrumentalCount > 0 && <span className="ad-chip">纯音乐 {instrumentalCount}</span>}
                  {lrcCount > 0 && <span className="ad-chip">发现 .lrc ×{lrcCount}</span>}
                </div>
              ) : (
                <span className="text-muted-foreground">尚未选择歌曲目录（支持 WAV/FLAC/MP3/M4A/AAC/OGG/OPUS，建议 8–20 首）</span>
              )}
            </div>
            <Button
              size="sm"
              variant={labeledCount > 0 && missingCount === 0 ? "default" : "outline"}
              disabled={!props.datasetDir}
              onClick={props.onProceedToTrain}
            >
              前往 ② 联合训练 <ArrowRight className="size-3.5" />
            </Button>
          </div>
        </section>

        <section className="ad-music-section">
          <div className="ad-music-section-head">
            <div><Wand2 /><span>AI 自动打标引擎（本地运行 · 可随时中止）</span></div>
            <button
              type="button"
              className="ad-cue-toggle"
              onClick={() => void refreshModels()}
              title="重新检测打标模型安装状态"
            >
              <RefreshCw className="size-3" /> 检测模型
            </button>
          </div>

          {/* 3 个本地打标模型状态灯 */}
          <div className="ad-label-models-row">
            <div className={`ad-label-model-pill ${models?.style.installed ? "is-ready" : "is-missing"}`}>
              <span className="ad-label-model-title">曲风识别</span>
              <span className="truncate text-[11px]">
                {models?.style.installed ? models.style.name : "未安装 MOSS 曲风包"}
              </span>
              {!models?.style.installed && (
                <button
                  type="button"
                  className="ad-label-install-btn"
                  onClick={() => props.onNeedModel(models?.style.packageId || "moss_music_style_q4")}
                >
                  <Download className="size-3" /> 安装
                </button>
              )}
            </div>

            <div className={`ad-label-model-pill ${models?.asr.installed ? "is-ready" : "is-missing"}`}>
              <span className="ad-label-model-title">歌词转录</span>
              <span className="truncate text-[11px]">
                {models?.asr.installed ? models.asr.name : "未安装 ASR 转录模型"}
              </span>
              {!models?.asr.installed && (
                <button
                  type="button"
                  className="ad-label-install-btn"
                  onClick={() => props.onNeedModel(models?.asr.packageId || "qwen3_asr_1_7b_q8_0")}
                >
                  <Download className="size-3" /> 安装
                </button>
              )}
            </div>

            <div className={`ad-label-model-pill ${models?.vocalSep.installed ? "is-ready" : ""}`}>
              <span className="ad-label-model-title">人声提纯（可选）</span>
              <span className="truncate text-[11px]">
                {models?.vocalSep.installed ? models.vocalSep.name : "未安装 BS-Roformer"}
              </span>
              {!models?.vocalSep.installed && (
                <button
                  type="button"
                  className="ad-label-install-btn"
                  onClick={() => props.onNeedModel(models?.vocalSep.packageId || "bs_roformer_q8_0")}
                >
                  <Download className="size-3" /> 安装
                </button>
              )}
            </div>
          </div>

          {/* 打标范围、策略与开关 */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-[126px]">
              <AppSelect
                value={scope}
                onValueChange={(v) => setScope(v as LabelScope)}
                disabled={batchLabeling}
                items={[
                  { value: "unlabeled", label: `仅未标完 (${missingCount})` },
                  { value: "selected", label: `仅勾选 (${checkedPaths.size})` },
                  { value: "all", label: `全部曲目 (${props.tracks.length})` },
                ]}
              />
            </div>
            <div className="w-[116px]">
              <AppSelect
                value={mergePolicy}
                onValueChange={(v) => setMergePolicy(v as MergePolicy)}
                disabled={batchLabeling}
                items={[
                  { value: "fill_missing", label: "仅补空白" },
                  { value: "overwrite", label: "覆盖重打" },
                ]}
              />
            </div>
            <label className="ad-label-check">
              <input type="checkbox" checked={wantStyle} disabled={batchLabeling} onChange={(e) => setWantStyle(e.target.checked)} />
              <span>曲风</span>
            </label>
            <label className="ad-label-check">
              <input type="checkbox" checked={wantLyrics} disabled={batchLabeling} onChange={(e) => setWantLyrics(e.target.checked)} />
              <span>歌词</span>
            </label>
            <label className="ad-label-check" title="开启后先分离人声再转写歌词，适合摇滚/电音/重编曲">
              <input
                type="checkbox"
                checked={wantVocalSep}
                disabled={batchLabeling || !wantLyrics}
                onChange={(e) => setWantVocalSep(e.target.checked)}
              />
              <span>先人声分离</span>
            </label>
            <label className="ad-label-check" title="若存在同名 .lrc 文件则直接清洗导入歌词">
              <input type="checkbox" checked={wantLrc} disabled={batchLabeling} onChange={(e) => setWantLrc(e.target.checked)} />
              <span>优先读 .lrc</span>
            </label>

            <div className="ml-auto flex items-center gap-1.5">
              {batchLabeling ? (
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={() => {
                    stopRequestedRef.current = true;
                    props.onNotice("正在停止当前打标队列（将在本首完成后停下）…");
                  }}
                >
                  <Square className="size-3.5" /> 停止打标
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={!props.tracks.length || props.trainingRunning}
                  onClick={() => void runBatchAutoLabel()}
                >
                  <Sparkles className="size-3.5" /> 开始批量打标
                </Button>
              )}
            </div>
          </div>

          {batchLabeling && batchProgress.total > 0 && (
            <div className="grid gap-1">
              <div className="flex items-center justify-between text-[11px] text-primary">
                <span className="flex items-center gap-1.5 truncate">
                  <Loader2 className="size-3 animate-spin" /> {batchProgress.text}
                </span>
                <span className="shrink-0 tabular-nums">
                  {Math.round((batchProgress.current / batchProgress.total) * 100)}%
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${Math.min(100, (batchProgress.current / batchProgress.total) * 100)}%` }}
                />
              </div>
            </div>
          )}

          {batchErrors.length > 0 && (
            <div className="max-h-16 overflow-y-auto rounded-md border border-amber-200 bg-amber-50/70 px-2.5 py-1.5 text-[11px] text-amber-900">
              {batchErrors.map((err, idx) => (
                <div key={idx} className="flex items-start gap-1">
                  <AlertTriangle className="mt-0.5 size-3 shrink-0" />
                  <span>{err}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* 批量操作条（有歌曲时显示） */}
      {props.tracks.length > 0 && (
        <section className="ad-label-batchbar">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="ad-cue-toggle"
              onClick={() => setCheckedPaths(new Set(props.tracks.map((t) => t.audioPath)))}
            >
              全选 ({props.tracks.length})
            </button>
            <button
              type="button"
              className="ad-cue-toggle"
              onClick={() =>
                setCheckedPaths(new Set(props.tracks.filter((t) => !isTrackLabelComplete(t)).map((t) => t.audioPath)))
              }
            >
              选未标完 ({missingCount})
            </button>
            {checkedPaths.size > 0 && (
              <button type="button" className="ad-cue-toggle" onClick={() => setCheckedPaths(new Set())}>
                清空勾选 ({checkedPaths.size})
              </button>
            )}
            <span className="mx-1 h-3.5 w-px bg-border" />
            <button
              type="button"
              className={`ad-cue-toggle ${batchTool === "tags" ? "is-active" : ""}`}
              onClick={() => setBatchTool((cur) => (cur === "tags" ? "none" : "tags"))}
            >
              <Tags className="size-3" /> 批量增删风格标签
            </button>
            <button
              type="button"
              className={`ad-cue-toggle ${batchTool === "replace" ? "is-active" : ""}`}
              onClick={() => setBatchTool((cur) => (cur === "replace" ? "none" : "replace"))}
            >
              <Replace className="size-3" /> 批量查找替换
            </button>
            {lrcCount > 0 && (
              <button
                type="button"
                className="ad-cue-toggle"
                disabled={batchBusy || batchLabeling}
                onClick={() =>
                  void applyBatchMutation("批量导入 .lrc 歌词", async (track) => {
                    if (!track.hasLrc) return null;
                    try {
                      const raw = await native.readText(lrcPathForAudio(track.audioPath));
                      const cleaned = parseLrcLyrics(raw);
                      if (!cleaned) return null;
                      return { ...track, lyrics: normalizeLyricSectionTags(cleaned), instrumental: false };
                    } catch {
                      return null;
                    }
                  })
                }
              >
                <FileText className="size-3" /> 批量导入 .lrc ({lrcCount})
              </button>
            )}
            <button
              type="button"
              className="ad-cue-toggle"
              disabled={batchBusy || batchLabeling}
              onClick={() =>
                void applyBatchMutation("规范化歌词段落标签", async (track) => {
                  if (track.instrumental || !track.lyrics.trim()) return null;
                  const normalized = normalizeLyricSectionTags(track.lyrics);
                  return normalized === track.lyrics ? null : { ...track, lyrics: normalized };
                })
              }
            >
              <ListMusic className="size-3" /> 规范歌词段落
            </button>
            <button
              type="button"
              className="ad-cue-toggle"
              disabled={batchBusy || batchLabeling}
              onClick={() =>
                void applyBatchMutation("批量设为纯音乐", async (track) =>
                  track.instrumental ? null : { ...track, instrumental: true, lyrics: "" },
                )
              }
            >
              设为纯音乐
            </button>
            <span className="ml-auto text-[11px] text-muted-foreground">
              作用对象：{checkedPaths.size > 0 ? `已勾选 ${checkedPaths.size} 首` : `全部 ${props.tracks.length} 首`}
            </span>
          </div>

          {batchTool === "tags" && (
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
              <Input
                className="min-w-[240px] flex-1"
                value={batchTagsInput}
                onChange={(e) => setBatchTagsInput(e.target.value)}
                placeholder="输入逗号分隔标签，如：Mandarin, warm female vocal, acoustic guitar"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={batchBusy || !batchTagsInput.trim()}
                onClick={() =>
                  void applyBatchMutation("批量前置风格标签", async (track) => {
                    const next = applyBatchCaptionOp(track.style, { kind: "prepend", tags: batchTagsInput });
                    return next === track.style ? null : { ...track, style: next };
                  })
                }
              >
                前置追加
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={batchBusy || !batchTagsInput.trim()}
                onClick={() =>
                  void applyBatchMutation("批量末尾追加标签", async (track) => {
                    const next = applyBatchCaptionOp(track.style, { kind: "append", tags: batchTagsInput });
                    return next === track.style ? null : { ...track, style: next };
                  })
                }
              >
                末尾追加
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={batchBusy || !batchTagsInput.trim()}
                onClick={() =>
                  void applyBatchMutation("批量移除风格标签", async (track) => {
                    const next = applyBatchCaptionOp(track.style, { kind: "remove", tags: batchTagsInput });
                    return next === track.style ? null : { ...track, style: next };
                  })
                }
              >
                批量移除
              </Button>
            </div>
          )}

          {batchTool === "replace" && (
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
              <Input
                className="min-w-[160px] flex-1"
                value={findText}
                onChange={(e) => setFindText(e.target.value)}
                placeholder="查找风格文本（如：rock）"
              />
              <Input
                className="min-w-[160px] flex-1"
                value={replaceText}
                onChange={(e) => setReplaceText(e.target.value)}
                placeholder="替换为（留空表示删除）"
              />
              <label className="ad-label-check">
                <input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.target.checked)} />
                <span>区分大小写</span>
              </label>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                命中 {findMatchCount} 首
              </span>
              <Button
                size="sm"
                disabled={batchBusy || !findText || findMatchCount === 0}
                onClick={() =>
                  void applyBatchMutation("批量查找替换风格描述", async (track) => {
                    const next = applyBatchCaptionOp(track.style, {
                      kind: "replace",
                      find: findText,
                      replaceWith: replaceText,
                      caseSensitive,
                    });
                    return next === track.style ? null : { ...track, style: next };
                  })
                }
              >
                应用替换
              </Button>
            </div>
          )}
        </section>
      )}

      {/* 主体：左列歌曲清单 + 右列全尺寸单曲精修面板 */}
      {!props.tracks.length ? (
        <div className="ad-label-empty">
          <button type="button" className="ad-music-upload max-w-[560px]" onClick={props.onPickDataset}>
            <FolderOpen />
            <span>第一步：选择要训练的歌曲文件夹</span>
            <small>
              建议准备 8–20 首同风格 / 同唱腔歌曲（支持 WAV / FLAC / MP3 / M4A / AAC / OGG / OPUS）。
              已有 .txt / .yue2.txt / .lrc 会自动加载，缺失项可一键自动打标并逐首试听精修。
            </small>
          </button>
        </div>
      ) : (
        <div className="ad-label-workspace">
          {/* 左：可过滤、可试听、可勾选的曲目清单 */}
          <section className="ad-label-list-pane">
            <div className="ad-label-list-head">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 pl-8 text-[12px]"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索曲名、风格或歌词…"
                />
              </div>
              <div className="flex items-center gap-1">
                {([
                  ["all", "全部"],
                  ["pending", `待标 ${missingCount}`],
                  ["ready", `已标 ${labeledCount}`],
                  ["instrumental", "纯音乐"],
                ] as [TrackFilter, string][]).map(([id, text]) => (
                  <button
                    key={id}
                    type="button"
                    className={`ad-cue-toggle ${filter === id ? "is-active" : ""}`}
                    onClick={() => setFilter(id)}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </div>

            <div className="ad-label-track-scroll tool-scroll">
              {filteredTracks.map((track) => {
                const isSelected = selectedTrack?.audioPath === track.audioPath;
                const ready = isTrackLabelComplete(track);
                const reasons = trackMissingReasons(track);
                const playing = playingPath === track.audioPath;
                const lines = track.instrumental ? 0 : countLyricLines(track.lyrics);
                return (
                  <div
                    key={track.audioPath}
                    className={`ad-label-track-item ${isSelected ? "is-selected" : ""}`}
                    onClick={() => setSelectedPath(track.audioPath)}
                  >
                    <input
                      type="checkbox"
                      checked={checkedPaths.has(track.audioPath)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleCheck(track.audioPath)}
                      aria-label={`勾选 ${track.fileName}`}
                    />
                    <button
                      type="button"
                      className={`ad-label-play-btn ${playing ? "is-playing" : ""}`}
                      title={playing ? "暂停试听" : "试听此曲"}
                      onClick={(e) => {
                        e.stopPropagation();
                        togglePlayTrack(track);
                      }}
                    >
                      {playing ? <Square className="size-3" /> : <Play className="size-3" />}
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className={`ad-train-dot ${ready ? "is-ok" : "is-warn"}`} />
                        <span className="truncate text-[12.5px] font-medium text-foreground">{track.fileName}</span>
                        {track.durationSec != null && (
                          <span className="shrink-0 tabular-nums text-[10.5px] text-muted-foreground">
                            {formatDuration(track.durationSec)}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="max-w-[200px] truncate">
                          {track.style || "（未填写风格描述）"}
                        </span>
                        <span>·</span>
                        <span>
                          {track.instrumental
                            ? "纯音乐"
                            : lines > 0
                              ? `${lines} 行歌词`
                              : "无歌词"}
                        </span>
                        {track.bpm && <span>· {track.bpm} BPM</span>}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <span className={`ad-chip ${ready ? "ad-chip-success" : ""}`}>
                        {ready ? (track.instrumental ? "纯音乐 ✓" : "已标完") : reasons.join("/")}
                      </span>
                      {track.hasLrc && <span className="font-mono text-[10px] text-primary">.lrc</span>}
                    </div>
                  </div>
                );
              })}
              {filteredTracks.length === 0 && (
                <p className="p-4 text-center text-[12px] text-muted-foreground">没有符合筛选条件的曲目。</p>
              )}
            </div>
          </section>

          {/* 右：全尺寸单曲精修面板 */}
          {selectedTrack && (
            <section className="ad-label-editor-pane tool-scroll">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Music2 className="size-4 shrink-0 text-primary" />
                  <h3 className="truncate text-[13.5px] font-semibold text-foreground">{selectedTrack.fileName}</h3>
                  {dirty && <span className="ad-chip text-warning">未保存</span>}
                  {!dirty && isTrackLabelComplete(selectedTrack) && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-success">
                      <CheckCircle2 className="size-3.5" /> 已同步 sidecar
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={Boolean(singleBusy) || batchLabeling}
                    onClick={() => void runSingleAiLabel("style")}
                  >
                    {singleBusy === "style" ? <Loader2 className="size-3.5 animate-spin" /> : <Wand2 className="size-3.5" />}
                    识别曲风
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={Boolean(singleBusy) || batchLabeling}
                    onClick={() => void runSingleAiLabel("lyrics")}
                  >
                    {singleBusy === "lyrics" ? <Loader2 className="size-3.5 animate-spin" /> : <FileText className="size-3.5" />}
                    识别歌词
                  </Button>
                  {selectedTrack.hasLrc && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={Boolean(singleBusy)}
                      onClick={() => void importSingleLrc(selectedTrack)}
                    >
                      导入 .lrc
                    </Button>
                  )}
                  <Button
                    size="sm"
                    disabled={singleBusy === "save"}
                    onClick={() => {
                      setSingleBusy("save");
                      void saveSingleTrack(selectedTrack, {
                        style: editStyle,
                        genre: editGenre,
                        bpm: editBpm,
                        key: editKey,
                        signature: editSig,
                        lyrics: editLyrics,
                        instrumental: editInst,
                      })
                        .then(() => setDirty(false))
                        .catch((err) => props.onNotice(err instanceof Error ? err.message : String(err)))
                        .finally(() => setSingleBusy(""));
                    }}
                  >
                    <Save className="size-3.5" /> 保存标注
                  </Button>
                </div>
              </div>

              {/* 本地试听播放器 */}
              <div className="ad-label-audio-bar">
                <audio
                  ref={audioRef}
                  key={selectedTrack.audioPath}
                  controls
                  preload="metadata"
                  src={convertFileSrc(selectedTrack.audioPath)}
                  onPlay={() => setPlayingPath(selectedTrack.audioPath)}
                  onPause={() => setPlayingPath((cur) => (cur === selectedTrack.audioPath ? "" : cur))}
                  onEnded={() => setPlayingPath("")}
                  className="h-8 w-full"
                />
              </div>

              {/* YuE2 一句式风格描述 */}
              <div className="grid gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-foreground">
                    YuE2 一句式风格描述（写入 <code>.yue2.txt</code> &amp; <code>.txt</code> caption）
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    建议包含：语种、流派、情绪、人声、主要乐器、BPM
                  </span>
                </div>
                <Textarea
                  rows={3}
                  className="min-h-[72px] text-[12px] leading-5"
                  value={editStyle}
                  onChange={(e) => {
                    setEditStyle(e.target.value);
                    setDirty(true);
                  }}
                  placeholder="例如：Mandarin, modern indie pop, warm emotional female vocal, acoustic guitar, soft piano, 96 BPM, studio mix"
                />
                <div className="ad-music-chips" aria-label="快捷插入风格标签">
                  {YUE2_STYLE_QUICK_TAGS.map((tag) => (
                    <button key={tag} type="button" onClick={() => insertStyleTag(tag)}>
                      + {tag}
                    </button>
                  ))}
                </div>
                {triggeredPreview && (
                  <div className="rounded-md border border-blue-100 bg-blue-50/55 px-2.5 py-1.5 text-[11px] text-slate-700">
                    <span className="font-medium text-primary">训练实际条件预览：</span>
                    <span className="font-mono">{triggeredPreview}</span>
                  </div>
                )}
              </div>

              {/* 结构化元数据（HOT-Step 6 字段） */}
              <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
                <label className="ad-field">
                  <span>流派 Genre</span>
                  <Input
                    value={editGenre}
                    onChange={(e) => {
                      setEditGenre(e.target.value);
                      setDirty(true);
                    }}
                    placeholder="indie pop"
                  />
                </label>
                <div className="ad-field">
                  <span>速度 BPM</span>
                  <div className="flex items-center gap-1">
                    <Input
                      value={editBpm}
                      onChange={(e) => {
                        setEditBpm(e.target.value);
                        setDirty(true);
                      }}
                      placeholder="96"
                    />
                    <button
                      type="button"
                      className="ad-cue-toggle px-1.5"
                      title="半速纠正（÷2）"
                      onClick={() => {
                        setEditBpm((cur) => scaleBpm(cur, 0.5));
                        setDirty(true);
                      }}
                    >
                      ½×
                    </button>
                    <button
                      type="button"
                      className="ad-cue-toggle px-1.5"
                      title="倍速纠正（×2）"
                      onClick={() => {
                        setEditBpm((cur) => scaleBpm(cur, 2));
                        setDirty(true);
                      }}
                    >
                      2×
                    </button>
                  </div>
                </div>
                <label className="ad-field">
                  <span>调性 Key</span>
                  <Input
                    value={editKey}
                    onChange={(e) => {
                      setEditKey(e.target.value);
                      setDirty(true);
                    }}
                    placeholder="C major"
                  />
                </label>
                <label className="ad-field">
                  <span>拍号 Signature</span>
                  <Input
                    value={editSig}
                    onChange={(e) => {
                      setEditSig(e.target.value);
                      setDirty(true);
                    }}
                    placeholder="4/4"
                  />
                </label>
              </div>

              {/* 歌词精修 */}
              <div className="grid gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-3">
                    <span className="text-[12px] font-medium text-foreground">
                      歌曲歌词（写入 <code>.txt</code> lyrics）
                    </span>
                    <label className="flex items-center gap-1.5 text-[11.5px] text-secondary">
                      <Switch
                        checked={editInst}
                        onCheckedChange={(v) => {
                          setEditInst(v);
                          setDirty(true);
                        }}
                        aria-label="纯音乐（无歌词）"
                      />
                      <span>纯音乐（无歌词）</span>
                    </label>
                  </div>
                  {!editInst && (
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] tabular-nums text-muted-foreground">
                        有效歌词 {countLyricLines(editLyrics)} 行
                      </span>
                      <button
                        type="button"
                        className="ad-cue-toggle"
                        onClick={() => {
                          setEditLyrics((cur) => normalizeLyricSectionTags(cur));
                          setDirty(true);
                        }}
                      >
                        规范段落标签
                      </button>
                    </div>
                  )}
                </div>

                {editInst ? (
                  <p className="rounded-md border border-dashed border-border px-3 py-2.5 text-[11.5px] text-muted-foreground">
                    已标记为纯音乐：训练时会自动设置 <code>is_instrumental: true</code> 并跳过歌词编码。
                  </p>
                ) : (
                  <>
                    <div className="ad-music-chips ad-section-chips" aria-label="插入歌词段落标签">
                      {YUE2_SECTION_TAGS.map((tag) => (
                        <button key={tag} type="button" onClick={() => insertLyricSection(tag)}>
                          {tag}
                        </button>
                      ))}
                    </div>
                    <Textarea
                      rows={9}
                      className="min-h-[190px] font-mono text-[12px] leading-5"
                      value={editLyrics}
                      onChange={(e) => {
                        setEditLyrics(e.target.value);
                        setDirty(true);
                      }}
                      placeholder={"[Verse]\n写下主歌歌词…\n\n[Chorus]\n写下副歌歌词…"}
                    />
                  </>
                )}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
