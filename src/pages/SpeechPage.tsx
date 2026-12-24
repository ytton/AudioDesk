import { TaskWarnings } from "@/components/TaskWarnings";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  Ellipsis,
  AudioLines,
  ChevronDown,
  FileUp,
  Languages,
  Layers,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  Star,
  Wand2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { EmotionControl, hasEmotionControl, type EmotionValues } from "@/components/EmotionControl";
import { ReferenceAudioInput } from "@/components/ReferenceAudioInput";
import { SendToMenu } from "@/components/SendToMenu";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { langPillClass } from "@/components/ToneManager";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { ComposeBlock, ComposeTabs, ComposeText, ModelBar, MoreParams } from "@/components/Compose";
import { Slider } from "@/components/ui/slider";
import { useWorkMenu } from "@/lib/workMenu";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { claimAudio, releaseAudio } from "@/lib/audioPlayback";
import { builtinVoiceLabel, builtinVoiceName, resolveBuiltinVoice } from "@/lib/builtinVoices";
import { packageById, visibleRequestParams } from "@/lib/catalog";
import { usePersistedDraft } from "@/lib/drafts";
import { executeAudio, executeSpeech } from "@/lib/jobs";
import { acceptsSpeechReference, preferredInstalledPackage } from "@/lib/modelOptions";
import { modelsForOperation } from "@/lib/modelDefaults";
import { native } from "@/lib/native";
import { notifyIfHidden, queue } from "@/lib/queue";
import { referenceTranscriptionModel } from "@/lib/referenceTranscription";
import {
  INLINE_CUE_PRESETS,
  matchCueToVoiceTake,
  planSpeechSegments,
  stripSpeechCues,
} from "@/lib/speechCues";
import { batchLines, scriptFromFile } from "@/lib/scriptImport";
import { SPEECH_TRANSLATE_TARGETS, translateSpeechScript } from "@/lib/speechTranslate";
import { resultActionError } from "@/lib/taskResults";
import type { AppTask, ReusePayload, Settings, SpeechMode, VoiceEntry } from "@/lib/types";
import { LANGUAGE_OPTIONS, withCurrentOption } from "@/lib/uiOptions";
import { useInstalledModels } from "@/lib/useInstalledModels";
import { useModelSelection } from "@/lib/useModelSelection";
import { avatarGradientClass, formatDuration } from "@/lib/utils";
import {
  formatTakeLabel,
  normalizeVoiceLanguage,
  resolveVoiceTake,
  voiceLanguageLabel,
  voiceLanguages,
} from "@/lib/voiceCard";

const DESIGN_PRESETS: { label: string; desc: string }[] = [
  { label: "温暖女旁白", desc: "温暖清澈、富有亲和力的年轻女性旁白，语速平稳，吐字自然清晰" },
  { label: "元气少女", desc: "清脆甜美、充满活力的少女声线，语调轻快上扬，带一点俏皮笑意" },
  { label: "清冷御姐", desc: "声线偏低、克制冷静且富有质感的成熟女声，吐字干练利落" },
  { label: "磁性男声", desc: "低沉富有磁性的成熟男声，稳重从容，适合解说与角色配音" },
  { label: "热血少年", desc: "清亮干脆、充满朝气的少年声线，语气昂扬有感染力" },
  { label: "悬疑低语", desc: "轻缓压低、略带气声与神秘紧张感的叙述嗓音，节奏克制" },
];


/**
 * 语音创作工作室：统一承载「文字配音 / 角色克隆」与「AI 声音设计」。
 * - 与音乐创作页保持一致的双栏工作室视觉骨架（#f8fafc 工作台 + 白底分组卡片）；
 * - 音色来源以分段切换呈现（内置音色 / 角色音色库 / 本次临时音频）；
 * - 角色音色库内置角色卡实时试听、多语种切换与语气胶囊点选；
 * - 声音设计成品支持一键「存为角色音色」进入角色声音工作室。
 */
