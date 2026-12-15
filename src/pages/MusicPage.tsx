import { convertFileSrc } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { AlertTriangle, AudioLines, Copy, CornerUpLeft, Disc3, Ear, FileAudio, FolderOpen, Guitar, Layers, ListChecks, ListMusic, Loader2, Music2, RefreshCw, SlidersHorizontal, Sparkles, Tags, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PackageSelect } from "@/components/PackageSelect";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { stopAudio } from "@/lib/audioPlayback";
import { usePersistedDraft } from "@/lib/drafts";
import { executeMusic, extractMusicCoverScore } from "@/lib/jobs";
import { musicCoverRoute, SHEETSAGE2_PACKAGE_ID, supportsMusicCover, YUE2_VAE_PACKAGE_ID } from "@/lib/musicCover";
import { recognizeMusicLyricsDetailed, recognizeMusicStyle } from "@/lib/musicAnalysis";
import { matchLyricsToScore, type LyricLineTiming, type LyricsMatchProposal } from "@/lib/musicLyricsMatch";
import { musicTaskTitle } from "@/lib/musicLyricsSync";
import { packageById } from "@/lib/catalog";
import { packageIsInstalled } from "@/lib/engineApi";
import { modelsForOperation } from "@/lib/modelDefaults";
import { modelFamilyItems, preferredInstalledPackage } from "@/lib/modelOptions";
import { AppError, native } from "@/lib/native";
import { notifyIfHidden, queue } from "@/lib/queue";
import { hasTaskResult, resultActionError, resultTasks } from "@/lib/taskResults";
import type { AppTask, LoraInventory, LoraPair, ReusePayload, Settings } from "@/lib/types";
import type { MusicLoraSeed } from "@/pages/LoraPage";
import { useInstalledModels } from "@/lib/useInstalledModels";
import { useModelSelection } from "@/lib/useModelSelection";

type MusicMode = "simple" | "cover";

