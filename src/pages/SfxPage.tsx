import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Ellipsis, FolderOpen, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { SendToMenu } from "@/components/SendToMenu";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { ComposeBlock, ComposeText, ComposeTitle, ModelBar, MoreParams, ParamField } from "@/components/Compose";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { usePersistedDraft } from "@/lib/drafts";
import { executeSfx } from "@/lib/jobs";
import { modelsForOperation } from "@/lib/modelDefaults";
import { preferredInstalledPackage } from "@/lib/modelOptions";
import { native } from "@/lib/native";
import { notifyIfHidden, queue } from "@/lib/queue";
import { resultActionError } from "@/lib/taskResults";
import type { AppTask, ReusePayload, Settings } from "@/lib/types";
import { useInstalledModels } from "@/lib/useInstalledModels";
import { useWorkMenu } from "@/lib/workMenu";
import { useModelSelection } from "@/lib/useModelSelection";

const AUDIO_FILTER = [["音频", ["wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "wma"]]] as [string, string[]][];
const VIDEO_FILTER = [["视频", ["mp4", "mov", "mkv", "webm", "avi"]]] as [string, string[]][];
const AUDIO_EXTENSIONS = new Set(AUDIO_FILTER[0][1]);
const VIDEO_EXTENSIONS = new Set(VIDEO_FILTER[0][1]);

const SFX_PRESETS: { label: string; prompt: string; duration: string }[] = [
  { label: "推开木门", prompt: "Wooden door creaking open slowly in a quiet room, close-up realistic foley", duration: "4" },
  { label: "重磅关门", prompt: "Heavy wooden door slamming shut with natural room reverb", duration: "3" },
  { label: "闷雷暴雨", prompt: "Loud deep thunderclap followed by heavy rain ambience", duration: "8" },
  { label: "玻璃破碎", prompt: "Glass window shattering onto hard stone floor, crisp debris", duration: "3" },
  { label: "金属撞击", prompt: "Sharp metallic clang impact, clean studio foley", duration: "3" },
  { label: "雪地脚步", prompt: "Crisp footsteps walking steadily on fresh snow", duration: "6" },
  { label: "篝火燃烧", prompt: "Warm crackling wooden campfire ambience at night", duration: "10" },
  { label: "风声呼啸", prompt: "Cold howling wind blowing through forest trees", duration: "8" },
];

const DURATION_PRESETS = ["2", "5", "8", "15"];

const PARAM_LABELS: Record<string, string> = {
  negative_prompt: "排除内容",
  num_inference_steps: "推理步数",
  guidance_scale: "引导强度",
  apg_scale: "自适应引导 (APG)",
  sampler_mode: "采样器",
  duration_padding_sec: "尾部缓冲（秒）",
  truncate_output_to_duration: "裁剪到目标时长",
  chunked_decode: "分块解码",
  mask_away_clip: "禁用 CLIP 视觉分支",
  stop_threshold: "停止阈值",
  min_stop_step: "最小停止步数",
  audio_input_kind: "参考音频模式",
  init_noise_level: "重绘变化强度",
  inpaint_mask_start_sec: "局部重绘起点（秒）",
  inpaint_mask_end_sec: "局部重绘终点（秒）",
};

const COMMON_PARAMS = new Set([
  "prompt",
  "duration_sec",
  "seed",
  "video_file",
  "mask_away_clip",
  "audio_input_kind",
  "init_noise_level",
  "batch_size",
]);

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

function fileExt(path: string) {
  return path.split(".").pop()?.toLowerCase() || "";
}

function lastMatchingFile(paths: string[], extensions: Set<string>) {
  for (let i = paths.length - 1; i >= 0; i -= 1) {
    if (extensions.has(fileExt(paths[i]))) return paths[i];
  }
  return "";
}

function sfxTaskTitle(task: AppTask) {
  const title = String(task.snapshot.title || "").trim();
  if (title) return title;
  const prompt = String(task.snapshot.prompt || "").trim();
  if (prompt) return prompt.length > 26 ? `${prompt.slice(0, 26)}…` : prompt;
  const video = String(task.snapshot.videoFile || "").trim();
  if (video) return `视频拟音 · ${fileName(video)}`;
  return "音效创作";
}

export function SfxPage(props: {
  settings: Settings;
  onNotice: (m: string) => void;
  onNeedModel: (packageId: string) => void;
  onRetry: (task: AppTask) => void;
  onReuse?: (task: AppTask) => void;
  reuse?: ReusePayload | null;
  onReuseConsumed?: () => void;
}) {
  const available = useMemo(() => modelsForOperation("sfx"), []);
  const draft = usePersistedDraft("sfx", undefined, {
    title: "",
    familyId: "",
    packageId: "",
    modelDefault: "",
    prompt: "Wooden door creaking open slowly in a quiet room, close-up realistic foley",
    negativePrompt: "",
    duration: "5",
    steps: "",
    guidance: "",
    sampler: "",
    seed: "",
    videoFile: "",
    maskAwayClip: false,
    sourceAudio: "",
    audioInputKind: "init_audio",
    initNoiseLevel: "",
    options: {} as Record<string, string>,
  });
  const { installed, ready: installedReady, error: installedError } = useInstalledModels(props.settings.paths.modelsRoot, available);
  const { family, pkg } = useModelSelection(
    available,
    installed,
    draft.data,
    props.settings.modelDefaults?.sfx || "",
    draft.ready && installedReady,
    draft.patch,
  );
  const dropZoneRef = useRef<HTMLElement>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const familyRef = useRef(family);
  familyRef.current = family;
  const draggedPaths = useRef<string[]>([]);
  const [draggingMedia, setDraggingMedia] = useState(false);

  useEffect(() => {
    if (!props.reuse || props.reuse.page !== "sfx" || !draft.ready) return;
    if (props.reuse.prefill) {
      draft.patch(props.reuse.snapshot as Partial<typeof draft.data>);
      props.onReuseConsumed?.();
      return;
    }
    const s = props.reuse.snapshot;
    draft.setData((prev) => ({
      ...prev,
      title: String(s.title ?? prev.title),
      familyId: String(s.family || prev.familyId),
      packageId: String(s.packageId || prev.packageId),
      modelDefault: props.settings.modelDefaults?.sfx || "",
      prompt: String(s.prompt ?? prev.prompt),
      negativePrompt: String(s.negativePrompt ?? prev.negativePrompt),
      duration: String(s.duration ?? prev.duration),
      steps: String(s.steps ?? prev.steps),
      guidance: String(s.guidance ?? prev.guidance),
      sampler: String(s.sampler ?? prev.sampler),
      seed: String(s.seed ?? prev.seed),
      videoFile: String(s.videoFile ?? ""),
      maskAwayClip: Boolean(s.maskAwayClip),
      sourceAudio: String(s.sourceAudio ?? ""),
      audioInputKind: String(s.audioInputKind || "init_audio"),
      initNoiseLevel: String(s.initNoiseLevel ?? ""),
      options: (s.options as Record<string, string>) || {},
    }));
    props.onReuseConsumed?.();
  }, [props.reuse, draft.ready, props.settings.modelDefaults?.sfx, props.onReuseConsumed]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    const insideDropZone = (position: { x: number; y: number }) => {
      const zone = dropZoneRef.current;
      if (!zone) return false;
      const scale = window.devicePixelRatio || 1;
      const x = position.x / scale;
      const y = position.y / scale;
      const rect = zone.getBoundingClientRect();
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    void getCurrentWebview().onDragDropEvent((event) => {
      if (!active) return;
      const payload = event.payload;
      const isFoley = familyRef.current?.family === "controlfoley";
      const exts = isFoley ? VIDEO_EXTENSIONS : AUDIO_EXTENSIONS;
      if (payload.type === "enter") draggedPaths.current = payload.paths;
      if (payload.type === "leave") {
        draggedPaths.current = [];
        setDraggingMedia(false);
        return;
      }
      if (payload.type === "enter" || payload.type === "over") {
        setDraggingMedia(insideDropZone(payload.position) && Boolean(lastMatchingFile(draggedPaths.current, exts)));
        return;
      }
      setDraggingMedia(false);
      draggedPaths.current = [];
      if (!insideDropZone(payload.position)) return;
      const hit = lastMatchingFile(payload.paths, exts);
      if (!hit) {
        props.onNotice(isFoley ? "请拖入 MP4、MOV、MKV 等视频文件。" : "请拖入 WAV、MP3、FLAC 等音频文件。");
        return;
      }
      if (isFoley) draftRef.current.patch({ videoFile: hit });
      else draftRef.current.patch({ sourceAudio: hit });
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, [props.onNotice]);

  async function pickVideoFile() {
    try {
      const path = await native.pickFile("选择参考视频（用于画面同步拟音）", VIDEO_FILTER);
      if (path) draft.patch({ videoFile: path });
    } catch (error) {
      resultActionError(error, props.onNotice);
    }
  }

  async function pickSourceAudio() {
    try {
      const path = await native.pickFile("选择参考或局部重绘音频", AUDIO_FILTER);
      if (path) draft.patch({ sourceAudio: path });
    } catch (error) {
      resultActionError(error, props.onNotice);
    }
  }

  function run() {
    if (!draft.ready) return;
    if (!family || !pkg) {
      props.onNotice("目录中没有可用的音效模型包，请先到模型管理下载。");
      return;
    }
    if (!installed.has(pkg.id)) {
      props.onNeedModel(pkg.id);
      return;
    }
    const prompt = draft.data.prompt.trim();
    const isFoley = family.family === "controlfoley";
    const videoFile = isFoley ? draft.data.videoFile.trim() : "";
    if (!prompt && !(isFoley && videoFile)) {
      props.onNotice(isFoley ? "请填写音效描述或选择参考视频。" : "请填写音效描述。");
      return;
    }
    const sourceAudio = family.family === "stable_audio" ? draft.data.sourceAudio.trim() : "";
    const snapshot = {
      title: draft.data.title.trim(),
      family: family.family,
      packageId: pkg.id,
      precision: pkg.precision,
      prompt,
      negativePrompt: draft.data.negativePrompt.trim(),
      duration: draft.data.duration.trim(),
      steps: draft.data.steps.trim(),
      guidance: draft.data.guidance.trim(),
      sampler: draft.data.sampler.trim(),
      seed: draft.data.seed.trim(),
      videoFile,
      maskAwayClip: isFoley ? draft.data.maskAwayClip : false,
      sourceAudio,
      audioInputKind: sourceAudio ? draft.data.audioInputKind : "",
      initNoiseLevel: sourceAudio ? draft.data.initNoiseLevel.trim() : "",
      options: { ...draft.data.options },
    };
    const taskTitle = draft.data.title.trim() || (prompt ? (prompt.length > 26 ? `${prompt.slice(0, 26)}…` : prompt) : `视频拟音 · ${fileName(videoFile)}`);
    queue.enqueue("sfx", taskTitle, snapshot, (task, signal) =>
      executeSfx(task, signal, props.settings).then(async (patch) => {
        await notifyIfHidden("AudioDesk", "音效生成完成");
        return patch;
      }),
    );
    props.onNotice("音效任务已进入队列。");
  }

  const has = (name: string) => Boolean(family?.options.request.some((param) => param.name === name));
  const extra = (family?.options.request ?? []).filter((param) => !COMMON_PARAMS.has(param.name) && !(family?.family === "minimax_h3" && ["height", "width", "num_frames", "return_video", "flow_shift", "audio_flow_shift", "text_layerwise", "text_layerwise_batch", "dit_layerwise", "dit_layerwise_batch", "vae_layerwise"].includes(param.name)));
  const isFoley = family?.family === "controlfoley";
  const supportsRefAudio = family?.family === "stable_audio";

  return (
    <div className="ad-work ad-music-work">
      <section className="cp-sheet" style={{ "--tone": "var(--sfx)" } as React.CSSProperties}>
        <ModelBar
          label="音效模型"
          available={available}
          family={family}
          packageId={pkg?.id}
          installed={installed}
          installedReady={installedReady}
          onFamily={(familyId) => {
            const next = available.find((item) => item.family === familyId);
            const rec = next ? preferredInstalledPackage(next, installed) : undefined;
            draft.patch({ familyId, packageId: rec?.id ?? "", modelDefault: props.settings.modelDefaults?.sfx || "" });
          }}
          onPackage={(packageId) => draft.patch({ packageId, modelDefault: props.settings.modelDefaults?.sfx || "" })}
        />

        <div className="cp-body tool-scroll">
          {draft.error && <p role="status" className="cp-status">{draft.error}</p>}
          {installedError && <p role="status" className="cp-status">{installedError}</p>}

          <ComposeBlock>
            <ComposeTitle value={draft.data.title} onChange={(event) => draft.patch({ title: event.target.value })} placeholder="未命名音效" aria-label="音效名称（可选）" />
            <ComposeText
              value={draft.data.prompt}
              onChange={(event) => draft.patch({ prompt: event.target.value })}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                  event.preventDefault();
                  run();
                }
              }}
              aria-label="音效描述"
              placeholder={family?.languages.includes("en") && !family.languages.includes("auto")
                ? "用英文描述发声的物体、动作和空间，例如 Wooden door creaking open slowly in a quiet room"
                : "描述发声的物体、动作和空间，例如：安静房间里，木门缓缓推开"}
            />
            <div className="cp-words" role="group" aria-label="常见音效">
              {SFX_PRESETS.map((preset) => (
                <button type="button" key={preset.label} aria-pressed={draft.data.prompt === preset.prompt} onClick={() => draft.patch({ prompt: preset.prompt, duration: preset.duration })} title={preset.prompt}>{preset.label}</button>
              ))}
            </div>
          </ComposeBlock>

          {isFoley && (
            <ComposeBlock
              ref={dropZoneRef}
              className={draggingMedia ? "ad-cover-source is-dragging" : "ad-cover-source"}
              title="参考视频"
              note="可选，音效会对上画面动作"
              tools={draft.data.videoFile && <button type="button" className="sd-tool" onClick={() => draft.patch({ videoFile: "" })}>移除</button>}
              onDragEnter={(event) => { event.preventDefault(); setDraggingMedia(true); }}
              onDragOver={(event) => { event.preventDefault(); setDraggingMedia(true); }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingMedia(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDraggingMedia(false);
                const dropped = Array.from(event.dataTransfer.files).find((file) => VIDEO_EXTENSIONS.has(fileExt(file.name)));
                const path = (dropped as (File & { path?: string }) | undefined)?.path;
                if (path) draft.patch({ videoFile: path });
                else if (dropped) props.onNotice("当前环境无法读取拖入文件路径，请点击选择文件。");
                else props.onNotice("请拖入 MP4、MOV、MKV 等视频文件。");
              }}
            >
              {draft.data.videoFile ? (
                <div className="cp-row">
                  <span className="min-w-0 flex-1 truncate text-[13px]" title={draft.data.videoFile}>{fileName(draft.data.videoFile)}</span>
                  <Button variant="outline" size="sm" onClick={() => void pickVideoFile()}>更换视频</Button>
                </div>
              ) : (
                <button type="button" className="cp-drop" onClick={() => void pickVideoFile()}><FolderOpen /><span>选择或拖入视频</span><small>MP4、MOV、MKV</small></button>
              )}
              <label className="cp-switch">
                <span>只参考画面的时间点<em>声音类型完全由文字描述决定</em></span>
                <Switch checked={draft.data.maskAwayClip} onCheckedChange={(maskAwayClip) => draft.patch({ maskAwayClip })} aria-label="只参考画面的时间点" />
              </label>
            </ComposeBlock>
          )}

          {supportsRefAudio && (
            <ComposeBlock
              ref={dropZoneRef}
              className={draggingMedia ? "ad-cover-source is-dragging" : "ad-cover-source"}
              title="参考音频"
              note="可选，用来做变体或局部重绘"
              tools={draft.data.sourceAudio && <button type="button" className="sd-tool" onClick={() => draft.patch({ sourceAudio: "" })}>移除</button>}
              onDragEnter={(event) => { event.preventDefault(); setDraggingMedia(true); }}
              onDragOver={(event) => { event.preventDefault(); setDraggingMedia(true); }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingMedia(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDraggingMedia(false);
                const dropped = Array.from(event.dataTransfer.files).find((file) => AUDIO_EXTENSIONS.has(fileExt(file.name)));
                const path = (dropped as (File & { path?: string }) | undefined)?.path;
                if (path) draft.patch({ sourceAudio: path });
                else if (dropped) props.onNotice("当前环境无法读取拖入文件路径，请点击选择文件。");
                else props.onNotice("请拖入 WAV、MP3、FLAC 等音频文件。");
              }}
            >
              {draft.data.sourceAudio ? (
                <>
                  <WaveformPlayer src={convertFileSrc(draft.data.sourceAudio)} title={fileName(draft.data.sourceAudio)} path={draft.data.sourceAudio} tone="sfx" />
                  <div className="cp-params">
                    <label className="ad-field">
                      <span>输入音频模式</span>
                      <AppSelect
                        value={draft.data.audioInputKind}
                        onValueChange={(audioInputKind) => draft.patch({ audioInputKind })}
                        items={[
                          { value: "init_audio", label: "以参考音起底（init_audio）" },
                          { value: "inpaint_audio", label: "局部重绘（inpaint_audio）" },
                        ]}
                      />
                    </label>
                    <label className="ad-field">
                      <span>变化强度（0~1）</span>
                      <Input
                        type="number"
                        min="0"
                        max="1"
                        step="0.05"
                        value={draft.data.initNoiseLevel}
                        onChange={(event) => draft.patch({ initNoiseLevel: event.target.value })}
                        placeholder="默认 1"
                      />
                    </label>
                  </div>
                </>
              ) : (
                <button type="button" className="cp-drop" onClick={() => void pickSourceAudio()}><FolderOpen /><span>选择或拖入参考音效</span></button>
              )}
            </ComposeBlock>
          )}

          <ComposeBlock title="参数" note="留空时用模型默认值">
            <div className="cp-params">
              {has("duration_sec") && (
                <label className="ad-field">
                  <span>时长（秒）</span>
                  <Input type="number" min="0.5" step="0.5" value={draft.data.duration} onChange={(event) => draft.patch({ duration: event.target.value })} placeholder="5" />
                </label>
              )}
              {has("seed") && (
                <label className="ad-field">
                  <span>随机种子</span>
                  <Input type="number" min="0" value={draft.data.seed} onChange={(event) => draft.patch({ seed: event.target.value })} placeholder="随机" />
                </label>
              )}
            </div>
            {has("duration_sec") && (
              <div className="cp-words" role="group" aria-label="常用时长">
                {DURATION_PRESETS.map((sec) => <button type="button" key={sec} aria-pressed={draft.data.duration === sec} onClick={() => draft.patch({ duration: sec })}>{sec} 秒</button>)}
              </div>
            )}
            {extra.length > 0 && (
              <MoreParams>
                {extra.map((param) => {
                  const aliases: Record<string, keyof typeof draft.data> = { negative_prompt: "negativePrompt", num_inference_steps: "steps", guidance_scale: "guidance", sampler_mode: "sampler" };
                  const alias = aliases[param.name];
                  return (
                    <ParamField
                      key={param.name}
                      spec={param}
                      label={PARAM_LABELS[param.name] || param.name}
                      value={alias ? String(draft.data[alias] ?? "") : String(draft.data.options[param.name] ?? "")}
                      onChange={(next) => alias ? draft.patch({ [alias]: next }) : draft.patch({ options: { ...draft.data.options, [param.name]: next } })}
                    />
                  );
                })}
              </MoreParams>
            )}
          </ComposeBlock>
        </div>

        <footer className="cp-foot">
          <div>Ctrl + Enter 生成 · 自动保存到结果目录</div>
          <Button onClick={run}><Sparkles />生成音效</Button>
        </footer>
      </section>

      <TaskResultsPanel
        scope="sfx"
        presentation="music"
        title="音效结果"
        footer="右键作品可复制、另存或继续处理"
        emptyText="生成的音效会出现在这里"
        emptyHint="可直接试听或复制音效文件"
        onRetry={props.onRetry}
        onReuse={props.onReuse}
        onNotice={props.onNotice}
      >
        {(task) => <SfxResult task={task} onNotice={props.onNotice} />}
      </TaskResultsPanel>
    </div>
  );
}

function SfxResult({ task, onNotice }: { task: AppTask; onNotice: (message: string) => void }) {
  const tracks = (task.tracks?.length ? task.tracks : task.resultPath ? [{ name: "sfx.wav", path: task.resultPath, url: task.audioUrl || "" }] : []).slice(0, 1);
  const title = sfxTaskTitle(task);
  const resultPath = tracks[0]?.path || "";
  const openMenu = useWorkMenu();

  return (
    <div className="ad-music-result">
      <div className="ad-music-result-tracks">
        {tracks.map((track, index) => (
          <WaveformPlayer
            key={track.path}
            src={track.url || convertFileSrc(track.path)}
            title={index === 0 ? title : `${title} · ${track.name}`}
            trackTitle={title}
            kind="sfx"
            path={track.path}
            tone="sfx"
            compact={tracks.length > 1}
          />
        ))}
      </div>
      <div className="ad-music-result-tools">
        {resultPath && <SendToMenu payload={{ path: resultPath, title }} />}
        {resultPath && (
          <button type="button" className="ad-tone-btn" aria-label="更多操作" aria-haspopup="menu" title="更多操作" onClick={(event) => openMenu(event, task)}>
            <Ellipsis className="size-3.5" />
          </button>
        )}
        <button type="button" className="ad-tone-btn is-danger" title="删除结果记录" aria-label="删除结果记录" onClick={() => {
          void queue.remove(task.id).catch((error) => resultActionError(error, onNotice));
        }}><X className="size-3.5" /></button>
      </div>
    </div>
  );
}
