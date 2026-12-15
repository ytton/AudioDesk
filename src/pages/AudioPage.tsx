import { getCurrentWebview } from "@tauri-apps/api/webview";
import { convertFileSrc } from "@tauri-apps/api/core";
import { FileAudio } from "lucide-react";
import { useEffect, useMemo, useState, useRef } from "react";
import { PackageSelect } from "@/components/PackageSelect";
import { Player } from "@/components/Player";
import { RecordButton } from "@/components/RecordButton";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AUDIO_EXTS, hasAudioExt } from "@/lib/audioPrep";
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
      <div className="ad-work">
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
        <TaskResultsPanel key={props.tool} scope={props.tool} title={props.tool === "asr" ? "转录结果" : "处理结果"}
          footer={props.tool === "asr" ? "TXT / JSON · 有时间戳时可导出字幕" : "分别试听、保存和继续处理"} onRetry={props.onRetry} onReuse={props.onReuse} onNotice={props.onNotice}>
          {task => <AudioResult task={task} />}
        </TaskResultsPanel>
      </div>
    </div>
  );
}

function AudioResult({ task }: { task: AppTask }) {
  const [editText, setEditText] = useState(task.textResult || "");
  const [saveMessage, setSaveMessage] = useState("");
  const hasText = Boolean(task.textResult);
  const tracks = task.tracks ?? [];
  return (
        <div className="grid gap-2.5 border-t border-border pt-2.5">
          {hasText && <Textarea className="min-h-[120px]" value={editText} onChange={(e) => setEditText(e.target.value)} />}
          {task.resultDir && (
            <div className="flex flex-wrap gap-2">
              {hasText && <Button
                size="sm"
                variant="outline"
                onClick={() => void native.writeText(`${task.resultDir}\\transcript.txt`, editText).then(() => {
                  queue.update(task.id, { textResult: editText }); setSaveMessage("校对文本已保存");
                }).catch(error => resultActionError(error, message => setSaveMessage(`保存失败：${message}`)))}
              >
                保存校对文本
              </Button>}
              <Button size="sm" variant="outline" onClick={() => void native.openPath(task.resultDir!).catch(error => resultActionError(error, message => setSaveMessage(`打开目录失败：${message}`)))}>
                打开目录
              </Button>
            </div>
          )}
          {saveMessage && <p role="status" className="text-[12px] text-muted-foreground">{saveMessage}</p>}
          {tracks.map((track) => (
            <div key={track.path}>
              <p className="text-[12px] text-secondary">{track.name}</p>
              <Player src={track.url || convertFileSrc(track.path)} compact />
            </div>
          ))}
          {!tracks.length && task.resultPath && <Player src={task.audioUrl || convertFileSrc(task.resultPath)} />}
        </div>
  );
}