const SECTION_TAGS = ["[Intro]", "[Verse]", "[Pre-Chorus]", "[Chorus]", "[Bridge]", "[Instrumental]", "[Outro]"];
const STYLE_PRESETS = ["流行", "R&B", "摇滚", "民谣", "电子", "爵士", "电影感", "轻快", "抒情"];
const AUDIO_FILTER = [["音频", ["wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "wma"]]] as [string, string[]][];
const LORA_FILTER = [["LoRA 权重", ["safetensors", "pt", "ckpt", "bin"]]] as [string, string[]][];
const AUDIO_EXTENSIONS = new Set(AUDIO_FILTER[0][1].map((extension) => extension.toLowerCase()));

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

function isAudioFile(path: string) {
  const extension = path.split(".").pop()?.toLowerCase() || "";
  return AUDIO_EXTENSIONS.has(extension);
}

function lastAudioFile(paths: string[]) {
  for (let index = paths.length - 1; index >= 0; index -= 1) {
    if (isAudioFile(paths[index])) return paths[index];
  }
  return "";
}

export function MusicPage(props: {
  settings: Settings;
  onNotice: (m: string) => void;
  onNeedModel: (packageId: string) => void;
  onRetry: (task: AppTask) => void;
  onReuse?: (task: AppTask) => void;
  onOpenLoraPage?: () => void;
  loraSeed?: MusicLoraSeed | null;
  onLoraSeedConsumed?: () => void;
  reuse?: ReusePayload | null;
  onReuseConsumed?: () => void;
}) {
  const available = useMemo(() => modelsForOperation("music"), []);
  const draft = usePersistedDraft("music", undefined, {
    mode: "simple" as MusicMode,
    title: "",
    familyId: "",
    packageId: "",
    modelDefault: "",
    prompt: "轻松的原声流行，温暖的吉他与柔和的钢琴。",
    lyrics: "",
    instrumental: false,
    seed: "",
    duration: "",
    route: "text2music",
    language: "",
    negativePrompt: "",
    bpm: "",
    keyscale: "",
    timesignature: "",
    steps: "",
    guidance: "",
    sampler: "euler",
    sourceAudio: "",
    coverScore: "",
    coverScoreSource: "",
    keepHarmony: true,
    arLora: "",
    arLoraScale: "1",
    narLora: "",
    narLoraScale: "1",
    lora: "",
    loraScale: "1",
    lyricsLineTimings: [] as LyricLineTiming[],
    lyricsTimingSource: "",
    repaintStart: "",
    repaintEnd: "",
    options: {} as Record<string, string>,
  });
  const { installed, ready: installedReady, error: installedError } = useInstalledModels(props.settings.paths.modelsRoot, available);
  const { family, pkg } = useModelSelection(
    available,
    installed,
    draft.data,
    props.settings.modelDefaults?.music || "",
    draft.ready && installedReady,
    draft.patch,
  );
  const lyricsRef = useRef<HTMLTextAreaElement>(null);
  const coverDropRef = useRef<HTMLElement>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [recognizingStyle, setRecognizingStyle] = useState(false);
  const [recognizingLyrics, setRecognizingLyrics] = useState(false);
  const [matchingLyrics, setMatchingLyrics] = useState(false);
  const [matchPreview, setMatchPreview] = useState<LyricsMatchProposal | null>(null);
  const [draggingCover, setDraggingCover] = useState(false);
  const [scoreState, setScoreState] = useState<{ status: "idle" | "loading" | "ready" | "missing" | "error"; message?: string }>({ status: "idle" });
  const [allTasks, setAllTasks] = useState<AppTask[]>(() => queue.list());
  const [loraInventory, setLoraInventory] = useState<LoraInventory>({ dir: "", items: [], pairs: [] });
  const scoreRequest = useRef(0);
  const draggedPaths = useRef<string[]>([]);
  const lastPlaylistSigRef = useRef<string | null>(null);

  const refreshLoras = useCallback(async () => {
    try {
      setLoraInventory(await native.listLoras());
    } catch {
      // 忽略尚未初始化模型目录时的读取错误
    }
  }, []);

  useEffect(() => {
    void refreshLoras();
  }, [refreshLoras, props.settings.paths.modelsRoot]);

  // 旧版草稿可能记录过 mode="train"；LoRA 训练已独立成左侧模块页，自动回退到简易创作
  useEffect(() => {
    if (draft.ready && (draft.data.mode as string) === "train") {
      draft.patch({ mode: "simple", route: "text2music" });
    }
  }, [draft.ready, draft.data.mode]);

  useEffect(() => {
    if (!props.loraSeed || !draft.ready) return;
    const seed = props.loraSeed;
    if (seed.kind === "pair") {
      applyLoraPair(seed.pair);
    } else {
      const item = seed.item;
      const yue2Family = available.find((f) => f.family === "yue2");
      const yue2Pkg = yue2Family ? preferredInstalledPackage(yue2Family, installed) : undefined;
      const trig = (item.trigger || "").trim();
      const currentPrompt = draft.data.prompt.trim();
      const nextPrompt =
        trig && !currentPrompt.toLowerCase().includes(trig.toLowerCase())
          ? `${trig}${currentPrompt ? `, ${currentPrompt}` : ""}`
          : draft.data.prompt;
      if (item.role === "ar" || item.role === "nar") {
        draft.patch({
          mode: "simple",
          route: "text2music",
          ...(yue2Family ? { familyId: yue2Family.family, packageId: yue2Pkg?.id ?? draft.data.packageId } : {}),
          ...(item.role === "ar" ? { arLora: item.path, arLoraScale: "1" } : { narLora: item.path, narLoraScale: "1" }),
          prompt: nextPrompt,
        });
        props.onNotice(`已挂载 YuE2 ${item.role.toUpperCase()} LoRA「${item.name}」`);
      } else if (family?.family !== "yue2" && family?.options.session.some((p) => p.name === "lora")) {
        draft.patch({ mode: "simple", route: "text2music", lora: item.path, loraScale: "1", prompt: nextPrompt });
        props.onNotice(`已挂载 LoRA「${item.name}」`);
      } else {
        draft.patch({
          mode: "simple",
          route: "text2music",
          ...(yue2Family ? { familyId: yue2Family.family, packageId: yue2Pkg?.id ?? draft.data.packageId } : {}),
          narLora: item.path,
          narLoraScale: "1",
          prompt: nextPrompt,
        });
        props.onNotice(`已挂载 LoRA「${item.name}」到 YuE2 NAR 声学分支`);
      }
      void refreshLoras();
    }
    props.onLoraSeedConsumed?.();
  }, [props.loraSeed, draft.ready]);

  useEffect(() => queue.subscribe(setAllTasks), []);

  const playablePlaylistSig = useMemo(
    () =>
      resultTasks(allTasks, "music")
        .filter((task) => task.status === "completed" && hasTaskResult(task))
        .map((task) => task.id)
        .join(","),
    [allTasks],
  );

  useEffect(() => {
    if (lastPlaylistSigRef.current === null) {
      lastPlaylistSigRef.current = playablePlaylistSig;
      return;
    }
    if (lastPlaylistSigRef.current === playablePlaylistSig) return;
    lastPlaylistSigRef.current = playablePlaylistSig;
    void emit("music-tasks-changed", null).catch(() => undefined);
  }, [playablePlaylistSig]);

  useEffect(() => {
    const box = lyricsRef.current;
    if (!box || draft.data.instrumental) return;
    let frame = 0;
    let width = box.clientWidth;
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        box.style.height = "0px";
        box.style.height = `${Math.max(178, box.scrollHeight)}px`;
      });
    };
    resize();
    const observer = new ResizeObserver(([entry]) => {
      const nextWidth = entry.contentRect.width;
      if (nextWidth === width) return;
      width = nextWidth;
      resize();
    });
    observer.observe(box);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [draft.data.lyrics, draft.data.instrumental]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    const insideDropZone = (position: { x: number; y: number }) => {
      const zone = coverDropRef.current;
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
      if (payload.type === "enter") draggedPaths.current = payload.paths;
      if (payload.type === "leave") {
        draggedPaths.current = [];
        setDraggingCover(false);
        return;
      }
      if (payload.type === "enter" || payload.type === "over") {
        setDraggingCover(insideDropZone(payload.position) && Boolean(lastAudioFile(draggedPaths.current)));
        return;
      }
      setDraggingCover(false);
      draggedPaths.current = [];
      if (!insideDropZone(payload.position)) return;
      const path = lastAudioFile(payload.paths);
      if (!path) {
        props.onNotice("请拖入 WAV、MP3、FLAC、M4A 等音频文件。");
        return;
      }
      replaceSource(path);
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch((error) => props.onNotice(`拖放暂不可用，请点击选择文件：${error instanceof Error ? error.message : String(error)}`));
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!props.reuse || props.reuse.page !== "music" || !draft.ready) return;
    const s = props.reuse.snapshot;
    draft.setData(prev => ({
      ...prev,
      mode: String(s.mode || (String(s.route).startsWith("cover") ? "cover" : prev.mode)) as MusicMode,
      title: String(s.title ?? prev.title),
      familyId: String(s.family || prev.familyId),
      packageId: String(s.packageId || prev.packageId),
      modelDefault: props.settings.modelDefaults?.music || "",
      prompt: String(s.prompt ?? prev.prompt),
      lyrics: String(s.lyrics ?? prev.lyrics),
      instrumental: Boolean(s.instrumental),
      seed: String(s.seed ?? prev.seed),
      duration: String(s.duration ?? prev.duration),
      route: String(s.route ?? prev.route),
      language: String(s.language ?? prev.language),
      negativePrompt: String(s.negativePrompt ?? prev.negativePrompt),
      bpm: String(s.bpm ?? prev.bpm),
      keyscale: String(s.keyscale ?? prev.keyscale),
      timesignature: String(s.timesignature ?? prev.timesignature),
      steps: String(s.steps ?? prev.steps),
      guidance: String(s.guidance ?? prev.guidance),
      sampler: String(s.sampler ?? prev.sampler),
      sourceAudio: String(s.sourceAudio ?? ""),
      coverScore: String(s.coverScore ?? ""),
      coverScoreSource: String(s.coverScoreSource ?? ""),
      keepHarmony: s.keepHarmony === undefined ? prev.keepHarmony : Boolean(s.keepHarmony),
      arLora: String(s.arLora ?? ""),
      arLoraScale: String(s.arLoraScale ?? "1"),
      narLora: String(s.narLora ?? ""),
      narLoraScale: String(s.narLoraScale ?? "1"),
      lora: String(s.lora ?? ""),
      loraScale: String(s.loraScale ?? "1"),
      lyricsLineTimings: Array.isArray(s.lyricsLineTimings) ? s.lyricsLineTimings as LyricLineTiming[] : [],
      lyricsTimingSource: String(s.lyricsTimingSource ?? ""),
      repaintStart: String(s.repaintStart ?? ""),
      repaintEnd: String(s.repaintEnd ?? ""),
      options: (s.options as Record<string, string>) || {},
    }));
    props.onReuseConsumed?.();
  }, [props.reuse, draft.ready]);

  useEffect(() => {
    if (!draft.ready || !draft.data.sourceAudio) {
      setScoreState({ status: "idle" });
      return;
    }
    if (draft.data.coverScore && draft.data.coverScoreSource === draft.data.sourceAudio) {
      setScoreState({ status: "ready" });
      return;
    }
    void prepareScore();
    return () => { scoreRequest.current += 1; };
  }, [draft.ready, draft.data.sourceAudio]);

  function setMode(mode: MusicMode) {
    if (mode === "simple") {
      draft.patch({ mode, route: "text2music" });
      return;
    }
    const candidates = available.filter(supportsMusicCover);
    const current = family && supportsMusicCover(family) ? family : undefined;
    const next = current ?? candidates.find(item => item.packages.some(itemPkg => installed.has(itemPkg.id))) ?? candidates[0];
    if (!next) {
      props.onNotice("当前模型目录没有支持翻唱的音乐模型。");
      return;
    }
    const nextPackage = next.family === family?.family ? pkg : preferredInstalledPackage(next, installed);
    draft.patch({
      mode,
      route: musicCoverRoute(next),
      familyId: next.family,
      packageId: nextPackage?.id || "",
      modelDefault: props.settings.modelDefaults?.music || "",
    });
  }

  function insertSection(tag: string) {
    const box = lyricsRef.current;
    const start = box?.selectionStart ?? draft.data.lyrics.length;
    const end = box?.selectionEnd ?? start;
    const before = draft.data.lyrics.slice(0, start);
    const after = draft.data.lyrics.slice(end);
    const prefix = before && !before.endsWith("\n") ? "\n\n" : "";
    const next = `${before}${prefix}${tag}\n${after}`;
    draft.patch({ lyrics: next });
    requestAnimationFrame(() => {
      if (!box) return;
      const caret = before.length + prefix.length + tag.length + 1;
      box.focus();
      box.setSelectionRange(caret, caret);
    });
  }

  function appendStyle(value: string) {
    if (draft.data.prompt.includes(value)) return;
    draft.patch({ prompt: `${draft.data.prompt.trim()}${draft.data.prompt.trim() ? "，" : ""}${value}` });
  }

  async function pickLoraFile(slot: "arLora" | "narLora" | "lora") {
    try {
      const picked = await native.pickFile("选择 LoRA / LoKr .safetensors 文件", LORA_FILTER);
      if (!picked) return;
      draft.patch({ [slot]: picked });
    } catch (error) {
      resultActionError(error, props.onNotice);
    }
  }

  function applyLoraPair(pair: LoraPair) {
    const yue2Family = available.find((f) => f.family === "yue2");
    const yue2Pkg = yue2Family ? preferredInstalledPackage(yue2Family, installed) : undefined;
    const currentPrompt = draft.data.prompt.trim();
    const trig = pair.trigger.trim();
    const nextPrompt =
      trig && !currentPrompt.toLowerCase().includes(trig.toLowerCase())
        ? `${trig}${currentPrompt ? `, ${currentPrompt}` : ""}`
        : draft.data.prompt;
    draft.patch({
      mode: "simple",
      route: "text2music",
      ...(yue2Family ? { familyId: yue2Family.family, packageId: yue2Pkg?.id ?? draft.data.packageId } : {}),
      arLora: pair.arPath,
      arLoraScale: "1",
      narLora: pair.narPath,
      narLoraScale: "1",
      prompt: nextPrompt,
    });
    void refreshLoras();
    props.onNotice(`已挂载「${pair.name}」AR + NAR LoRA${trig ? `，并加入触发词 ${trig}` : ""}`);
  }

  async function pickSource() {
    try {
      const path = await native.pickFile("选择用于翻唱的原曲", AUDIO_FILTER);
      if (path) replaceSource(path);
    } catch (error) {
      resultActionError(error, props.onNotice);
    }
  }

  function replaceSource(path: string) {
    scoreRequest.current += 1;
    setScoreState({ status: "idle" });
    draftRef.current.patch({
      sourceAudio: path,
      coverScore: "",
      coverScoreSource: "",
      lyricsLineTimings: [],
      lyricsTimingSource: "",
    });
  }

  async function prepareScore(): Promise<string> {
    const source = draft.data.sourceAudio;
    if (!source) return "";
    if (draft.data.coverScore && draft.data.coverScoreSource === source) {
      setScoreState({ status: "ready" });
      return draft.data.coverScore;
    }
    const transcriber = packageById(SHEETSAGE2_PACKAGE_ID);
    if (!transcriber || !(await packageIsInstalled(props.settings.paths.modelsRoot, transcriber.pkg))) {
      setScoreState({ status: "missing", message: "需要 SheetSage2 提取乐谱" });
      return "";
    }
    const request = ++scoreRequest.current;
    setScoreState({ status: "loading" });
    try {
      const score = await extractMusicCoverScore(source, props.settings);
      if (request !== scoreRequest.current || source !== draft.data.sourceAudio) return "";
      draft.patch({ coverScore: score, coverScoreSource: source });
      setScoreState({ status: "ready" });
      return score;
    } catch (error) {
      if (request !== scoreRequest.current) return "";
      setScoreState({ status: "error", message: error instanceof Error ? error.message : String(error) });
      return "";
    }
  }

  function analysisError(error: unknown) {
    if (error instanceof AppError && error.payload.code === "model_missing") {
      const packageId = error.payload.details || "";
      if (packageId) props.onNeedModel(packageId);
      else props.onNotice(error.message);
      return;
    }
    resultActionError(error, props.onNotice);
  }

  async function detectStyle() {
    if (!draft.data.sourceAudio) return;
    setRecognizingStyle(true);
    try {
      const result = await recognizeMusicStyle(draft.data.sourceAudio, props.settings);
      draft.patch({
        prompt: result.style,
        bpm: result.bpm ? String(result.bpm) : draft.data.bpm,
        keyscale: result.key || draft.data.keyscale,
        timesignature: result.signature || draft.data.timesignature,
      });
      props.onNotice("已从原曲识别乐曲风格，可继续修改。");
    } catch (error) {
      analysisError(error);
    } finally {
      setRecognizingStyle(false);
    }
  }

  async function detectLyrics() {
    if (!draft.data.sourceAudio) return;
    setRecognizingLyrics(true);
    try {
      const result = await recognizeMusicLyricsDetailed(draft.data.sourceAudio, props.settings);
      draft.patch({
        lyrics: result.lyrics,
        lyricsLineTimings: result.lineTimings,
        lyricsTimingSource: draft.data.sourceAudio,
        instrumental: false,
      });
      props.onNotice("已从原曲识别歌词，请在生成前校对。");
    } catch (error) {
      analysisError(error);
    } finally {
      setRecognizingLyrics(false);
    }
  }

  async function previewLyricsMatch() {
    if (!draft.data.sourceAudio) return;
    setMatchingLyrics(true);
    try {
      const score = await prepareScore();
      if (!score) {
        const transcriber = packageById(SHEETSAGE2_PACKAGE_ID);
        if (!transcriber || !(await packageIsInstalled(props.settings.paths.modelsRoot, transcriber.pkg))) props.onNeedModel(SHEETSAGE2_PACKAGE_ID);
        else props.onNotice("乐谱尚未准备好，请重试。");
        return;
      }
      let lyrics = draft.data.lyrics;
      let timings = draft.data.lyricsTimingSource === draft.data.sourceAudio ? draft.data.lyricsLineTimings : [];
      if (!timings.length) {
        const recognized = await recognizeMusicLyricsDetailed(draft.data.sourceAudio, props.settings);
        timings = recognized.lineTimings;
        if (!lyrics.trim()) lyrics = recognized.lyrics;
        draft.patch({
          ...(draft.data.lyrics.trim() ? {} : { lyrics }),
          lyricsLineTimings: timings,
          lyricsTimingSource: draft.data.sourceAudio,
          instrumental: false,
        });
      }
      if (!lyrics.trim()) {
        props.onNotice("没有可匹配的歌词，请先识别或填写歌词。");
        return;
      }
      setMatchPreview(matchLyricsToScore(score, lyrics, timings));
    } catch (error) {
      analysisError(error);
    } finally {
      setMatchingLyrics(false);
    }
  }

  async function run() {
    if (!draft.ready) return;
    if (!family || !pkg) {
      props.onNotice("目录中没有可用的音乐模型包，请先到模型管理下载。");
      return;
    }
    if (!installed.has(pkg.id)) {
      props.onNeedModel(pkg.id);
      return;
    }
    if (!draft.data.prompt.trim() && !draft.data.lyrics.trim()) {
      props.onNotice("请填写乐曲风格或歌词。");
      return;
    }
    const mode = draft.data.mode;
    const route = mode === "cover" ? draft.data.route : "text2music";
    if (mode === "cover" && !supportsMusicCover(family)) {
      props.onNotice("当前模型不支持翻唱，请选择支持翻唱的模型。");
      return;
    }
    if (mode === "cover" && !draft.data.sourceAudio) {
      props.onNotice("请先选择用于翻唱的原曲。");
      return;
    }
    if (mode === "cover" && family.family === "yue2") {
      const preparedScore = draft.data.coverScoreSource === draft.data.sourceAudio ? draft.data.coverScore : "";
      const transcriber = packageById(SHEETSAGE2_PACKAGE_ID);
      if (!preparedScore && (!transcriber || !(await packageIsInstalled(props.settings.paths.modelsRoot, transcriber.pkg)))) {
        props.onNotice("YuE2 翻唱需要 SheetSage2 先从原曲提取旋律谱，请安装后再生成。");
        props.onNeedModel(SHEETSAGE2_PACKAGE_ID);
        return;
      }
      const vae = packageById(YUE2_VAE_PACKAGE_ID);
      if (!vae || !(await packageIsInstalled(props.settings.paths.modelsRoot, vae.pkg))) {
        props.onNotice("YuE2 还需要 VAE F16 才能把生成结果解码为音频，请先安装该组件。");
        props.onNeedModel(YUE2_VAE_PACKAGE_ID);
        return;
      }
    }
    const basePrompt = draft.data.prompt.trim();
    const prompt = draft.data.instrumental && !/(纯音乐|无人声|instrumental)/i.test(basePrompt)
      ? family.family === "yue2"
        ? `${basePrompt}${basePrompt ? ", " : ""}instrumental, no vocals`
        : `${basePrompt}${basePrompt ? "，" : ""}纯音乐，无人声`
      : basePrompt;
    const options = { ...draft.data.options };
    if (family.options.request.some(param => param.name === "tags") && !options.tags) options.tags = prompt;
    const snapshot = {
      mode,
      title: draft.data.title.trim(),
      family: family.family,
      packageId: pkg.id,
      precision: pkg.precision,
      prompt,
      lyrics: draft.data.instrumental ? "" : draft.data.lyrics,
      instrumental: draft.data.instrumental,
      instrumentalTransfer: family.family === "yue2" && draft.data.instrumental,
      seed: draft.data.seed,
      duration: draft.data.duration,
      route,
      language: draft.data.language,
      negativePrompt: draft.data.negativePrompt,
      bpm: draft.data.bpm,
      keyscale: draft.data.keyscale,
      timesignature: draft.data.timesignature,
      steps: draft.data.steps,
      guidance: draft.data.guidance,
      sampler: draft.data.sampler,
      sourceAudio: mode === "cover" ? draft.data.sourceAudio : "",
      sourceName: mode === "cover" ? fileName(draft.data.sourceAudio) : "",
      coverScore: mode === "cover" ? draft.data.coverScore : "",
      coverScoreSource: mode === "cover" ? draft.data.coverScoreSource : "",
      keepHarmony: draft.data.keepHarmony,
      arLora: family.family === "yue2" ? draft.data.arLora.trim() : "",
      arLoraScale: family.family === "yue2" && draft.data.arLora.trim() ? draft.data.arLoraScale || "1" : "",
      narLora: family.family === "yue2" ? draft.data.narLora.trim() : "",
      narLoraScale: family.family === "yue2" && draft.data.narLora.trim() ? draft.data.narLoraScale || "1" : "",
      lora: family.family !== "yue2" && family.options.session.some((p) => p.name === "lora") ? draft.data.lora.trim() : "",
      loraScale: family.family !== "yue2" && draft.data.lora.trim() ? draft.data.loraScale || "1" : "",
      repaintStart: draft.data.repaintStart,
      repaintEnd: draft.data.repaintEnd,
      options,
    };
    const taskTitle = draft.data.title.trim() || (mode === "cover" ? `翻唱 · ${fileName(draft.data.sourceAudio)}` : "音乐创作");
    queue.enqueue("music", taskTitle, snapshot, (task, signal) =>
      executeMusic(task, signal, props.settings).then(async patch => {
        if (patch.warnings?.length) {
          props.onNotice(`音乐已生成，但有提醒：${patch.warnings.join("；")}`);
          await notifyIfHidden("AudioDesk", "音乐生成完成（含提醒）");
        } else {
          await notifyIfHidden("AudioDesk", "音乐生成完成");
        }
        return patch;
      }),
    );
    props.onNotice("音乐任务已进入队列。");
  }

  const has = (name: string) => family?.options.request.some(param => param.name === name);
  const common = new Set(["lyrics", "duration_sec", "seed", "route", "tags", "repainting_start", "repainting_end"]);
  const extra = family?.options.request.filter(param => !common.has(param.name)) ?? [];
  const labels: Record<string, string> = {
    language: "演唱语言", bpm: "BPM", keyscale: "调性", timesignature: "拍号", num_inference_steps: "推理步数",
    guidance_scale: "引导强度", negative_prompt: "排除内容", sampler_mode: "采样器", temperature: "温度", top_k: "候选数量",
    track_name: "目标音轨", audio_cover_strength: "翻唱强度", cover_noise_strength: "旋律变化", enable_thinking: "启用规划",
    infinite_mode: "连续生成", ensemble_takes: "候选版本数", ar_guidance_scale: "歌词引导强度",
    cot: "乐谱规划模式", stop_after: "截断阶段",
  };

  const supportsYue2Lora = family?.family === "yue2";
  const supportsSingleLora = !supportsYue2Lora && Boolean(family?.options.session.some((p) => p.name === "lora"));
  const arLoraOptions = useMemo(() => {
    const sorted = [...loraInventory.items].sort((a, b) => (a.role === "ar" ? -1 : 1) - (b.role === "ar" ? -1 : 1));
    const list = sorted.map((item) => ({
      value: item.path,
      label: item.name,
      description: item.role === "ar" ? "AR 规划分支" : item.role === "nar" ? "NAR 声学分支" : item.fileName,
    }));
    if (draft.data.arLora && !list.some((i) => i.value === draft.data.arLora)) {
      list.unshift({ value: draft.data.arLora, label: fileName(draft.data.arLora), description: draft.data.arLora });
    }
    return list;
  }, [loraInventory.items, draft.data.arLora]);
  const narLoraOptions = useMemo(() => {
    const sorted = [...loraInventory.items].sort((a, b) => (a.role === "nar" ? -1 : 1) - (b.role === "nar" ? -1 : 1));
    const list = sorted.map((item) => ({
      value: item.path,
      label: item.name,
      description: item.role === "nar" ? "NAR 声学分支" : item.role === "ar" ? "AR 规划分支" : item.fileName,
    }));
    if (draft.data.narLora && !list.some((i) => i.value === draft.data.narLora)) {
      list.unshift({ value: draft.data.narLora, label: fileName(draft.data.narLora), description: draft.data.narLora });
    }
    return list;
  }, [loraInventory.items, draft.data.narLora]);
  const singleLoraOptions = useMemo(() => {
    const list = loraInventory.items.map((item) => ({
      value: item.path,
      label: item.name,
      description: item.fileName,
    }));
    if (draft.data.lora && !list.some((i) => i.value === draft.data.lora)) {
      list.unshift({ value: draft.data.lora, label: fileName(draft.data.lora), description: draft.data.lora });
    }
    return list;
  }, [loraInventory.items, draft.data.lora]);

  return (
    <div className="ad-work ad-music-work">
      <section className="ad-panel ad-input-panel ad-music-studio">
        <div className="ad-music-mode" role="tablist" aria-label="音乐创作方式">
          <button type="button" role="tab" aria-selected={draft.data.mode === "simple"} onClick={() => setMode("simple")}><Sparkles />简易</button>
          <button type="button" role="tab" aria-selected={draft.data.mode === "cover"} onClick={() => setMode("cover")}><AudioLines />翻唱</button>
        </div>

        <div className="ad-form tool-scroll ad-music-form">
          {draft.error && <p role="status" className="text-[12px] text-warning">{draft.error}</p>}
          {installedError && <p role="status" className="text-[12px] text-warning">{installedError}</p>}

          <section className="ad-music-modelbar" aria-label="音乐模型">
            <div className="ad-music-model-select">
              <label className="ad-field">
                <span>模型</span>
                <AppSelect
                  value={family?.family ?? ""}
                  onValueChange={familyId => {
                    const next = available.find(item => item.family === familyId);
                    const rec = next ? preferredInstalledPackage(next, installed) : undefined;
                    draft.patch({
                      familyId,
                      packageId: rec?.id ?? "",
                      modelDefault: props.settings.modelDefaults?.music || "",
                      mode: draft.data.mode === "cover" && !supportsMusicCover(next) ? "simple" : draft.data.mode,
                      route: draft.data.mode === "cover" ? musicCoverRoute(next) : "text2music",
                    });
                  }}
                  placeholder="选择模型"
                  items={modelFamilyItems(available, installedReady ? installed : undefined)}
                />
              </label>
              <PackageSelect family={family} value={pkg?.id} installed={installed} installedReady={installedReady} onChange={packageId => draft.patch({ packageId, modelDefault: props.settings.modelDefaults?.music || "" })} />
            </div>
            <span className="ad-chip ad-chip-success">本地生成</span>
          </section>

          {draft.data.mode === "cover" && (
            <section
              ref={coverDropRef}
              className={`ad-music-section ad-cover-source${draggingCover ? " is-dragging" : ""}`}
              onDragEnter={(event) => { event.preventDefault(); setDraggingCover(true); }}
              onDragOver={(event) => { event.preventDefault(); setDraggingCover(true); }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingCover(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDraggingCover(false);
                const dropped = Array.from(event.dataTransfer.files).find((file) => isAudioFile(file.name));
                const path = (dropped as (File & { path?: string }) | undefined)?.path;
                if (path) replaceSource(path);
                else if (dropped) props.onNotice("当前环境无法读取拖入文件路径，请点击“更换”选择文件。");
                else props.onNotice("请拖入 WAV、MP3、FLAC、M4A 等音频文件。");
              }}
            >
              {draggingCover && <div className="ad-cover-drop-overlay" aria-hidden="true"><FileAudio /><strong>{draft.data.sourceAudio ? "松开以替换原曲" : "松开以导入原曲"}</strong><span>支持常用音频格式</span></div>}
              <div className="ad-music-section-head"><div><FileAudio /><span>原曲</span></div><span>{family?.family === "yue2" ? "先提取原曲旋律谱，再用 YuE2 重新编曲演唱" : "保留旋律，重新设计风格与演唱"}</span></div>
              {draft.data.sourceAudio ? (
                <div className="ad-cover-file">
                  <WaveformPlayer src={convertFileSrc(draft.data.sourceAudio)} title={fileName(draft.data.sourceAudio)} />
                  <div className={`ad-score-state is-${scoreState.status}`} role="status">
                    {scoreState.status === "loading" && <><Loader2 className="animate-spin" />正在提取乐谱</>}
                    {scoreState.status === "ready" && <><ListChecks />乐谱已就绪 · {fileName(draft.data.sourceAudio)}</>}
                    {scoreState.status === "missing" && <><ListChecks />需要 SheetSage2 才能匹配歌词段落<Button variant="ghost" size="sm" onClick={() => props.onNeedModel(SHEETSAGE2_PACKAGE_ID)}>安装</Button></>}
                    {scoreState.status === "error" && <><ListChecks />乐谱提取失败<Button variant="ghost" size="sm" onClick={() => void prepareScore()}>重试</Button></>}
                  </div>
                  <div className="ad-cover-actions">
                    <Button variant="outline" size="sm" onClick={() => void detectStyle()} disabled={recognizingStyle || recognizingLyrics}>{recognizingStyle ? <Loader2 className="animate-spin" /> : <Music2 />}识别风格</Button>
                    <Button variant="outline" size="sm" onClick={() => void detectLyrics()} disabled={recognizingStyle || recognizingLyrics}>{recognizingLyrics ? <Loader2 className="animate-spin" /> : <Ear />}识别歌词</Button>
                    <Button variant="ghost" size="sm" onClick={() => void pickSource()}>更换</Button>
                    <Button variant="ghost" size="sm" onClick={() => draft.patch({ sourceAudio: "", coverScore: "", coverScoreSource: "", lyricsLineTimings: [], lyricsTimingSource: "" })}>移除</Button>
                  </div>
                  {family?.family === "yue2" && (
                    <div className="ad-music-switch-row">
                      <div>
                        <strong>保留原曲和弦进行</strong>
                        <span>关闭后自动去和弦并走 melody 模式，让 YuE2 按新风格自由重编伴奏</span>
                      </div>
                      <Switch
                        checked={draft.data.keepHarmony}
                        onCheckedChange={(keepHarmony) => draft.patch({ keepHarmony })}
                        aria-label="保留原曲和弦进行"
                      />
                    </div>
                  )}
                </div>
              ) : (
                <button type="button" className="ad-music-upload" onClick={() => void pickSource()}><FolderOpen /><span>选择原曲</span><small>支持 WAV、MP3、FLAC、M4A 等常用音频</small></button>
              )}
            </section>
          )}

          <section className="ad-music-section">
            <div className="ad-music-section-head">
              <div><Music2 /><span>风格</span></div>
              {draft.data.mode === "cover" && draft.data.sourceAudio && <Button variant="ghost" size="sm" onClick={() => void detectStyle()} disabled={recognizingStyle || recognizingLyrics}>{recognizingStyle ? <Loader2 className="animate-spin" /> : <Ear />}从原曲识别</Button>}
            </div>
            <Input value={draft.data.title} onChange={event => draft.patch({ title: event.target.value })} placeholder="曲名（可选）" />
            <Textarea className="min-h-[92px] resize-y" value={draft.data.prompt} onChange={event => draft.patch({ prompt: event.target.value })} placeholder="例如：Mandarin modern pop R&B, warm female voice, synth bass, clean drums, 92 BPM" />
            <p className="ad-music-hint">写明曲风、情绪、主唱、乐器、速度和演唱语言，模型会逐字读取。</p>
            <div className="ad-music-chips" aria-label="常用风格">{STYLE_PRESETS.map(style => <button type="button" key={style} onClick={() => appendStyle(style)}>{style}</button>)}</div>
          </section>

          {has("lyrics") && (
            <section className="ad-music-section">
              <div className="ad-music-section-head">
                <div><Tags /><span>歌词</span></div>
                {draft.data.mode === "cover" && draft.data.sourceAudio && !draft.data.instrumental && <div className="ad-lyrics-head-actions">
                  <Button variant="ghost" size="sm" onClick={() => void detectLyrics()} disabled={recognizingStyle || recognizingLyrics || matchingLyrics}>{recognizingLyrics ? <Loader2 className="animate-spin" /> : <Ear />}从原曲识别</Button>
                  <Button variant="outline" size="sm" onClick={() => void previewLyricsMatch()} disabled={recognizingStyle || recognizingLyrics || matchingLyrics}>{matchingLyrics ? <Loader2 className="animate-spin" /> : <ListChecks />}按乐谱匹配段落</Button>
                </div>}
              </div>
              <div className="ad-music-switch-row">
                <div><strong><Guitar />纯音乐</strong><span>关闭人声并忽略歌词</span></div>
                <Switch checked={draft.data.instrumental} onCheckedChange={instrumental => draft.patch({ instrumental })} aria-label="纯音乐" />
              </div>
              {!draft.data.instrumental && <>
                <div className="ad-music-chips ad-section-chips" aria-label="插入歌词段落">{SECTION_TAGS.map(tag => <button type="button" key={tag} onClick={() => insertSection(tag)}>{tag}</button>)}</div>
                <Textarea ref={lyricsRef} className="min-h-[178px] resize-none overflow-hidden font-mono text-[12px] leading-5" value={draft.data.lyrics} onChange={event => draft.patch({ lyrics: event.target.value })} placeholder={'[Verse]\n写下主歌歌词…\n\n[Chorus]\n写下副歌歌词…'} />
                <p className="ad-music-hint">翻唱时尽量让新歌词各段行数与原曲一致，旋律贴合会更稳定。</p>
              </>}
            </section>
          )}

          {(supportsYue2Lora || supportsSingleLora) && (
            <section className="ad-music-section">
              <div className="ad-music-section-head">
                <div><SlidersHorizontal /><span>LoRA 适配器</span></div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    className="ad-cue-toggle"
                    onClick={() => void refreshLoras()}
                    title="刷新本地 LoRAs 目录"
                  >
                    <RefreshCw className="size-3" /> 刷新
                  </button>
                  <button
                    type="button"
                    className="ad-cue-toggle"
                    onClick={() => void native.openLoraDir().catch((e) => resultActionError(e, props.onNotice))}
                    title="打开本地 LoRAs 目录存放 .safetensors 文件"
                  >
                    <FolderOpen className="size-3" /> 目录
                  </button>
                  {props.onOpenLoraPage && (
                    <button
                      type="button"
                      className="ad-cue-toggle is-active"
                      onClick={props.onOpenLoraPage}
                      title="前往左侧「LoRA 训练」模块页，训练或管理本地 LoRA"
                    >
                      <Layers className="size-3" /> 前往训练 / 管理
                    </button>
                  )}
                </div>
              </div>

              {supportsYue2Lora && loraInventory.pairs.length > 0 && (
                <div className="ad-lora-pairs">
                  <span className="text-[11px] font-medium text-muted-foreground">一键套用双轨组合：</span>
                  {loraInventory.pairs.map((pair) => {
                    const active = draft.data.arLora === pair.arPath && draft.data.narLora === pair.narPath;
                    return (
                      <button
                        key={pair.group}
                        type="button"
                        className={`ad-cue-chip is-take ${active ? "is-selected" : ""}`}
                        onClick={() => applyLoraPair(pair)}
                        title={`同时挂载 AR + NAR${pair.trigger ? `（触发词：${pair.trigger}）` : ""}`}
                      >
                        {pair.name}
                      </button>
                    );
                  })}
                </div>
              )}

              {supportsYue2Lora ? (
                <div className="grid min-w-0 grid-cols-1 gap-2.5">
                  <div className="ad-lora-row">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-medium text-foreground">AR 规划 LoRA（作曲结构 / 曲风）</span>
                      <div className="flex items-center gap-1.5">
                        <button type="button" className="ad-emotion-toggle" onClick={() => void pickLoraFile("arLora")}>浏览…</button>
                        {draft.data.arLora && (
                          <button type="button" className="text-[11px] text-muted-foreground hover:text-foreground" onClick={() => draft.patch({ arLora: "" })}>
                            <X className="size-3" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="ad-lora-controls">
                      <AppSelect
                        value={draft.data.arLora}
                        onValueChange={(arLora) => draft.patch({ arLora })}
                        allowEmpty
                        emptyLabel="未挂载（原版 AR 底模）"
                        items={arLoraOptions}
                      />
                      <label className="ad-lora-scale" title="AR LoRA 强度">
                        <input
                          type="range"
                          min={0}
                          max={2}
                          step={0.05}
                          disabled={!draft.data.arLora}
                          value={Number(draft.data.arLoraScale || "1")}
                          onChange={(e) => draft.patch({ arLoraScale: e.target.value })}
                        />
                        <span>{Number(draft.data.arLoraScale || "1").toFixed(2)}</span>
                      </label>
                    </div>
                  </div>

                  <div className="ad-lora-row">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-medium text-foreground">NAR 声学 LoRA（唱腔音色 / 混音质感）</span>
                      <div className="flex items-center gap-1.5">
                        <button type="button" className="ad-emotion-toggle" onClick={() => void pickLoraFile("narLora")}>浏览…</button>
                        {draft.data.narLora && (
                          <button type="button" className="text-[11px] text-muted-foreground hover:text-foreground" onClick={() => draft.patch({ narLora: "" })}>
                            <X className="size-3" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="ad-lora-controls">
                      <AppSelect
                        value={draft.data.narLora}
                        onValueChange={(narLora) => draft.patch({ narLora })}
                        allowEmpty
                        emptyLabel="未挂载（原版 NAR 底模）"
                        items={narLoraOptions}
                      />
                      <label className="ad-lora-scale" title="NAR LoRA 强度">
                        <input
                          type="range"
                          min={0}
                          max={2}
                          step={0.05}
                          disabled={!draft.data.narLora}
                          value={Number(draft.data.narLoraScale || "1")}
                          onChange={(e) => draft.patch({ narLoraScale: e.target.value })}
                        />
                        <span>{Number(draft.data.narLoraScale || "1").toFixed(2)}</span>
                      </label>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="ad-lora-row">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-medium text-foreground">风格 LoRA（.safetensors）</span>
                    <div className="flex items-center gap-1.5">
                      <button type="button" className="ad-emotion-toggle" onClick={() => void pickLoraFile("lora")}>浏览…</button>
                      {draft.data.lora && (
                        <button type="button" className="text-[11px] text-muted-foreground hover:text-foreground" onClick={() => draft.patch({ lora: "" })}>
                          <X className="size-3" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="ad-lora-controls">
                    <AppSelect
                      value={draft.data.lora}
                      onValueChange={(lora) => draft.patch({ lora })}
                      allowEmpty
                      emptyLabel="未挂载（原版底模）"
                      items={singleLoraOptions}
                    />
                    <label className="ad-lora-scale" title="LoRA 强度">
                      <input
                        type="range"
                        min={0}
                        max={2}
                        step={0.05}
                        disabled={!draft.data.lora}
                        value={Number(draft.data.loraScale || "1")}
                        onChange={(e) => draft.patch({ loraScale: e.target.value })}
                      />
                      <span>{Number(draft.data.loraScale || "1").toFixed(2)}</span>
                    </label>
                  </div>
                </div>
              )}
              <p className="ad-music-hint">切 LoRA 或修改强度后会在下次生成前自动重载模型会话；清空即恢复原版底模。</p>
            </section>
          )}

          <section className="ad-music-section ad-music-essentials">
            <div className="ad-music-section-head"><div><ListMusic /><span>生成设置</span></div><span>{draft.data.mode === "cover" ? "翻唱会使用原曲作为旋律参考" : "留空时采用模型默认值"}</span></div>
            <div className="grid grid-cols-2 gap-3">
              {has("duration_sec") && <label className="ad-field"><span>时长（秒）</span><Input type="number" min="1" value={draft.data.duration} onChange={event => draft.patch({ duration: event.target.value })} placeholder="模型默认" /></label>}
              {has("seed") && <label className="ad-field"><span>随机种子</span><Input type="number" value={draft.data.seed} onChange={event => draft.patch({ seed: event.target.value })} placeholder="随机" /></label>}
            </div>
            {extra.length > 0 && <details>
              <summary className="cursor-pointer">高级参数</summary>
              <div className="mt-3 grid grid-cols-2 gap-3">
                {extra.map(param => {
                  const aliases: Record<string, keyof typeof draft.data> = { language: "language", negative_prompt: "negativePrompt", bpm: "bpm", keyscale: "keyscale", timesignature: "timesignature", num_inference_steps: "steps", guidance_scale: "guidance", sampler_mode: "sampler" };
                  const alias = aliases[param.name];
                  const value = alias ? String(draft.data[alias] ?? "") : String(draft.data.options[param.name] ?? "");
                  const change = (next: string) => alias ? draft.patch({ [alias]: next }) : draft.patch({ options: { ...draft.data.options, [param.name]: next } });
                  return <label className="ad-field" key={param.name}>
                    <span>{labels[param.name] || param.name}</span>
                    {param.values?.length || param.type === "bool"
                      ? <AppSelect value={value} onValueChange={change} allowEmpty emptyLabel="模型默认" items={param.type === "bool" ? [{ value: "true", label: "开启" }, { value: "false", label: "关闭" }] : param.values!.map(item => ({ value: item, label: item }))} />
                      : <Input type={param.type === "int" || param.type === "float" ? "number" : "text"} min={param.min} max={param.max} step={param.type === "int" ? 1 : "any"} value={value} onChange={event => change(event.target.value)} placeholder={param.default == null ? "模型默认" : String(param.default)} />}
                  </label>;
                })}
              </div>
            </details>}
          </section>
        </div>

        <div className="ad-action-bar ad-music-actionbar">
          <span className="text-[12px] text-muted-foreground">后台生成 · 自动保存到结果目录</span>
          <Button onClick={() => void run()}><Sparkles />{draft.data.mode === "cover" ? "开始翻唱" : draft.data.instrumental ? "生成纯音乐" : "创作音乐"}</Button>
        </div>
      </section>

      <TaskResultsPanel scope="music" presentation="music" title="生成结果" footer="完成后自动保存到结果目录（右键可操作）" emptyText="创作完成的音乐会出现在这里" emptyHint="可直接试听生成结果" onRetry={props.onRetry} onReuse={props.onReuse} onNotice={props.onNotice}>
        {task => <MusicResult task={task} onReuse={props.onReuse} onNotice={props.onNotice} />}
      </TaskResultsPanel>
      <Dialog open={Boolean(matchPreview)} onOpenChange={(open) => { if (!open) setMatchPreview(null); }}>
        <DialogContent className="w-[min(620px,calc(100%-32px))]">
          <DialogTitle>按乐谱匹配歌词段落</DialogTitle>
          <DialogDescription>只调整段落标签，不修改歌词文字。确认后再应用到编辑区。</DialogDescription>
          {matchPreview && <>
            <div className="ad-match-summary">
              <span>{matchPreview.matchedCount} 个段落已匹配</span>
              {matchPreview.uncertainCount > 0 && <span>{matchPreview.uncertainCount} 个段落保持原标签</span>}
            </div>
            <pre className="ad-match-preview tool-scroll">{matchPreview.lyrics}</pre>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setMatchPreview(null)}>取消</Button>
              <Button onClick={() => {
                draft.patch({ lyrics: matchPreview.lyrics });
                setMatchPreview(null);
                props.onNotice("已按乐谱更新歌词段落。");
              }}>应用</Button>
            </div>
          </>}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function MusicResult({ task, onReuse, onNotice }: { task: AppTask; onReuse?: (task: AppTask) => void; onNotice: (message: string) => void }) {
  const tracks = (task.tracks?.length ? task.tracks : task.resultPath ? [{ name: "music.wav", path: task.resultPath, url: task.audioUrl || "" }] : []).slice(0, 1);
  const title = musicTaskTitle(task);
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
    const height = onReuse ? 152 : 116;
    setContextMenu({
      x: Math.max(margin, Math.min(event.clientX, window.innerWidth - width - margin)),
      y: Math.max(margin, Math.min(event.clientY, window.innerHeight - height - margin)),
    });
  }

  async function runResultAction(action: "player" | "copy" | "reveal") {
    setContextMenu(null);
    try {
      if (action === "player") {
        stopAudio();
        await native.openMusicPlayer(task.id, title);
      } else if (action === "copy") {
        await native.copyFileToClipboard(resultPath);
        onNotice("已复制音乐文件，可在目标位置粘贴。");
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
        {tracks.length > 0 ? (
          tracks.map((track, index) => <WaveformPlayer key={track.path} src={track.url || convertFileSrc(track.path)} title={index === 0 ? title : `${title} · ${track.name}`} compact={tracks.length > 1} />)
        ) : (
          <div className="grid gap-1.5 rounded-[8px] border border-border bg-card px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <strong className="min-w-0 truncate text-[13px] font-medium" title={title}>{title}</strong>
              {task.resultDir && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void native.openPath(task.resultDir!).catch((error) => resultActionError(error, onNotice))}
                >
                  <FolderOpen /> 打开目录
                </Button>
              )}
            </div>
            {task.textResult && (
              <pre className="max-h-24 overflow-hidden whitespace-pre-wrap break-all font-mono text-[11px] leading-4 text-muted-foreground">
                {task.textResult}
              </pre>
            )}
          </div>
        )}
      </div>
      <Button variant="ghost" size="icon" className="ad-music-result-delete" title="删除结果记录" aria-label="删除结果记录" onClick={() => {
        void queue.remove(task.id).catch((error) => resultActionError(error, onNotice));
      }}><X /></Button>
      {task.warnings?.length ? (
        <div className="ad-music-result-warnings" role="status" title={task.warnings.join("\n")}>
          <AlertTriangle aria-hidden="true" />
          <span>{task.warnings.join("；")}</span>
        </div>
      ) : null}
      {contextMenu && createPortal(
        <div
          ref={contextMenuRef}
          className="ad-result-context-menu"
          role="menu"
          aria-label="音乐结果操作"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onContextMenu={event => event.preventDefault()}
        >
          <button type="button" role="menuitem" autoFocus onClick={() => void runResultAction("player")}>
            <Disc3 />
            <span>播放器播放</span>
          </button>
          {onReuse && (
            <button type="button" role="menuitem" onClick={() => { setContextMenu(null); onReuse(task); }}>
              <CornerUpLeft />
              <span>复用参数</span>
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => void runResultAction("copy")}>
            <Copy />
            <span>复制音乐</span>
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