export function SpeechPage(props: {
  settings: Settings;
  mode: SpeechMode;
  onMode: (m: SpeechMode) => void;
  voices: VoiceEntry[];
  selectedVoiceId?: string;
  onSelectedVoiceConsumed?: () => void;
  onNotice: (m: string) => void;
  onNeedModel: (packageId: string) => void;
  onRetry: (task: AppTask) => void;
  onReuse?: (task: AppTask) => void;
  onBrowseModels: () => void;
  /** 本次临时参考音频或声音设计成品可以一键带去音色制作，做成正式角色音色卡。 */
  onMakeCard?: (seed: { source?: string; name?: string; promptText?: string; language?: string }) => void;
  reuse?: ReusePayload | null;
  onReuseConsumed?: () => void;
  onVoicesRefresh?: () => void;
}) {
  const available = useMemo(() => modelsForOperation(props.mode), [props.mode]);
  const draft = usePersistedDraft("speech", props.mode, {
    familyId: "",
    packageId: "",
    modelDefault: "",
    text: "欢迎使用 AudioDesk。让文字拥有自然的声音。",
    voice: "",
    sharedVoice: "",
    sharedLanguage: "",
    sharedTake: "",
    language: "",
    speed: "1",
    seed: "",
    instruct: "",
    refText: "",
    emotion: "",
    emotionText: "",
    emotionVector: "",
    emotionAlpha: "",
    useEmotionText: false,
    referenceSource: "",
    referenceAudio: "",
    referenceName: "",
    referenceText: "",
    batch: false,
  });
  const { text, voice, sharedVoice, sharedLanguage, sharedTake, language, speed, seed, instruct, refText } = draft.data;

  const emotionValues: EmotionValues = useMemo(
    () => ({
      instruct: draft.data.instruct,
      emotion: draft.data.emotion,
      emotion_text: draft.data.emotionText,
      emotion_vector: draft.data.emotionVector,
      emotion_alpha: draft.data.emotionAlpha,
      use_emotion_text: draft.data.useEmotionText ? "true" : "",
    }),
    [
      draft.data.instruct,
      draft.data.emotion,
      draft.data.emotionText,
      draft.data.emotionVector,
      draft.data.emotionAlpha,
      draft.data.useEmotionText,
    ],
  );
  const setEmotionValues = (values: EmotionValues) =>
    draft.patch({
      instruct: values.instruct ?? "",
      emotion: values.emotion ?? "",
      emotionText: values.emotion_text ?? "",
      emotionVector: values.emotion_vector ?? "",
      emotionAlpha: values.emotion_alpha ?? "",
      useEmotionText: values.use_emotion_text === "true",
    });

  const setFamilyId = (familyId: string) =>
    draft.patch({ familyId, modelDefault: props.settings.modelDefaults?.[props.mode] || "" });
  const setPackageId = (packageId: string) =>
    draft.patch({ packageId, modelDefault: props.settings.modelDefaults?.[props.mode] || "" });
  const setText = (text: string) => draft.patch({ text });
  const setVoice = (voice: string) => draft.patch({ voice });
  const setSharedVoice = (sharedVoice: string) => draft.patch({ sharedVoice });
  const setLanguage = (language: string) => draft.patch({ language });
  const setSpeed = (speed: string) => draft.patch({ speed });
  const setSeed = (seed: string) => draft.patch({ seed });
  const setInstruct = (instruct: string) => draft.patch({ instruct });
  const setRefText = (refText: string) => draft.patch({ refText });

  const { installed, ready: installedReady, error: installedError } = useInstalledModels(
    props.settings.paths.modelsRoot,
    available,
  );
  const { family, pkg } = useModelSelection(
    available,
    installed,
    draft.data,
    props.settings.modelDefaults?.[props.mode] || "",
    draft.ready && installedReady,
    (selection, nextFamily) =>
      draft.patch({ ...selection, voice: resolveBuiltinVoice(nextFamily, "") }),
  );
  const draftReady = draft.ready;
  const builtinVoice = resolveBuiltinVoice(family, voice);
  const params = family ? visibleRequestParams(family) : [];
  const speedSpec = params.find((p) => p.name === "speed" || p.name === "speaking_rate");
  const hasInstruct = params.some((p) => /instruct|instruction|voice_desc/.test(p.name));
  const needsRefText = params.some((p) => p.name === "reference_text" && p.required);
  const showEmotion = props.mode !== "design" && hasEmotionControl(params);

  // 选中角色卡的语种与语气解析
  const selectedVoiceEntry = useMemo(
    () => props.voices.find((v) => v.id === sharedVoice) ?? null,
    [props.voices, sharedVoice],
  );
  const selectedVoiceTakes = useMemo(() => selectedVoiceEntry?.takes ?? [], [selectedVoiceEntry]);
  const selectedVoiceLanguages = useMemo(() => voiceLanguages(selectedVoiceTakes), [selectedVoiceTakes]);
  const effectiveSharedLang = useMemo(() => {
    const norm = normalizeVoiceLanguage(sharedLanguage);
    if (selectedVoiceLanguages.includes(norm)) return norm;
    const primary = selectedVoiceTakes.find((t) => t.primary);
    return primary ? normalizeVoiceLanguage(primary.language) : (selectedVoiceLanguages[0] ?? "");
  }, [sharedLanguage, selectedVoiceLanguages, selectedVoiceTakes]);
  const filteredVoiceTakes = useMemo(() => {
    if (selectedVoiceLanguages.length <= 1) return selectedVoiceTakes;
    return selectedVoiceTakes.filter((t) => normalizeVoiceLanguage(t.language) === effectiveSharedLang);
  }, [selectedVoiceTakes, selectedVoiceLanguages.length, effectiveSharedLang]);

  const acceptsReference = Boolean(family && pkg && acceptsSpeechReference(family, pkg));
  const requestedSource = draft.data.referenceSource || (sharedVoice ? "library" : "builtin");
  const referenceSource = requestedSource === "temporary" && !acceptsReference ? "builtin" : requestedSource;
  const usesReference = props.mode === "tts" && referenceSource !== "builtin" && acceptsReference;
  const activeLibraryTake = useMemo(
    () => (selectedVoiceEntry ? resolveVoiceTake(selectedVoiceEntry, effectiveSharedLang, sharedTake) : null),
    [selectedVoiceEntry, effectiveSharedLang, sharedTake],
  );
  const referencePath =
    referenceSource === "temporary"
      ? draft.data.referenceAudio
      : activeLibraryTake?.wavPath || selectedVoiceEntry?.wavPath || "";
  const referenceText = referenceSource === "temporary" ? draft.data.referenceText : refText;
  const setReferenceText = (value: string) =>
    referenceSource === "temporary" ? draft.patch({ referenceText: value }) : setRefText(value);
  const currentReference = useRef({ mode: props.mode, source: referenceSource, path: referencePath, text: referenceText });
  currentReference.current = { mode: props.mode, source: referenceSource, path: referencePath, text: referenceText };

  const mounted = useRef(false);
  const [transcriptTask, setTranscriptTask] = useState("");
  const [transcriptPreparing, setTranscriptPreparing] = useState(false);
  const transcriptLock = useRef(false);
  const [referencePreparing, setReferencePreparing] = useState(false);
  const [refEditorOpen, setRefEditorOpen] = useState(false);
  const [translatingScript, setTranslatingScript] = useState(false);
  const [translateMenuOpen, setTranslateMenuOpen] = useState(false);
  const [pickedTranslateLang, setPickedTranslateLang] = useState("");
  const [undoScript, setUndoScript] = useState<string | null>(null);
  const [cueBarOpen, setCueBarOpen] = useState(false);
  const translateMenuRef = useRef<HTMLDivElement | null>(null);
  const scriptTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!translateMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (translateMenuRef.current && !translateMenuRef.current.contains(event.target as Node)) {
        setTranslateMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTranslateMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [translateMenuOpen]);

  // 选中角色卡参考录音实时试听
  const [refPlaying, setRefPlaying] = useState(false);
  const refAudioEl = useRef<HTMLAudioElement | null>(null);
  const stopRefPreview = useRef(() => {});
  stopRefPreview.current = () => {
    refAudioEl.current?.pause();
    refAudioEl.current = null;
    setRefPlaying(false);
    releaseAudio(stopRefPreview.current);
  };
  useEffect(() => () => stopRefPreview.current(), []);
  useEffect(() => {
    stopRefPreview.current();
  }, [referencePath]);

  function toggleRefPreview() {
    if (refPlaying) {
      stopRefPreview.current();
      return;
    }
    if (!referencePath) return;
    const el = new Audio(convertFileSrc(referencePath));
    refAudioEl.current = el;
    claimAudio(stopRefPreview.current);
    setRefPlaying(true);
    el.onended = () => stopRefPreview.current();
    el.onerror = () => {
      stopRefPreview.current();
      props.onNotice("无法试听该参考录音");
    };
    void el.play().catch(() => stopRefPreview.current());
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!transcriptTask) return;
    return queue.subscribe((tasks) => {
      const task = tasks.find((item) => item.id === transcriptTask);
      if (task && ["completed", "failed", "cancelled", "interrupted"].includes(task.status)) {
        setTranscriptTask("");
        if (task.error) props.onNotice(`参考音频转录失败：${task.error}`);
      }
    });
  }, [transcriptTask]);

  useEffect(() => {
    if (!draftReady || !props.selectedVoiceId) return;
    const picked = props.voices.find((v) => v.id === props.selectedVoiceId);
    const primary = picked?.takes?.find((t) => t.primary) ?? picked?.takes?.[0];
    draft.patch({
      referenceSource: "library",
      sharedVoice: props.selectedVoiceId,
      sharedLanguage: primary ? normalizeVoiceLanguage(primary.language) : "",
      sharedTake: primary?.tone ?? "",
      refText: primary?.promptText || picked?.promptText || "",
    });
    props.onSelectedVoiceConsumed?.();
  }, [draftReady, props.selectedVoiceId]);

  useEffect(() => {
    if (!props.reuse || props.reuse.page !== "speech" || !draftReady) return;
    if (props.reuse.mode && props.reuse.mode !== props.mode) {
      props.onMode(props.reuse.mode);
      return;
    }
    if (props.reuse.prefill) {
      draft.patch(props.reuse.snapshot as Partial<typeof draft.data>);
      props.onReuseConsumed?.();
      return;
    }
    const s = props.reuse.snapshot;
    if (typeof s.text === "string") setText(s.text);
    if (typeof s.voice === "string") setVoice(s.voice);
    if (typeof s.sharedVoice === "string") setSharedVoice(s.sharedVoice);
    if (typeof s.instruct === "string") setInstruct(s.instruct);
    if (typeof s.refText === "string") setRefText(s.refText);
    if (typeof s.language === "string") setLanguage(s.language);
    if (typeof s.speed === "string") setSpeed(s.speed);
    if (typeof s.seed === "string") setSeed(s.seed);
    if (typeof s.family === "string") setFamilyId(s.family);
    if (typeof s.packageId === "string") setPackageId(s.packageId);
    draft.patch({
      sharedLanguage: String(s.sharedLanguage || ""),
      sharedTake: String(s.sharedTake || ""),
      referenceSource: String(s.referenceSource || (s.sharedVoice ? "library" : "builtin")),
      referenceAudio: String(s.referenceAudio || ""),
      referenceName: String(s.referenceName || ""),
      referenceText: String(s.referenceText || ""),
    });
    props.onReuseConsumed?.();
  }, [props.reuse, props.mode, draftReady]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const lines = useMemo(() => batchLines(text), [text]);
  const batching = props.mode === "tts" && draft.data.batch && lines.length > 1;

  async function importScript() {
    try {
      const path = await native.pickFile("导入台词", [["文本或字幕", ["txt", "md", "srt"]]]);
      if (!path) return;
      const imported = scriptFromFile(path, await native.readText(path));
      if (!imported) {
        props.onNotice("文件里没有可用的文字");
        return;
      }
      setUndoScript(text.trim() ? text : null);
      setText(imported);
      const count = batchLines(imported).length;
      if (/\.srt$/i.test(path) && count > 1) draft.patch({ batch: true });
      props.onNotice(`已导入 ${count} 行台词`);
    } catch (error) {
      props.onNotice(`无法导入：${error instanceof Error ? error.message : String(error)}。文本文件需要是 UTF-8 编码。`);
    }
  }

  function submit() {
    if (!draftReady) return;
    if (referencePreparing) {
      props.onNotice("参考音频准备中，请稍候");
      return;
    }
    if (!family || !pkg) {
      props.onNotice("当前模式没有可用模型，请先在模型管理中安装。");
      return;
    }
    if (!installed.has(pkg.id)) {
      props.onNeedModel(pkg.id);
      return;
    }
    if (props.mode !== "design" && referenceSource === "library" && !props.voices.some((v) => v.id === sharedVoice)) {
      props.onNotice("请先选择一个角色音色。");
      return;
    }
    if (props.mode !== "design" && referenceSource === "library" && !acceptsReference) {
      props.onNotice("当前模型不能克隆声音，请改用内置音色，或换一个支持克隆的模型。");
      return;
    }
    if (props.mode !== "design" && referenceSource === "temporary" && !referencePath) {
      props.onNotice("请先选择或录制参考音频。");
      return;
    }
    if (usesReference && !referenceText.trim() && needsRefText) {
      setRefEditorOpen(true);
      props.onNotice("当前模型需要参考文本，请填写或自动转录参考录音内容。");
      return;
    }
    if (props.mode === "design" && !instruct.trim()) {
      props.onNotice("请先填写声音描述，告诉模型你想设计什么样的声音。");
      return;
    }
    if (!planSpeechSegments(text).length) {
      props.onNotice("请先输入要合成的台词正文。");
      return;
    }
    const snapshot = {
      family: family.family,
      packageId: pkg.id,
      precision: pkg.precision,
      voice: props.mode === "design" ? "" : builtinVoice,
      sharedVoice,
      sharedLanguage: effectiveSharedLang,
      sharedTake,
      language,
      speed,
      seed,
      instruct,
      refText,
      emotion: draft.data.emotion,
      emotionText: draft.data.emotionText,
      emotionVector: draft.data.emotionVector,
      emotionAlpha: draft.data.emotionAlpha,
      useEmotionText: draft.data.useEmotionText,
      mode: props.mode,
      referenceSource,
      referenceAudio: draft.data.referenceAudio,
      referenceName: draft.data.referenceName,
      referenceText: draft.data.referenceText,
    };
    const taskTitle =
      props.mode === "design"
        ? `声音设计 · ${instruct.trim().slice(0, 14)}`
        : referenceSource === "library" && selectedVoiceEntry
          ? `角色配音 · ${selectedVoiceEntry.displayName}${activeLibraryTake ? `（${formatTakeLabel(activeLibraryTake)}）` : ""}`
          : "文字配音";
    const scripts = batching ? lines : [text];
    // 队列按提交顺序执行，逐条入队即可保证成品顺序与台词一致
    scripts.forEach((script, index) => {
      const last = index === scripts.length - 1;
      queue.enqueue(props.mode, scripts.length > 1 ? `${taskTitle} ${index + 1}/${scripts.length}` : taskTitle, { ...snapshot, text: script }, (task, signal) =>
        executeSpeech(task, signal, props.settings, props.voices).then(async (patch) => {
          if (last) await notifyIfHidden("AudioDesk", props.mode === "design" ? "声音设计已完成" : scripts.length > 1 ? `${scripts.length} 条配音已全部处理` : "语音生成已完成");
          return patch;
        }),
      );
    });
    props.onNotice(scripts.length > 1 ? `${scripts.length} 条台词已进入队列，会依次生成。` : "任务已进入队列，完成后自动保存到结果目录。");
  }

  async function transcribeReference() {
    if (transcriptLock.current || transcriptTask) return;
    const target = { ...currentReference.current };
    if (!target.path) {
      props.onNotice("请先选择参考音频");
      return;
    }
    transcriptLock.current = true;
    setTranscriptPreparing(true);
    try {
      const asr = await referenceTranscriptionModel(props.settings);
      const current = currentReference.current;
      if (!mounted.current || current.mode !== target.mode || current.source !== target.source || current.path !== target.path) {
        return;
      }
      if (!asr) {
        props.onNotice("没有已安装的转录模型，请在模型管理中安装语音识别模型。");
        return;
      }
      if (!asr.installed) {
        props.onNeedModel(asr.pkg.id);
        return;
      }
      const task = queue.enqueue(
        "asr",
        `参考音频转录 · ${asr.family.display_name}`,
        { tool: "asr", family: asr.family.family, packageId: asr.pkg.id, file: target.path, language: effectiveSharedLang || language },
        async (t, signal) => {
          const result = await executeAudio(t, signal, props.settings, props.voices);
          const cur = currentReference.current;
          if (
            mounted.current &&
            result.status !== "cancelled" &&
            result.textResult &&
            cur.mode === target.mode &&
            cur.source === target.source &&
            cur.path === target.path &&
            cur.text === target.text
          ) {
            setReferenceText(result.textResult);
            props.onNotice("已填入参考文本，请核对录音内容");
          }
          return result;
        },
      );
      setTranscriptTask(task.id);
      props.onNotice(`参考音频转录已加入队列（${asr.pkg.display_name || asr.pkg.id}）`);
    } catch (error) {
      props.onNotice(error instanceof Error ? error.message : String(error));
    } finally {
      transcriptLock.current = false;
      if (mounted.current) setTranscriptPreparing(false);
    }
  }

  const plannedSegments = useMemo(() => planSpeechSegments(text), [text]);
  const segmentCount = plannedSegments.length;
  const hasInlineCues = useMemo(
    () => plannedSegments.some((seg) => Boolean(seg.cue || seg.pauseBeforeMs)),
    [plannedSegments],
  );
  const spokenCharCount = useMemo(() => stripSpeechCues(text).length, [text]);
  const cueVoiceTones = useMemo(() => {
    if (props.mode !== "tts" || referenceSource !== "library") return [];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const take of filteredVoiceTakes) {
      const toneName = take.tone.trim();
      const key = toneName.toLowerCase();
      if (!toneName || seen.has(key)) continue;
      seen.add(key);
      list.push(toneName);
    }
    return list;
  }, [props.mode, referenceSource, filteredVoiceTakes]);
  const presetCueChips = useMemo(() => {
    const taken = new Set(cueVoiceTones.map((toneName) => toneName.toLowerCase()));
    return INLINE_CUE_PRESETS.filter((preset) => !taken.has(preset.toLowerCase()));
  }, [cueVoiceTones]);

  function insertInlineCue(cue: string, isPause = false) {
    const el = scriptTextareaRef.current;
    const tag = `{{${cue}}}`;
    const start = el ? (el.selectionStart ?? text.length) : text.length;
    const end = el ? (el.selectionEnd ?? start) : text.length;
    const selected = text.slice(start, end);
    const before = text.slice(0, start);
    const after = text.slice(end);
    let inserted: string;
    if (!isPause && cue !== "默认" && selected.trim()) {
      inserted = `${tag} ${selected} {{默认}}`;
    } else {
      const prefix = before && !/[\s\n]$/.test(before) ? " " : "";
      const suffix = after && !/^[\s\n]/.test(after) ? " " : "";
      inserted = `${prefix}${tag}${suffix || " "}`;
    }
    const nextCursor = start + inserted.length;
    setText(`${before}${inserted}${after}`);
    if (undoScript !== null) setUndoScript(null);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  }
  // 快捷翻译默认目标语言：优先「目标语言」下拉，其次选中角色卡语种，最后记住所选翻译语言
  const smartTranslateLang = useMemo(() => {
    const explicit = normalizeVoiceLanguage(language);
    if (explicit) return explicit;
    if (props.mode === "tts" && referenceSource === "library" && effectiveSharedLang) {
      return effectiveSharedLang;
    }
    return pickedTranslateLang;
  }, [language, props.mode, referenceSource, effectiveSharedLang, pickedTranslateLang]);

  async function runQuickTranslate(targetCode: string) {
    if (translatingScript) return;
    const currentText = text.trim();
    if (!currentText) {
      props.onNotice("请先在台词框里输入内容再翻译");
      return;
    }
    setTranslateMenuOpen(false);
    setPickedTranslateLang(targetCode);
    setTranslatingScript(true);
    try {
      const latestSettings = await native.getSettings().catch(() => props.settings);
      const res = await translateSpeechScript({
        text: currentText,
        targetLanguage: targetCode,
        settings: latestSettings,
        tone: props.mode === "tts" ? (activeLibraryTake?.tone || draft.data.emotionText || draft.data.emotion) : undefined,
        voiceDescription: props.mode === "design" ? instruct : undefined,
      });
      if (!mounted.current) return;
      setUndoScript(text);
      setText(res.text);
      props.onNotice(`已翻译为${res.target.label}台词`);
    } catch (error) {
      if (mounted.current) props.onNotice(error instanceof Error ? error.message : String(error));
    } finally {
      if (mounted.current) setTranslatingScript(false);
    }
  }

  const showRefTextarea =
    referenceSource === "temporary" || refEditorOpen || (usesReference && needsRefText && !referenceText.trim());

  const activeSummary =
    props.mode === "design"
      ? "AI 声音设计"
      : referenceSource === "library" && selectedVoiceEntry
        ? `${selectedVoiceEntry.displayName}${activeLibraryTake ? ` · ${formatTakeLabel(activeLibraryTake)}` : ""}`
        : referenceSource === "temporary"
          ? draft.data.referenceName || "临时参考音频"
          : (family && builtinVoice && builtinVoiceName(family.family, builtinVoice)) || "模型默认音色";

  return (
    <div className="ad-work ad-speech-work">
      <section className="cp-sheet" style={{ "--tone": props.mode === "design" ? "var(--voice)" : "var(--speech)" } as React.CSSProperties}>
        <ModelBar
          label="语音模型"
          available={available}
          family={family}
          packageId={pkg?.id}
          installed={installed}
          installedReady={installedReady}
          onFamily={(id) => {
            setFamilyId(id);
            const next = available.find((f) => f.family === id);
            setPackageId(next ? preferredInstalledPackage(next, installed)?.id ?? "" : "");
            setVoice(resolveBuiltinVoice(next, ""));
          }}
          onPackage={setPackageId}
        >
          <ComposeTabs<SpeechMode> label="语音创作模式" value={props.mode} onChange={props.onMode} items={[{ value: "tts", label: "配音" }, { value: "design", label: "设计声音" }]} />
        </ModelBar>

        <div className="cp-body tool-scroll">
          {draft.error && <p role="status" className="cp-status">{draft.error}</p>}
          {installedError && <p role="status" className="cp-status">{installedError}</p>}
          {!pkg && (
            <p role="status" className="cp-status">
              当前模式还没有可用的模型。
              <button type="button" className="sd-link" onClick={props.onBrowseModels}>去模型管理</button>
            </p>
          )}

          {props.mode === "design" && (
            <ComposeBlock title="声音描述">
              <ComposeText
                className="is-script"
                value={instruct}
                onChange={(e) => setInstruct(e.target.value)}
                aria-label="声音描述"
                placeholder="用一句话描述这个人的声音，例如：温暖清澈的年轻女性，吐字自然，语速平稳，带一点笑意"
              />
              <div className="cp-words" role="group" aria-label="常用声线">
                {DESIGN_PRESETS.map((preset) => (
                  <button key={preset.label} type="button" aria-pressed={instruct.trim() === preset.desc} onClick={() => setInstruct(preset.desc)}>{preset.label}</button>
                ))}
              </div>
            </ComposeBlock>
          )}

          <ComposeBlock
            title={props.mode === "design" ? "试读台词" : "台词"}
            tools={<>
              {props.mode === "tts" && (
                <button
                  type="button"
                  className={`sd-tool${cueBarOpen || hasInlineCues ? " is-on" : ""}`}
                  aria-expanded={cueBarOpen}
                  title="在句子中间切换语气或插入停顿"
                  onClick={() => setCueBarOpen((v) => !v)}
                >
                  <Sparkles />语气
                </button>
              )}
              <div ref={translateMenuRef} className="relative flex">
                <button
                  type="button"
                  className="sd-tool"
                      disabled={translatingScript || !text.trim()}
                      title={
                        smartTranslateLang
                          ? `用 AI 将台词自然翻译为${voiceLanguageLabel(smartTranslateLang)}`
                          : "选择目标语种并用 AI 快捷翻译台词"
                      }
                      onClick={() => {
                        if (smartTranslateLang) void runQuickTranslate(smartTranslateLang);
                        else setTranslateMenuOpen((v) => !v);
                      }}
                >
                  {translatingScript ? <Loader2 className="animate-spin" /> : <Languages />}
                  {translatingScript ? "翻译中…" : smartTranslateLang ? `译为${voiceLanguageLabel(smartTranslateLang)}` : "翻译"}
                </button>
                <button
                  type="button"
                  className="sd-tool"
                  disabled={translatingScript || !text.trim()}
                  aria-label="选择翻译目标语种"
                  aria-expanded={translateMenuOpen}
                  onClick={() => setTranslateMenuOpen((v) => !v)}
                >
                  <ChevronDown />
                </button>
                  {translateMenuOpen && (
                    <div className="ad-translate-menu" role="menu" aria-label="翻译为指定语种">
                      <p className="ad-translate-menu-title">翻译台词为</p>
                      <div className="ad-translate-menu-grid">
                        {SPEECH_TRANSLATE_TARGETS.map((item) => (
                          <button
                            key={item.code}
                            type="button"
                            role="menuitem"
                            className={`ad-translate-option ${smartTranslateLang === item.code ? "is-active" : ""}`}
                            onClick={() => void runQuickTranslate(item.code)}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
              </div>
              {undoScript !== null && !translatingScript && (
                <button type="button" className="sd-tool" title="恢复修改前的台词" onClick={() => { setText(undoScript); setUndoScript(null); }}><RotateCcw />恢复原文</button>
              )}
              <button type="button" className="sd-tool" title="导入 TXT、Markdown 或 SRT 字幕" onClick={() => void importScript()}><FileUp />导入</button>
              {text.trim() && <button type="button" className="sd-tool" aria-label="清空台词" title="清空台词" onClick={() => { setText(""); setUndoScript(null); }}><X /></button>}
            </>}
          >
            {props.mode === "tts" && cueBarOpen && (
              <div className="ad-cue-bar">
                <div className="ad-cue-chips">
                  {cueVoiceTones.map((toneName) => (
                    <button
                      key={`take::${toneName}`}
                      type="button"
                      className="ad-cue-chip is-take"
                      title={`插入 {{${toneName}}}（自动命中该角色卡的“${toneName}”真实录音）`}
                      onClick={() => insertInlineCue(toneName)}
                    >
                      <Star className="size-2.5" />
                      {toneName}
                    </button>
                  ))}
                  {presetCueChips.map((preset) => (
                    <button
                      key={`preset::${preset}`}
                      type="button"
                      className={`ad-cue-chip ${preset === "默认" ? "is-reset" : ""}`}
                      title={preset === "默认" ? "插入 {{默认}} 恢复默认语气" : `插入 {{${preset}}} 切换后续台词情绪`}
                      onClick={() => insertInlineCue(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="ad-cue-chip is-pause"
                    title="在当前位置插入 0.4 秒自然停顿"
                    onClick={() => insertInlineCue("停顿 0.4s", true)}
                  >
                    + 0.4s 停顿
                  </button>
                </div>
                <p className="ad-cue-hint">
                  用 <code>{"{{语气}}"}</code> 随时切情绪（选中文字点按钮可一键包裹），不与模型原生{" "}
                  <code>[laugh]</code> / <code>(sigh)</code> / <code>{"<|laughter|>"}</code> 冲突
                </p>
              </div>
            )}
            <ComposeText
              ref={scriptTextareaRef}
              className="is-script"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (undoScript !== null) setUndoScript(null);
              }}
              aria-label="台词"
              placeholder={props.mode === "design" ? "写一句让新声音试读的话" : "写下要说的话"}
            />
            {(spokenCharCount > 0 || lines.length > 1 || draft.data.batch) && (
              <div className="cp-row justify-between">
                <span className="cp-note tabular-nums">
                  {spokenCharCount} 字{segmentCount > 1 ? (hasInlineCues ? `，${segmentCount} 段语气自动拼接` : `，自动分 ${segmentCount} 段合并`) : ""}
                </span>
                {props.mode === "tts" && (lines.length > 1 || draft.data.batch) && (
                  <label className="cp-switch text-[12px]" title={batching ? `将生成 ${lines.length} 个独立音频` : "关闭时，所有行合成为一段完整音频"}>
                    <span>每行单独生成一条</span>
                    <Switch checked={draft.data.batch} onCheckedChange={(batch) => draft.patch({ batch })} />
                  </label>
                )}
              </div>
            )}
            {props.mode === "tts" && hasInlineCues && plannedSegments.length > 0 && (
              <div className="ad-cue-preview" aria-label="多语气分段预览">
                <div className="ad-cue-preview-head">
                  <span>将按 {plannedSegments.length} 段多语气合成并自动拼接</span>
                  <span>模型原生 [laugh] / (sigh) 原样透传</span>
                </div>
                <div className="ad-cue-seg-list">
                  {plannedSegments.map((seg, idx) => {
                    const matchedTake =
                      referenceSource === "library" && selectedVoiceEntry && seg.takeHint
                        ? matchCueToVoiceTake(selectedVoiceEntry, effectiveSharedLang, seg.takeHint)
                        : null;
                    return (
                      <div key={`${idx}-${seg.cue || "default"}-${seg.text.slice(0, 12)}`} className="ad-cue-seg">
                        {seg.pauseBeforeMs ? (
                          <span className="ad-cue-seg-pause" title={`段前静音停顿 ${seg.pauseBeforeMs}ms`}>
                            +{(seg.pauseBeforeMs / 1000).toFixed(seg.pauseBeforeMs % 100 === 0 ? 1 : 2)}s
                          </span>
                        ) : null}
                        <span className={`ad-cue-seg-badge ${seg.cue ? "" : "is-default"}`}>
                          {seg.cue || "默认语气"}
                        </span>
                        {matchedTake && (
                          <span className="ad-cue-seg-take" title={`自动匹配角色卡真实录音：${matchedTake.tone}`}>
                            <Star className="size-2.5" /> 角色录音
                          </span>
                        )}
                        <span className="ad-cue-seg-text" title={seg.text}>
                          {seg.text}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </ComposeBlock>

          {props.mode === "tts" && (
            <ComposeBlock
              title="声音"
              tools={<ComposeTabs
                label="音色来源"
                value={referenceSource}
                onChange={(next) => draft.patch({ referenceSource: next })}
                items={[
                  { value: "library", label: "音色库" },
                  { value: "builtin", label: "内置音色" },
                  { value: "temporary", label: "临时音频", hidden: !acceptsReference },
                ]}
              />}
            >
              {referenceSource === "builtin" && (
                <AppSelect
                  value={builtinVoice}
                  onValueChange={setVoice}
                  allowEmpty={!family?.builtin_voices.length}
                  emptyLabel="模型默认音色"
                  items={(family?.builtin_voices ?? []).slice(0, 80).map((value) => ({ value, label: builtinVoiceLabel(family!.family, value) }))}
                />
              )}

              {referenceSource === "library" && (props.voices.length === 0 ? (
                <div className="cp-drop">
                  <span>音色库还是空的，先做一张声音卡，就能让它说任何话</span>
                  {props.onMakeCard && <Button size="sm" variant="outline" onClick={() => props.onMakeCard?.({})}><Layers />去制作</Button>}
                </div>
              ) : (
                <>
                  <div className="cp-voice">
                    <span className={`ad-voice-avatar size-10 text-[15px] ${selectedVoiceEntry ? avatarGradientClass(selectedVoiceEntry.id) : ""}`} aria-hidden="true">
                      {selectedVoiceEntry?.displayName.trim().charAt(0).toUpperCase() || <AudioLines className="size-4" />}
                    </span>
                    <AppSelect
                      value={sharedVoice}
                      onValueChange={(id) => {
                        const picked = props.voices.find((v) => v.id === id);
                        const primary = picked?.takes?.find((t) => t.primary) ?? picked?.takes?.[0];
                        draft.patch({
                          sharedVoice: id,
                          sharedLanguage: primary ? normalizeVoiceLanguage(primary.language) : "",
                          sharedTake: primary?.tone ?? "",
                          refText: primary?.promptText || picked?.promptText || "",
                        });
                      }}
                      allowEmpty
                      emptyLabel="选择一个声音"
                      items={props.voices.map((v) => {
                        const langs = voiceLanguages(v.takes ?? []).filter(Boolean).map(voiceLanguageLabel).join(" / ");
                        return {
                          value: v.id,
                          label: langs ? `${v.displayName}（${langs}）` : v.displayName,
                          description: v.promptText.slice(0, 40),
                        };
                      })}
                    />
                    {selectedVoiceEntry && referencePath && (
                      <button
                        type="button"
                        className={`voice-play size-9 shrink-0 ${refPlaying ? "is-playing" : ""}`}
                        title={refPlaying ? "停止试听" : "试听当前参考录音"}
                        aria-label={refPlaying ? "停止试听" : "试听参考录音"}
                        onClick={toggleRefPreview}
                      >
                        {refPlaying ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                      </button>
                    )}
                  </div>
                  {selectedVoiceEntry && !acceptsReference && <p className="cp-status !p-0">当前模型不能克隆声音，请换一个支持克隆的模型</p>}
                  {selectedVoiceEntry && selectedVoiceLanguages.length > 1 && (
                    <div className="cp-line">
                      <span>语种</span>
                            <div className="ad-lang-tabs" role="tablist" aria-label="选择角色配音语种">
                              {selectedVoiceLanguages.map((code) => {
                                const count = selectedVoiceTakes.filter((t) => normalizeVoiceLanguage(t.language) === code).length;
                                return (
                                  <button
                                    key={code || "__default__"}
                                    type="button"
                                    role="tab"
                                    aria-selected={effectiveSharedLang === code}
                                    className="ad-lang-tab"
                                    onClick={() => {
                                      const nextTake = resolveVoiceTake(selectedVoiceEntry, code, "");
                                      draft.patch({
                                        sharedLanguage: code,
                                        sharedTake: nextTake?.tone ?? "",
                                        refText: nextTake?.promptText || refText,
                                      });
                                    }}
                                  >
                                    {voiceLanguageLabel(code)} <span className="ad-lang-tab-count">{count}</span>
                                  </button>
                                );
                              })}
                            </div>
                    </div>
                  )}
                  {selectedVoiceEntry && filteredVoiceTakes.length > 1 && (
                    <div className="cp-line">
                      <span>语气</span>
                      <div className="cp-words" role="group" aria-label="语气样本">
                              {filteredVoiceTakes.map((t) => {
                                const active = (sharedTake || activeLibraryTake?.tone) === t.tone;
                                return (
                                  <button
                                    key={`${normalizeVoiceLanguage(t.language)}::${t.tone}`}
                                    type="button"
                                    aria-pressed={active}
                                    onClick={() => draft.patch({ sharedTake: t.tone, refText: t.promptText || refText })}
                                  >
                                    {t.primary && <Star className="size-2.5 shrink-0" />}
                                    <span>{t.tone}</span>
                                  </button>
                                );
                              })}
                      </div>
                    </div>
                  )}
                  {selectedVoiceEntry && usesReference && !showRefTextarea && (
                    <p className="cp-note">
                      <span title={referenceText}>参考录音{activeLibraryTake?.durationSec != null ? ` ${activeLibraryTake.durationSec.toFixed(1)} 秒` : ""}：{referenceText || "还没有填写原话"}</span>
                      <button type="button" className="sd-link shrink-0" onClick={() => setRefEditorOpen(true)}>编辑</button>
                    </p>
                  )}
                </>
              ))}

              {referenceSource === "temporary" && (
                <ReferenceAudioInput
                  path={draft.data.referenceAudio}
                  name={draft.data.referenceName}
                  onNotice={props.onNotice}
                  onBusyChange={setReferencePreparing}
                  onChange={(path, name) =>
                    draft.setData((previous) => ({
                      ...previous,
                      referenceAudio: path,
                      referenceName: name,
                      referenceText: previous.referenceAudio && path !== previous.referenceAudio ? "" : previous.referenceText,
                    }))
                  }
                />
              )}

              {usesReference && showRefTextarea && (
                <div className="ad-field">
                  <span className="flex items-center justify-between gap-2">
                    <span>参考录音里说的原话{needsRefText && <em className="ml-1 not-italic text-warning">（当前模型必填）</em>}</span>
                    <span className="cp-tools">
                      <button
                        type="button"
                        className="sd-tool"
                          disabled={!referencePath || referencePreparing || transcriptPreparing || Boolean(transcriptTask)}
                          onClick={() => void transcribeReference()}
                        >
                          {transcriptPreparing || transcriptTask ? (
                            <Loader2 className="size-3 animate-spin" />
                          ) : (
                            <Wand2 className="size-3" />
                          )}
                          {transcriptPreparing ? "选择模型…" : transcriptTask ? "转录中…" : "自动转录"}
                        </button>
                      {referenceSource === "library" && <button type="button" className="sd-tool" onClick={() => setRefEditorOpen(false)}>收起</button>}
                      {referenceSource === "temporary" && props.onMakeCard && (
                        <button type="button" className="sd-tool" disabled={!referencePath || referencePreparing} onClick={() =>
                          props.onMakeCard?.({
                            source: draft.data.referenceAudio,
                            name: draft.data.referenceName,
                            promptText: referenceText,
                            language,
                          })
                        }><Layers />存进音色库</button>
                      )}
                    </span>
                  </span>
                  <Textarea value={referenceText} onChange={(event) => setReferenceText(event.target.value)} rows={2} className="min-h-[60px]" placeholder="逐字填写，克隆会更像" aria-label="参考录音里说的原话" />
                </div>
              )}
            </ComposeBlock>
          )}

          <ComposeBlock title="演绎">
            {showEmotion && <EmotionControl params={params} values={emotionValues} onChange={setEmotionValues} />}
            <div className="cp-params">
              <label className="ad-field">
                <span>语言</span>
                <AppSelect value={language} onValueChange={setLanguage} allowEmpty emptyLabel="自动检测" items={withCurrentOption(LANGUAGE_OPTIONS, language)} />
              </label>
              {speedSpec && (
                <div className="ad-field">
                  <span>语速</span>
                  <Slider aria-label="语速" min={speedSpec.min ?? 0.5} max={speedSpec.max ?? 2} step={0.05} origin={1} digits={2} value={Number(speed || "1")} onChange={(value) => setSpeed(String(value))} className="h-[34px]" />
                </div>
              )}
            </div>
            <MoreParams>
              <label className="ad-field">
                <span>随机种子</span>
                <Input value={seed} onChange={(e) => setSeed(e.target.value)} placeholder="随机" />
              </label>
              {hasInstruct && props.mode !== "design" && !showEmotion && (
                <label className="ad-field">
                  <span>演绎指令</span>
                  <Input value={instruct} onChange={(e) => setInstruct(e.target.value)} placeholder="例如：语速慢一点，像在讲睡前故事" />
                </label>
              )}
            </MoreParams>
          </ComposeBlock>
        </div>

        <footer className="cp-foot">
          <div title={activeSummary}>{activeSummary}</div>
          <Button onClick={() => submit()} disabled={referencePreparing} title="Ctrl + Enter">
            {props.mode === "design" ? <Sparkles /> : <Play />}
            {props.mode === "design" ? "生成声音" : batching ? `生成 ${lines.length} 条` : "开始生成"}
          </Button>
        </footer>
      </section>

      <TaskResultsPanel
        scope={props.mode}
        presentation="speech"
        title={props.mode === "design" ? "声音设计结果" : "配音结果"}
        emptyText={props.mode === "design" ? "设计出的新声音会出现在这里" : "生成的配音会出现在这里"}
        emptyHint={props.mode === "design" ? "试听满意后可一键存为角色音色卡" : "支持波形试听、一键复制与存为角色音色"}
        footer="生成文件保存在设置的结果目录"
        onRetry={props.onRetry}
        onReuse={props.onReuse}
        onNotice={props.onNotice}
      >
        {(task) => (
          <SpeechResult
            task={task}
            voices={props.voices}
            onNotice={props.onNotice}
            onMakeCard={props.onMakeCard}
          />
        )}
      </TaskResultsPanel>
    </div>
  );
}

function SpeechResult({
  task,
  voices,
  onNotice,
  onMakeCard,
}: {
  task: AppTask;
  voices: VoiceEntry[];
  onNotice: (message: string) => void;
  onMakeCard?: (seed: { source?: string; name?: string; promptText?: string; language?: string }) => void;
}) {
  const openMenu = useWorkMenu();
  const spokenText = stripSpeechCues(String(task.snapshot.text || "")) || task.title;
  const voiceId = String(task.snapshot.sharedVoice || "");
  const voiceName = voiceId
    ? voices.find((v) => v.id === voiceId)?.displayName || voiceId
    : builtinVoiceName(String(task.snapshot.family || ""), String(task.snapshot.voice || ""));
  const lang = normalizeVoiceLanguage(String(task.snapshot.sharedLanguage || task.snapshot.language || ""));
  const tone = String(task.snapshot.sharedTake || "");
  const modelName = packageById(String(task.snapshot.packageId || ""))?.pkg.display_name || "";
  const time = new Date(task.createdAt);
  const timeLabel = Number.isNaN(time.getTime())
    ? ""
    : time.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

  return (
    <div className="ad-speech-result group">
      <div className="ad-speech-result-head">
        <p className="ad-speech-result-script" title={spokenText}>
          {spokenText}
        </p>
        <div className="ad-speech-result-tools">
          {task.kind === "design" && task.resultPath && onMakeCard && (
            <button
              type="button"
              className="ad-speech-save-pill"
              title="把这段设计出的声音存进音色库"
              onClick={() => onMakeCard({ source: task.resultPath, name: "设计音色", promptText: spokenText, language: String(task.snapshot.language || "") })}
            >
              <Layers className="size-3" /> 存为音色
            </button>
          )}
          {task.resultPath && <SendToMenu payload={{ path: task.resultPath, title: spokenText, text: spokenText, language: String(task.snapshot.language || "") }} />}
          <button type="button" className="ad-tone-btn" aria-label="更多操作" aria-haspopup="menu" title="更多操作" onClick={(event) => openMenu(event, task)}>
            <Ellipsis className="size-3.5" />
          </button>
          <button
            type="button"
            className="ad-tone-btn is-danger"
            title="删除记录"
            aria-label="删除记录"
            onClick={() => {
              void queue.remove(task.id).catch((error) => resultActionError(error, onNotice));
            }}
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>

      {task.resultPath && (
        <WaveformPlayer
          src={task.audioUrl || convertFileSrc(task.resultPath)}
          compact
          tone="speech"
          trackTitle={spokenText}
          kind={task.kind}
          path={task.resultPath}
        />
      )}

      <div className="ad-speech-result-meta">
        {voiceName && <span className="ad-speech-meta-voice">{voiceName}</span>}
        {lang && <span className={`ad-lang-pill ${langPillClass(lang)}`}>{voiceLanguageLabel(lang)}</span>}
        {tone && <span className="ad-speech-meta-tone">{tone}</span>}
        {modelName && <span className="truncate" title={modelName}>{modelName}</span>}
        {timeLabel && <time dateTime={task.createdAt} className="ml-auto shrink-0 tabular-nums">{timeLabel}</time>}
        {task.elapsedMs != null && (
          <span
            className="shrink-0 tabular-nums"
            title={task.rtf ? `实时率 RTF ${task.rtf}` : undefined}
          >
            · {formatDuration(task.elapsedMs)}
          </span>
        )}
      </div>

      <TaskWarnings warnings={task.warnings} />
    </div>
  );
}
