import { getCurrentWebview } from "@tauri-apps/api/webview";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Ellipsis, Check, Copy, Download, FolderOpen, Play, X } from "lucide-react";
import { useEffect, useMemo, useState, useRef } from "react";
import { RecordButton } from "@/components/RecordButton";
import { SendToMenu } from "@/components/SendToMenu";
import { SubtitleExport } from "@/components/SubtitleExport";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { ComposeBlock, ComposeText, ModelBar } from "@/components/Compose";
import { useWorkMenu } from "@/lib/workMenu";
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
import { AUDIO_TOOLS } from "@/lib/kinds";
import { audioTask, preferredInstalledPackage } from "@/lib/modelOptions";
import { native } from "@/lib/native";
import { notifyIfHidden, queue } from "@/lib/queue";
import { resultActionError } from "@/lib/taskResults";
import type { AppTask, AudioTool, ReusePayload, Settings, VoiceEntry } from "@/lib/types";
import { LANGUAGE_OPTIONS, withCurrentOption } from "@/lib/uiOptions";
import { useInstalledModels } from "@/lib/useInstalledModels";
import { formatDuration } from "@/lib/utils";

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
    if (props.reuse.prefill) {
      draft.patch(s as Partial<typeof draft.data>);
      props.onReuseConsumed?.();
      return;
    }
    draft.setData((prev) => ({
      ...prev,
      familyId: String(s.family || prev.familyId),
      packageId: String(s.packageId || prev.packageId),
      modelDefault: props.settings.modelDefaults?.[props.tool] || "",
      file: String(s.file ?? prev.file),
      // 任务快照只记录单个源文件；沿用旧列表会把上次的文件又处理一遍
      files: Array.isArray(s.files) ? (s.files as string[]) : s.file ? [String(s.file)] : prev.files,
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

  const files = draft.data.files.length ? draft.data.files.filter(Boolean) : draft.data.file ? [draft.data.file] : [];

  async function pick() {
    const picked = await native.pickFiles(
      "选择音频",
      props.tool === "asr"
        ? [["音频文件", [...AUDIO_EXTS]]]
        : [["WAV", ["wav"]]],
    );
    if (picked?.length) draft.patch({ file: picked.at(-1), files: Array.from(new Set([...files, ...picked])) });
  }

  function run() {
    if (!draft.ready) return;
    const inputs = files;
    if (!inputs.length) {
      props.onNotice(props.tool === "asr" ? "请选择音频文件（WAV / MP3 / FLAC 等，会自动转换为 16kHz 单声道）" : "请选择 WAV 文件。");
      return;
    }
    const useBuiltin = props.tool === "enhance" && (draft.data.builtin || available.length === 0);
    if (!useBuiltin && (!family || !pkg)) {
      props.onNotice("没有支持该工具的已声明模型，请先安装对应模型。增强可使用内置峰值归一化。");
      return;
    }
    if (props.tool === "vc" && !draft.data.targetVoice) {
      props.onNotice("请先选择目标音色。音色库为空时，可在「音色制作」录一张角色卡。");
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
      queue.enqueue(props.tool, `${AUDIO_TOOLS.find((t) => t.id === props.tool)?.label ?? props.tool} ${file.split(/[\\/]/).pop()}`, snapshot, (task, signal) =>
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
      <div className="sd-tooltabs" role="tablist" aria-label="处理工具">
        {AUDIO_TOOLS.map((tool) => (
          <button key={tool.id} type="button" role="tab" aria-selected={props.tool === tool.id} title={tool.hint} onClick={() => props.onTool(tool.id)}>
            <tool.icon aria-hidden="true" />{tool.label}
          </button>
        ))}
      </div>
      <div className="ad-work ad-audio-work">
        <section className="cp-sheet" style={{ "--tone": "var(--audio)" } as React.CSSProperties}>
          {!(props.tool === "enhance" && draft.data.builtin) && (
            <ModelBar
              label="处理模型"
              available={available}
              family={family}
              packageId={pkg?.id}
              installed={installed}
              installedReady={installedReady}
              onFamily={(familyId) => {
                const next = available.find((f) => f.family === familyId);
                draft.patch({ familyId, packageId: next ? preferredInstalledPackage(next, installed)?.id ?? "" : "", modelDefault: props.settings.modelDefaults?.[props.tool] || "" });
              }}
              onPackage={(packageId) => draft.patch({ packageId, modelDefault: props.settings.modelDefaults?.[props.tool] || "" })}
            />
          )}
          <div className="cp-body tool-scroll">
            {draft.error && <p role="status" className="cp-status">{draft.error}</p>}
            {installedError && <p role="status" className="cp-status">{installedError}</p>}

            <ComposeBlock title="源音频" note={files.length > 1 ? `${files.length} 个文件，逐个处理` : undefined}>
              {files.length > 0 && (
                <ul className="grid gap-2">
                  {files.map((f) => (
                    <li key={f} className="flex min-w-0 items-center gap-1">
                      <WaveformPlayer className="flex-1" src={convertFileSrc(f)} title={f.split(/[\\/]/).pop()} path={f} tone="audio" compact />
                      <button type="button" className="ad-tone-btn" title="从列表移除" aria-label={`移除 ${f.split(/[\\/]/).pop()}`} onClick={() => { const next = files.filter(path => path !== f); draft.patch({ files: next, file: next.at(-1) || "" }); }}><X className="size-3.5" /></button>
                    </li>
                  ))}
                </ul>
              )}
              <div
                className={files.length ? "cp-row" : "cp-drop"}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = e.dataTransfer.files[0];
                  if (!dropped) return;
                  const path = (dropped as File & { path?: string }).path;
                  if (path && path.toLowerCase().endsWith(".wav")) draft.patch({ file: path, files: Array.from(new Set([...draft.data.files, path])) });
                }}
              >
                {!files.length && <span>{props.tool === "asr" ? "把音频拖到这里" : "把 WAV 拖到这里"}</span>}
                <div className="cp-row">
                  <Button variant="outline" size={files.length ? "sm" : "default"} onClick={() => void pick()}><FolderOpen />{files.length ? "继续添加" : "选择文件"}</Button>
                  <RecordButton
                    dir={props.settings.paths.resultsDir}
                    onNotice={props.onNotice}
                    onFile={(file) => draft.patch({ file, files: Array.from(new Set([...draft.data.files, file])) })}
                  />
                </div>
              </div>
            </ComposeBlock>

            {props.tool === "enhance" && (
              <ComposeBlock>
                <label className="cp-switch">
                  <span>只调整响度<em>用内置的峰值归一化，不需要下载模型</em></span>
                  <Switch checked={Boolean(draft.data.builtin) || available.length === 0} onCheckedChange={(builtin) => draft.patch({ builtin })} />
                </label>
              </ComposeBlock>
            )}
            {props.tool === "asr" && (
              <ComposeBlock title="参数">
                <div className="cp-params">
                  <label className="ad-field">
                    <span>识别语言</span>
                    <AppSelect value={String(draft.data.language)} onValueChange={(language) => draft.patch({ language })} allowEmpty emptyLabel="自动识别" items={withCurrentOption(LANGUAGE_OPTIONS, String(draft.data.language))} />
                  </label>
                </div>
              </ComposeBlock>
            )}
            {props.tool === "vc" && (
              <ComposeBlock title="换成谁的声音">
                <AppSelect value={String(draft.data.targetVoice)} onValueChange={(targetVoice) => draft.patch({ targetVoice })} allowEmpty emptyLabel="从音色库选择" items={props.voices.map((v) => ({ value: v.id, label: v.displayName }))} />
              </ComposeBlock>
            )}
            {props.tool === "align" && family && ["align", "forced_alignment"].includes(audioTask(family, "align")) && (
              <ComposeBlock title="已知文本">
                <ComposeText value={String(draft.data.knownText)} onChange={(e) => draft.patch({ knownText: e.target.value })} aria-label="已知文本" placeholder="粘贴音频里说的原话，模型会标出每个字的时间" />
              </ComposeBlock>
            )}
          </div>
          <footer className="cp-foot">
            <div>{props.tool === "asr" ? "源文件不会改动，文本另存到结果目录" : "源文件不会改动，结果另存为新文件"}</div>
            <Button onClick={run}><Play />{files.length > 1 ? `处理 ${files.length} 个文件` : "开始处理"}</Button>
          </footer>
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
          {task => <AudioResult task={task} onNotice={props.onNotice} />}
        </TaskResultsPanel>
      </div>
    </div>
  );
}

function AudioResult({
  task,
  onNotice,
}: {
  task: AppTask;
  onNotice: (message: string) => void;
}) {
  const [editText, setEditText] = useState(task.textResult || "");
  const [copiedText, setCopiedText] = useState(false);
  const openMenu = useWorkMenu();
  const isAsr = task.kind === "asr";
  const tracks = task.tracks ?? [];
  const primaryAudioPath = tracks[0]?.path || task.resultPath || "";
  const sourceFile = String(task.snapshot.file || "").split(/[\\/]/).pop() || task.title;
  const toolLabel = AUDIO_TOOLS.find((t) => t.id === task.kind)?.label || task.kind;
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
          {primaryAudioPath && <SendToMenu payload={{ path: primaryAudioPath, title: sourceFile }} exclude={[task.kind as AudioTool]} />}
          <button type="button" className="ad-tone-btn" aria-label="更多操作" aria-haspopup="menu" title="更多操作" onClick={(event) => openMenu(event, task)}>
            <Ellipsis className="size-3.5" />
          </button>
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
            className="min-h-[88px] resize-y text-[13px] leading-relaxed"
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
            <SubtitleExport task={task} onNotice={onNotice} />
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
                tone="audio"
                trackTitle={tracks.length > 1 ? `${sourceFile} · ${track.name}` : sourceFile}
                kind={task.kind}
                path={track.path}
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
          tone="audio"
          trackTitle={sourceFile}
          kind={task.kind}
          path={task.resultPath}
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
