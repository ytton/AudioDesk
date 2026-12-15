import { getCurrentWebview } from "@tauri-apps/api/webview";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Check, Copy, CornerUpLeft, Download, FileAudio, FolderOpen, X } from "lucide-react";
import { useEffect, useMemo, useState, useRef } from "react";
import { PackageSelect } from "@/components/PackageSelect";
import { RecordButton } from "@/components/RecordButton";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AUDIO_EXTS, hasAudioExt } from "@/lib/audioPrep";
import { packageById } from "@/lib/catalog";
import { modelsForOperation } from "@/lib/modelDefaults";
import { useModelSelection } from "@/lib/useModelSelection";
import { usePersistedDraft } from "@/lib/drafts";
import { executeAudio } from "@/lib/jobs";
import { audioTask, modelFamilyItems, preferredInstalledPackage } from "@/lib/modelOptions";
import { native } from "@/lib/native";
import { notifyIfHidden, queue } from "@/lib/queue";
import { resultActionError } from "@/lib/taskResults";
import type { AppTask, AudioTool, ReusePayload, Settings, VoiceEntry } from "@/lib/types";
import { LANGUAGE_OPTIONS, withCurrentOption } from "@/lib/uiOptions";
import { useInstalledModels } from "@/lib/useInstalledModels";
import { formatDuration } from "@/lib/utils";

const tools: { id: AudioTool; label: string }[] = [
  { id: "asr", label: "转录" },
  { id: "vc", label: "声音转换" },
  { id: "separate", label: "分离" },
  { id: "enhance", label: "增强降噪" },
  { id: "align", label: "对齐与分析" },
];

