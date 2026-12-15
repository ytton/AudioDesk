import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { AudioLines, Copy, CornerUpLeft, FileAudio, Film, FolderOpen, ListMusic, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PackageSelect } from "@/components/PackageSelect";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { usePersistedDraft } from "@/lib/drafts";
import { executeSfx } from "@/lib/jobs";
import { modelsForOperation } from "@/lib/modelDefaults";
import { modelFamilyItems, preferredInstalledPackage } from "@/lib/modelOptions";
import { native } from "@/lib/native";
import { notifyIfHidden, queue } from "@/lib/queue";
import { resultActionError } from "@/lib/taskResults";
import type { AppTask, ReusePayload, Settings } from "@/lib/types";
import { useInstalledModels } from "@/lib/useInstalledModels";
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
      <section className="ad-panel ad-input-panel ad-music-studio">
        <div className="ad-form tool-scroll ad-music-form">
          {draft.error && <p role="status" className="text-[12px] text-warning">{draft.error}</p>}
          {installedError && <p role="status" className="text-[12px] text-warning">{installedError}</p>}

          <section className="ad-music-modelbar" aria-label="音效模型">
            <div className="ad-music-model-select">
              <label className="ad-field">
                <span>模型</span>
                <AppSelect
                  value={family?.family ?? ""}
                  onValueChange={(familyId) => {
                    const next = available.find((item) => item.family === familyId);
                    const rec = next ? preferredInstalledPackage(next, installed) : undefined;
                    draft.patch({
                      familyId,
                      packageId: rec?.id ?? "",
                      modelDefault: props.settings.modelDefaults?.sfx || "",
                    });
                  }}
                  placeholder="选择模型"
                  items={modelFamilyItems(available, installedReady ? installed : undefined)}
                />
              </label>
              <PackageSelect
                family={family}
                value={pkg?.id}
                installed={installed}
                installedReady={installedReady}
                onChange={(packageId) => draft.patch({ packageId, modelDefault: props.settings.modelDefaults?.sfx || "" })}
              />
            </div>
            <span className="ad-chip ad-chip-success">本地生成</span>
          </section>

          <section className="ad-music-section">
            <div className="ad-music-section-head">
              <div><AudioLines /><span>音效描述</span></div>
              <span>{family?.languages.includes("en") && !family.languages.includes("auto") ? "建议使用英文描述细节" : "描述动作、材质与环境空间"}</span>
            </div>
            <Input
              value={draft.data.title}
              onChange={(event) => draft.patch({ title: event.target.value })}
              placeholder="音效名称（可选，如：木门推开）"
            />
            <Textarea
              className="min-h-[96px] resize-y"
              value={draft.data.prompt}
              onChange={(event) => draft.patch({ prompt: event.target.value })}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                  event.preventDefault();
                  run();
                }
              }}
              placeholder="例如：Wooden door creaking open slowly in a quiet room, close-up realistic foley"
            />
            <p className="ad-music-hint">
              推荐写明发声主体、动作方式与空间混响；`Stable Audio 3 Small SFX` 轻量快速，适合纯文本音效素材。
            </p>
            <div className="ad-music-chips" aria-label="常见音效预设">
              {SFX_PRESETS.map((preset) => (
                <button
                  type="button"
                  key={preset.label}
                  onClick={() => draft.patch({ prompt: preset.prompt, duration: preset.duration })}
                  title={preset.prompt}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </section>

          {isFoley && (
            <section
              ref={dropZoneRef}
              className={`ad-music-section ad-cover-source${draggingMedia ? " is-dragging" : ""}`}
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
              <div className="ad-music-section-head">
                <div><Film /><span>参考视频（可选 · 画面同步拟音）</span></div>
                {draft.data.videoFile && (
                  <Button variant="ghost" size="sm" onClick={() => draft.patch({ videoFile: "" })}>移除</Button>
                )}
              </div>
              {draft.data.videoFile ? (
                <div className="flex items-center justify-between gap-2 rounded-[8px] border border-border bg-muted/40 px-3 py-2 text-[12.5px]">
                  <span className="min-w-0 truncate" title={draft.data.videoFile}>{fileName(draft.data.videoFile)}</span>
                  <Button variant="outline" size="sm" onClick={() => void pickVideoFile()}>更换视频</Button>
                </div>
              ) : (
                <button type="button" className="ad-music-upload" onClick={() => void pickVideoFile()}>
                  <FolderOpen />
                  <span>选择或拖入视频文件</span>
                  <small>ControlFoley 可按视频动作自动对齐音效时间点</small>
                </button>
              )}
              <div className="ad-music-switch-row">
                <div><strong>忽略 CLIP 画面语义</strong><span>仅保留视觉时间同步，完全按文本决定声音类型</span></div>
                <Switch
                  checked={draft.data.maskAwayClip}
                  onCheckedChange={(maskAwayClip) => draft.patch({ maskAwayClip })}
                  aria-label="忽略 CLIP 画面语义"
                />
              </div>
            </section>
          )}

          {supportsRefAudio && (
            <section
              ref={dropZoneRef}
              className={`ad-music-section ad-cover-source${draggingMedia ? " is-dragging" : ""}`}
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
              <div className="ad-music-section-head">
                <div><FileAudio /><span>参考音频（可选 · 变体或局部重绘）</span></div>
                {draft.data.sourceAudio && (
                  <Button variant="ghost" size="sm" onClick={() => draft.patch({ sourceAudio: "" })}>移除</Button>
                )}
              </div>
              {draft.data.sourceAudio ? (
                <div className="grid gap-2.5">
                  <WaveformPlayer src={convertFileSrc(draft.data.sourceAudio)} title={fileName(draft.data.sourceAudio)} />
                  <div className="grid grid-cols-2 gap-3">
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
                </div>
              ) : (
                <button type="button" className="ad-music-upload" onClick={() => void pickSourceAudio()}>
                  <FolderOpen />
                  <span>选择或拖入参考音效（可留空直接文生音效）</span>
                  <small>可用于生成同类音效变体或对某一段进行重绘</small>
                </button>
              )}
            </section>
          )}

          <section className="ad-music-section ad-music-essentials">
            <div className="ad-music-section-head">
              <div><ListMusic /><span>生成设置</span></div>
              <span>Ctrl + Enter 快速生成</span>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {has("duration_sec") && (
                <label className="ad-field">
                  <span>时长（秒）</span>
                  <Input
                    type="number"
                    min="0.5"
                    step="0.5"
                    value={draft.data.duration}
                    onChange={(event) => draft.patch({ duration: event.target.value })}
                    placeholder="5"
                  />
                </label>
              )}
              {has("seed") && (
                <label className="ad-field">
                  <span>随机种子</span>
                  <Input
                    type="number"
                    min="0"
                    value={draft.data.seed}
                    onChange={(event) => draft.patch({ seed: event.target.value })}
                    placeholder="随机"
                  />
                </label>
              )}
            </div>
            {has("duration_sec") && (
              <div className="ad-music-chips" aria-label="常用音效时长">
                {DURATION_PRESETS.map((sec) => (
                  <button
                    type="button"
                    key={sec}
                    onClick={() => draft.patch({ duration: sec })}
                  >
                    {sec} 秒
                  </button>
                ))}
              </div>
            )}
            {extra.length > 0 && (
              <details>
                <summary className="cursor-pointer">高级参数</summary>
                <div className="mt-3 grid grid-cols-2 gap-3">
                  {extra.map((param) => {
                    const aliases: Record<string, keyof typeof draft.data> = {
                      negative_prompt: "negativePrompt",
                      num_inference_steps: "steps",
                      guidance_scale: "guidance",
                      sampler_mode: "sampler",
                    };
                    const alias = aliases[param.name];
                    const value = alias ? String(draft.data[alias] ?? "") : String(draft.data.options[param.name] ?? "");
                    const change = (next: string) =>
                      alias ? draft.patch({ [alias]: next }) : draft.patch({ options: { ...draft.data.options, [param.name]: next } });
                    return (
                      <label className="ad-field" key={param.name}>
                        <span>{PARAM_LABELS[param.name] || param.name}</span>
                        {param.values?.length || param.type === "bool" ? (
                          <AppSelect
                            value={value}
                            onValueChange={change}
                            allowEmpty
                            emptyLabel="模型默认"
                            items={
                              param.type === "bool"
                                ? [{ value: "true", label: "开启" }, { value: "false", label: "关闭" }]
                                : param.values!.map((item) => ({ value: item, label: item }))
                            }
                          />
                        ) : (
                          <Input
                            type={param.type === "int" || param.type === "float" ? "number" : "text"}
                            min={param.min}
                            max={param.max}
                            step={param.type === "int" ? 1 : "any"}
                            value={value}
                            onChange={(event) => change(event.target.value)}
                            placeholder={param.default == null ? "模型默认" : String(param.default)}
                          />
                        )}
                      </label>
                    );
                  })}
                </div>
              </details>
            )}
          </section>
        </div>

        <div className="ad-action-bar ad-music-actionbar">
          <span className="text-[12px] text-muted-foreground">后台生成 · 自动保存到结果目录</span>
          <Button onClick={run}><Sparkles />生成音效</Button>
        </div>
      </section>

      <TaskResultsPanel
        scope="sfx"
        presentation="music"
        title="音效结果"
        footer="完成后自动保存到结果目录（右键可复制或定位文件）"
        emptyText="生成的音效会出现在这里"
        emptyHint="可直接试听或复制音效文件"
        onRetry={props.onRetry}
        onReuse={props.onReuse}
        onNotice={props.onNotice}
      >
        {(task) => <SfxResult task={task} onReuse={props.onReuse} onNotice={props.onNotice} />}
      </TaskResultsPanel>
    </div>
  );
}

function SfxResult({ task, onReuse, onNotice }: { task: AppTask; onReuse?: (task: AppTask) => void; onNotice: (message: string) => void }) {
  const tracks = (task.tracks?.length ? task.tracks : task.resultPath ? [{ name: "sfx.wav", path: task.resultPath, url: task.audioUrl || "" }] : []).slice(0, 1);
  const title = sfxTaskTitle(task);
  const resultPath = tracks[0]?.path || "";
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onPointerDown = (event: PointerEvent) => {
      if (!contextMenuRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [contextMenu]);

  function openContextMenu(event: React.MouseEvent) {
    if (!resultPath) return;
    event.preventDefault();
    const margin = 8;
    const width = 184;
    const height = onReuse ? 118 : 84;
    setContextMenu({
      x: Math.max(margin, Math.min(event.clientX, window.innerWidth - width - margin)),
      y: Math.max(margin, Math.min(event.clientY, window.innerHeight - height - margin)),
    });
  }

  async function runResultAction(action: "copy" | "reveal") {
    setContextMenu(null);
    try {
      if (action === "copy") {
        await native.copyFileToClipboard(resultPath);
        onNotice("已复制音效文件，可在目标位置粘贴。");
      } else {
        await native.revealPath(resultPath);
      }
    } catch (error) {
      resultActionError(error, onNotice);
    }
  }

  return (
    <div className="ad-music-result" onContextMenu={openContextMenu}>
      <div className="ad-music-result-tracks">
        {tracks.map((track, index) => (
          <WaveformPlayer
            key={track.path}
            src={track.url || convertFileSrc(track.path)}
            title={index === 0 ? title : `${title} · ${track.name}`}
            compact={tracks.length > 1}
          />
        ))}
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="ad-music-result-delete"
        title="删除结果记录"
        aria-label="删除结果记录"
        onClick={() => {
          void queue.remove(task.id).catch((error) => resultActionError(error, onNotice));
        }}
      >
        <X />
      </Button>
      {contextMenu && createPortal(
        <div
          ref={contextMenuRef}
          className="ad-result-context-menu"
          role="menu"
          aria-label="音效结果操作"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {onReuse && (
            <button type="button" role="menuitem" onClick={() => { setContextMenu(null); onReuse(task); }}>
              <CornerUpLeft />
              <span>复用参数</span>
            </button>
          )}
          <button type="button" role="menuitem" autoFocus onClick={() => void runResultAction("copy")}>
            <Copy />
            <span>复制音效</span>
          </button>
          <button type="button" role="menuitem" onClick={() => void runResultAction("reveal")}>
            <FolderOpen />
            <span>打开文件所在位置</span>
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}