export function AudioPage(props: {
  settings: Settings;
  tool: AudioTool;
  onTool: (t: AudioTool) => void;
  voices: VoiceEntry[];
  onNotice: (m: string) => void;
  onNeedModel: (packageId: string) => void;
  onRetry: (task: AppTask) => void;
  onReuse?: (task: AppTask) => void;
  reuse?: ReusePayload | null;
  onReuseConsumed?: () => void;
}) {
  const available = useMemo(() => modelsForOperation(props.tool), [props.tool]);
  const draft = usePersistedDraft("audio", props.tool, {
    familyId: "",
    packageId: "",
    modelDefault: "",
    file: "",
    files: [] as string[],
    language: "",
    knownText: "",
    targetVoice: "",
    builtin: false,
  });
  const { installed, ready: installedReady, error: installedError } = useInstalledModels(props.settings.paths.modelsRoot, available);
  const { family, pkg } = useModelSelection(available, installed, draft.data, props.settings.modelDefaults?.[props.tool] || "", draft.ready && installedReady,
    selection => draft.patch({ ...selection, ...(props.tool === "enhance" && selection.modelDefault ? { builtin: false } : {}) }));

  useEffect(() => {
    if (!props.reuse || props.reuse.page !== "audio" || !draft.ready) return;
    if (props.reuse.tool && props.reuse.tool !== props.tool) {
      props.onTool(props.reuse.tool);
      return;
    }
    const s = props.reuse.snapshot;
    draft.setData((prev) => ({
      ...prev,
      familyId: String(s.family || prev.familyId),
      packageId: String(s.packageId || prev.packageId),
      modelDefault: props.settings.modelDefaults?.[props.tool] || "",
      file: String(s.file ?? prev.file),
      files: Array.isArray(s.files) ? (s.files as string[]) : prev.files,
      language: String(s.language ?? prev.language),
      knownText: String(s.knownText ?? prev.knownText),
      targetVoice: String(s.targetVoice ?? prev.targetVoice),
      builtin: Boolean(s.builtin ?? prev.builtin),
    }));
    props.onReuseConsumed?.();
  }, [props.reuse, props.tool, draft.ready]);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent(event => {
      if (!active || event.payload.type !== "drop") return;
      const exts = props.tool === "asr" ? AUDIO_EXTS : ["wav"];
      const paths = event.payload.paths.filter(path => hasAudioExt(path, exts));
      if (!paths.length) { props.onNotice(props.tool === "asr" ? "请选择音频文件（WAV / MP3 / FLAC 等）" : "请选择 WAV 文件"); return; }
      const current = draftRef.current;
      current.patch({ file: paths.at(-1) || "", files: Array.from(new Set([...current.data.files, ...paths])) });
    }).then(stop => { if (active) unlisten = stop; else stop(); }).catch(err => props.onNotice(`拖放暂不可用，请选择文件：${err instanceof Error ? err.message : String(err)}`));
    return () => { active = false; unlisten?.(); };
  }, [props.tool]);

  async function pick() {
    const p = await native.pickFile(
      "选择音频",
      props.tool === "asr"
        ? [["音频文件", [...AUDIO_EXTS]]]
        : [["WAV", ["wav"]]],
    );
    if (p) {
      const files = Array.from(new Set([...(draft.data.files as string[]), p, draft.data.file].filter(Boolean) as string[]));
      draft.patch({ file: p, files });
    }
  }

  function run() {
    if (!draft.ready) return;
    const files = ((draft.data.files as string[]) || []).filter(Boolean);
    const inputs = files.length ? files : draft.data.file ? [String(draft.data.file)] : [];
    if (!inputs.length) {
      props.onNotice(props.tool === "asr" ? "请选择音频文件（WAV / MP3 / FLAC 等，会自动转换为 16kHz 单声道）" : "请选择 WAV 文件。");
      return;
    }
    const useBuiltin = props.tool === "enhance" && (draft.data.builtin || available.length === 0);
    if (!useBuiltin && (!family || !pkg)) {
      props.onNotice("没有支持该工具的已声明模型，请先安装对应模型。增强可使用内置峰值归一化。");
      return;
    }
    if (!useBuiltin && pkg && !installed.has(pkg.id)) {
      props.onNeedModel(pkg.id);
      return;
    }
    for (const file of inputs) {
      const snapshot = {
        tool: props.tool,
        family: family?.family,
        packageId: pkg?.id,
        precision: pkg?.precision,
        file,
        language: draft.data.language,
        knownText: draft.data.knownText,
        targetVoice: draft.data.targetVoice,
        builtin: useBuiltin,
      };
      queue.enqueue(props.tool, `${tools.find((t) => t.id === props.tool)?.label ?? props.tool} ${file.split(/[\\/]/).pop()}`, snapshot, (task, signal) =>
        executeAudio(task, signal, props.settings, props.voices).then(async (patch) => {
          await notifyIfHidden("AudioDesk", "音频处理完成");
          return patch;
        }),
      );
    }
    props.onNotice(useBuiltin ? "内置峰值归一化已进入队列。" : `${inputs.length} 个处理任务已进入队列。`);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <label className="ad-field mb-4">
        <span>处理工具</span>
        <AppSelect value={props.tool} onValueChange={(v) => props.onTool(v as AudioTool)} items={tools.map((t) => ({ value: t.id, label: t.label }))} />
      </label>
      <div className="ad-work ad-audio-work">
        <section className="ad-panel ad-input-panel">
          <div className="ad-form tool-scroll">
          {draft.error && <p role="status" className="text-[12px] text-warning">{draft.error}</p>}
          {installedError && <p role="status" className="text-[12px] text-warning">{installedError}</p>}
          {props.tool === "enhance" && (
            <label className="flex items-center gap-2">
              <Switch
                checked={Boolean(draft.data.builtin) || available.length === 0}
                onCheckedChange={(builtin) => draft.patch({ builtin })}
              />
              使用内置峰值归一化（无需模型）
            </label>
          )}
          {!(props.tool === "enhance" && draft.data.builtin) && (
            <>
              <label className="ad-field">
                <span>模型</span>
                <AppSelect
                  value={family?.family ?? ""}
                  onValueChange={(familyId) => {
                    const next = available.find((f) => f.family === familyId);
                    draft.patch({ familyId, packageId: next ? preferredInstalledPackage(next, installed)?.id ?? "" : "", modelDefault: props.settings.modelDefaults?.[props.tool] || "" });
                  }}
                  placeholder={available.length ? "选择模型" : "没有支持当前工具的目录模型"}
                  items={modelFamilyItems(available, installedReady ? installed : undefined)}
                />
              </label>
              <PackageSelect family={family} value={pkg?.id} installed={installed} installedReady={installedReady} onChange={(packageId) => draft.patch({ packageId, modelDefault: props.settings.modelDefaults?.[props.tool] || "" })} />
            </>
          )}
          <div
            className="ad-drop"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const dropped = e.dataTransfer.files[0];
              if (!dropped) return;
              const path = (dropped as File & { path?: string }).path;
              if (path && path.toLowerCase().endsWith(".wav")) draft.patch({ file: path, files: Array.from(new Set([...draft.data.files, path])) });
              else props.onNotice("请拖入 WAV 文件。WebView 未提供路径时请使用选择文件。");
            }}
          >
            <FileAudio className="ad-empty-icon" />
            <strong className="font-medium">拖入或选择 WAV 文件</strong>
            <span className="text-[12px] text-muted-foreground">{draft.data.file || "支持多文件加入处理队列"}</span>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => void pick()}>
                选择文件
              </Button>
              <RecordButton
                dir={props.settings.paths.resultsDir}
                onNotice={props.onNotice}
                onFile={(file) => {
                  const files = Array.from(new Set([...(draft.data.files as string[]), file]));
                  draft.patch({ file, files });
                }}
              />
            </div>
          </div>
          {((draft.data.files as string[]) || []).length > 0 && (
            <ul className="grid gap-1 text-[12px] text-muted-foreground">
              {(draft.data.files as string[]).map((f) => (
                <li key={f} className="flex min-w-0 items-center justify-between gap-2">
                  <span className="truncate" title={f}>{f.split(/[\\/]/).pop()}</span>
                  <Button size="sm" variant="ghost" onClick={() => { const files = draft.data.files.filter(path => path !== f); draft.patch({ files, file: files.at(-1) || "" }); }}>移除</Button>
                </li>
              ))}
            </ul>
          )}
          {props.tool === "asr" && (
            <label className="ad-field">
              <span>识别语言</span>
              <AppSelect
                value={String(draft.data.language)}
                onValueChange={(language) => draft.patch({ language })}
                allowEmpty
                emptyLabel="自动识别"
                items={withCurrentOption(LANGUAGE_OPTIONS, String(draft.data.language))}
              />
            </label>
          )}
          {props.tool === "vc" && (
            <label className="ad-field">
              <span>目标音色</span>
              <AppSelect
                value={String(draft.data.targetVoice)}
                onValueChange={(targetVoice) => draft.patch({ targetVoice })}
                allowEmpty
                emptyLabel="选择共享音色"
                items={props.voices.map((v) => ({ value: v.id, label: v.displayName }))}
              />
            </label>
          )}
          {props.tool === "align" && family && ["align", "forced_alignment"].includes(audioTask(family, "align")) && (
            <label className="ad-field">
              <span>已知文本</span>
              <Textarea value={String(draft.data.knownText)} onChange={(e) => draft.patch({ knownText: e.target.value })} />
            </label>
          )}
          {props.tool === "enhance" && !draft.data.builtin && (
            <p className="text-[12px] text-muted-foreground">原始音频将保留，结果作为新文件保存。</p>
          )}
          </div>
          <div className="ad-action-bar">
            <span className="text-[12px] text-muted-foreground">模型按需加载</span>
            <Button onClick={run}>开始处理</Button>
          </div>
        </section>
        <TaskResultsPanel
          key={props.tool}
          scope={props.tool}
          presentation="speech"
          title={props.tool === "asr" ? "转录结果" : "处理结果"}
          emptyText={props.tool === "asr" ? "转录完成的文本会出现在这里" : "处理完成的音频会出现在这里"}
          emptyHint={props.tool === "asr" ? "支持在线校对与导出文本目录" : "支持分轨波形试听、快捷复制与打开目录"}
          footer={props.tool === "asr" ? "TXT / JSON · 有时间戳时可导出字幕" : "分别试听、复制和继续处理"}
          onRetry={props.onRetry}
          onReuse={props.onReuse}
          onNotice={props.onNotice}
        >
          {task => <AudioResult task={task} onReuse={props.onReuse} onNotice={props.onNotice} />}
        </TaskResultsPanel>
      </div>
    </div>
  );
}

function AudioResult({
  task,
  onReuse,
  onNotice,
}: {
  task: AppTask;
  onReuse?: (task: AppTask) => void;
  onNotice: (message: string) => void;
}) {
  const [editText, setEditText] = useState(task.textResult || "");
  const [copiedText, setCopiedText] = useState(false);
  const isAsr = task.kind === "asr";
  const tracks = task.tracks ?? [];
  const primaryAudioPath = tracks[0]?.path || task.resultPath || "";
  const sourceFile = String(task.snapshot.file || "").split(/[\\/]/).pop() || task.title;
  const toolLabel = tools.find((t) => t.id === task.kind)?.label || task.kind;
  const modelName = task.snapshot.builtin
    ? "内置峰值归一化"
    : packageById(String(task.snapshot.packageId || ""))?.pkg.display_name || "";
  const time = new Date(task.createdAt);
  const timeLabel = Number.isNaN(time.getTime())
    ? ""
    : time.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

  async function copyAudioFile(path: string) {
    try {
      await native.copyFileToClipboard(path);
      onNotice("已复制音频文件，可在目标位置粘贴");
    } catch (error) {
      resultActionError(error, onNotice);
    }
  }

  async function saveTrackAs(path: string, defaultName: string) {
    try {
      const dest = await native.saveFileDialog("另存为", defaultName);
      if (dest) {
        await native.copyPath(path, dest);
        onNotice("音频已另存为");
      }
    } catch (error) {
      resultActionError(error, onNotice);
    }
  }

  return (
    <div className="ad-speech-result group">
      <div className="ad-speech-result-head">
        <p className="ad-speech-result-script" title={task.title}>
          {sourceFile}
        </p>
        <div className="ad-speech-result-tools">
          {onReuse && task.snapshot && (
            <button
              type="button"
              className="ad-tone-btn"
              title="复用参数"
              aria-label="复用参数"
              onClick={() => onReuse(task)}
            >
              <CornerUpLeft className="size-3.5" />
            </button>
          )}
          {primaryAudioPath && (
            <button
              type="button"
              className="ad-tone-btn"
              title={tracks.length > 1 ? `复制主音轨（${tracks[0].name}）` : "复制音频文件"}
              aria-label="复制音频文件"
              onClick={() => void copyAudioFile(primaryAudioPath)}
            >
              <Copy className="size-3.5" />
            </button>
          )}
          {primaryAudioPath && tracks.length <= 1 && (
            <button
              type="button"
              className="ad-tone-btn"
              title="另存为"
              aria-label="另存为"
              onClick={() => void saveTrackAs(primaryAudioPath, tracks[0]?.name || `${task.kind}.wav`)}
            >
              <Download className="size-3.5" />
            </button>
          )}
          {task.resultDir && (
            <button
              type="button"
              className="ad-tone-btn"
              title="打开文件所在位置"
              aria-label="打开文件所在位置"
              onClick={() => void native.openPath(task.resultDir!).catch((error) => resultActionError(error, onNotice))}
            >
              <FolderOpen className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            className="ad-tone-btn is-danger"
            title="删除记录"
            aria-label="删除记录"
            onClick={() => void queue.remove(task.id).catch((error) => resultActionError(error, onNotice))}
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>

      {isAsr && Boolean(task.textResult) && (
        <div className="grid gap-2">
          <Textarea
            className="min-h-[88px] resize-y text-[12.5px] leading-relaxed"
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            {task.resultDir && (
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void native
                    .writeText(`${task.resultDir}\\transcript.txt`, editText)
                    .then(() => {
                      queue.update(task.id, { textResult: editText });
                      onNotice("校对文本已保存");
                    })
                    .catch((error) => resultActionError(error, onNotice))
                }
              >
                保存校对文本
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void navigator.clipboard?.writeText(editText).then(() => {
                  setCopiedText(true);
                  window.setTimeout(() => setCopiedText(false), 1500);
                })
              }
            >
              {copiedText ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copiedText ? "已复制" : "复制文本"}
            </Button>
          </div>
        </div>
      )}

      {tracks.length > 0 && (
        <div className="grid gap-2">
          {tracks.map((track) => (
            <div key={track.path} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5">
              <WaveformPlayer
                src={track.url || convertFileSrc(track.path)}
                title={tracks.length > 1 ? track.name : undefined}
                compact
                accent="#1a73e8"
                className="ad-wave-speech"
              />
              {tracks.length > 1 && (
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    className="ad-tone-btn"
                    title={`复制 ${track.name}`}
                    aria-label={`复制 ${track.name}`}
                    onClick={() => void copyAudioFile(track.path)}
                  >
                    <Copy className="size-3" />
                  </button>
                  <button
                    type="button"
                    className="ad-tone-btn"
                    title={`另存为 ${track.name}`}
                    aria-label={`另存为 ${track.name}`}
                    onClick={() => void saveTrackAs(track.path, track.name)}
                  >
                    <Download className="size-3" />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {!tracks.length && task.resultPath && (
        <WaveformPlayer
          src={task.audioUrl || convertFileSrc(task.resultPath)}
          compact
          accent="#1a73e8"
          className="ad-wave-speech"
        />
      )}

      {!isAsr && !tracks.length && !task.resultPath && task.textResult && (
        <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-[6px] border border-border/70 bg-muted/40 px-2.5 py-2 text-[12px] leading-relaxed text-secondary select-text">
          {task.textResult}
        </pre>
      )}

      <div className="ad-speech-result-meta">
        <span className="ad-speech-meta-voice">{toolLabel}</span>
        {modelName && <span className="truncate" title={modelName}>{modelName}</span>}
        {timeLabel && <time dateTime={task.createdAt} className="ml-auto shrink-0 tabular-nums">{timeLabel}</time>}
        {task.elapsedMs != null && (
          <span className="shrink-0 tabular-nums">· {formatDuration(task.elapsedMs)}</span>
        )}
      </div>
    </div>
  );
}
