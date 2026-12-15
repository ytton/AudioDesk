import { convertFileSrc } from "@tauri-apps/api/core";
import {
  AudioLines,
  ChevronDown,
  Copy,
  CornerUpLeft,
  Download,
  FileAudio,
  FolderOpen,
  Languages,
  Layers,
  Loader2,
  MessageSquareText,
  Mic2,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Star,
  UsersRound,
  Wand2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { EmotionControl, hasEmotionControl, type EmotionValues } from "@/components/EmotionControl";
import { PackageSelect } from "@/components/PackageSelect";
import { ReferenceAudioInput } from "@/components/ReferenceAudioInput";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { langPillClass } from "@/components/ToneManager";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { claimAudio, releaseAudio } from "@/lib/audioPlayback";
import { packageById, visibleRequestParams } from "@/lib/catalog";
import { usePersistedDraft } from "@/lib/drafts";
import { executeAudio, executeSpeech } from "@/lib/jobs";
import { acceptsSpeechReference, modelFamilyItems, preferredInstalledPackage } from "@/lib/modelOptions";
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

const SPEED_PRESETS = ["0.85", "1", "1.15"];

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
      draft.patch({ ...selection, voice: nextFamily?.default_voice || nextFamily?.builtin_voices[0] || "" }),
  );
  const draftReady = draft.ready;
  const params = family ? visibleRequestParams(family) : [];
  const hasSpeed = params.some((p) => p.name === "speed" || p.name === "speaking_rate");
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
  const [advancedOpen, setAdvancedOpen] = useState(false);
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
      text,
      voice,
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
    queue.enqueue(props.mode, taskTitle, snapshot, (task, signal) =>
      executeSpeech(task, signal, props.settings, props.voices).then(async (patch) => {
        await notifyIfHidden("AudioDesk", props.mode === "design" ? "声音设计已完成" : "语音生成已完成");
        return patch;
      }),
    );
    props.onNotice("任务已进入队列，完成后自动保存到结果目录。");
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
          : voice || "模型默认音色";

  return (
    <div className="ad-work ad-speech-work">
      <section className="ad-panel ad-input-panel ad-speech-studio">
        {/* 工作室顶栏：模式切换 + 角色工作室快捷入口 */}
        <div className="ad-speech-topbar">
          <div className="ad-speech-mode" role="tablist" aria-label="语音创作模式">
            <button
              type="button"
              role="tab"
              aria-selected={props.mode === "tts"}
              onClick={() => props.onMode("tts")}
            >
              <Mic2 className="size-3.5" /> 文字配音 · 克隆
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={props.mode === "design"}
              onClick={() => props.onMode("design")}
            >
              <Wand2 className="size-3.5" /> AI 声音设计
            </button>
          </div>
          {props.onMakeCard && (
            <button
              type="button"
              className="ad-speech-lab-link"
              onClick={() => props.onMakeCard?.({})}
              title="前往角色声音工作室制作多语种角色卡"
            >
              <Layers className="size-3.5" /> 制作角色卡
            </button>
          )}
        </div>

        <div className="ad-form tool-scroll ad-speech-form">
          {draft.error && <p role="status" className="text-[12px] text-warning">{draft.error}</p>}
          {installedError && <p role="status" className="text-[12px] text-warning">{installedError}</p>}

          {/* 1. 模型与规格横栏 */}
          <section className="ad-speech-modelbar" aria-label="语音模型">
            <div className="ad-speech-model-grid">
              <label className="ad-field">
                <span>模型</span>
                <AppSelect
                  value={family?.family ?? ""}
                  onValueChange={(id) => {
                    setFamilyId(id);
                    const next = available.find((f) => f.family === id);
                    setPackageId(next ? preferredInstalledPackage(next, installed)?.id ?? "" : "");
                    if (next?.default_voice) setVoice(next.default_voice);
                    else if (next?.builtin_voices[0]) setVoice(next.builtin_voices[0]);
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
                onChange={setPackageId}
                label="规格 / 量化"
              />
            </div>
          </section>
          {!pkg && (
            <p className="px-1 text-[12px] text-warning">
              当前模式没有可安装的模型包。
              <button type="button" className="ml-1.5 text-primary underline-offset-2 hover:underline" onClick={props.onBrowseModels}>
                前往模型管理
              </button>
            </p>
          )}

          {/* 2. 声音设定卡片 */}
          {props.mode === "design" ? (
            <section className="ad-speech-section">
              <div className="ad-speech-section-head">
                <div>
                  <Sparkles />
                  <span>声音描述</span>
                </div>
                <span>用自然语言描绘声线特征，生成后可一键存入角色音色库</span>
              </div>
              <Textarea
                value={instruct}
                onChange={(e) => setInstruct(e.target.value)}
                rows={3}
                className="min-h-[84px]"
                placeholder="例如：温暖清澈的年轻女性旁白，吐字自然、语速平稳，略带温柔笑意…"
              />
              <div className="ad-speech-chips" aria-label="常用声线模板">
                {DESIGN_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className={instruct.trim() === preset.desc ? "is-on" : ""}
                    onClick={() => setInstruct(preset.desc)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </section>
          ) : (
            <section className="ad-speech-section">
              <div className="ad-speech-section-head">
                <div>
                  <AudioLines />
                  <span>音色选择</span>
                </div>
                <div className="ad-seg ad-seg-compact" role="tablist" aria-label="音色来源">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={referenceSource === "library"}
                    className="ad-seg-item"
                    onClick={() => draft.patch({ referenceSource: "library" })}
                  >
                    <UsersRound className="size-3" /> 角色音色库
                    {props.voices.length > 0 && <span className="opacity-65">({props.voices.length})</span>}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={referenceSource === "builtin"}
                    className="ad-seg-item"
                    onClick={() => draft.patch({ referenceSource: "builtin" })}
                  >
                    <Mic2 className="size-3" /> 内置音色
                  </button>
                  {acceptsReference && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={referenceSource === "temporary"}
                      className="ad-seg-item"
                      onClick={() => draft.patch({ referenceSource: "temporary" })}
                    >
                      <FileAudio className="size-3" /> 临时音频
                    </button>
                  )}
                </div>
              </div>

              {referenceSource === "builtin" && (
                <label className="ad-field">
                  <span>内置音色</span>
                  <AppSelect
                    value={voice}
                    onValueChange={setVoice}
                    allowEmpty={!family?.builtin_voices.length}
                    emptyLabel="模型默认音色"
                    items={(family?.builtin_voices ?? []).slice(0, 80).map((value) => ({ value, label: value }))}
                  />
                </label>
              )}

              {referenceSource === "library" && (
                props.voices.length === 0 ? (
                  <div className="ad-speech-empty-voice">
                    <span>音色库还没有角色卡，可以先制作一张支持多语种与多语气的角色声音卡。</span>
                    {props.onMakeCard && (
                      <Button size="sm" variant="outline" onClick={() => props.onMakeCard?.({})}>
                        <Layers className="size-3.5" /> 去制作角色卡
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="grid min-w-0 grid-cols-1 gap-2.5">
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
                      emptyLabel="选择角色音色卡…"
                      items={props.voices.map((v) => {
                        const langs = voiceLanguages(v.takes ?? []).filter(Boolean).map(voiceLanguageLabel).join(" / ");
                        return {
                          value: v.id,
                          label: langs ? `${v.displayName}（${langs}）` : v.displayName,
                          description: v.promptText.slice(0, 40),
                        };
                      })}
                    />

                    {/* 选中角色的迷你声音档案卡：试听 + 语种切换 + 语气胶囊 */}
                    {selectedVoiceEntry && (
                      <div className="ad-speech-voice-card">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            className={`ad-voice-avatar size-9 text-[13.5px] ${avatarGradientClass(selectedVoiceEntry.id)}`}
                            aria-hidden="true"
                          >
                            {selectedVoiceEntry.displayName.trim().charAt(0).toUpperCase() || <AudioLines className="size-4" />}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <strong className="truncate text-[13px] font-semibold text-foreground">
                                {selectedVoiceEntry.displayName}
                              </strong>
                              {activeLibraryTake && normalizeVoiceLanguage(activeLibraryTake.language) && (
                                <span className={`ad-lang-pill ${langPillClass(activeLibraryTake.language)}`}>
                                  {voiceLanguageLabel(activeLibraryTake.language)}
                                </span>
                              )}
                              {activeLibraryTake && (
                                <span className="ad-chip">{activeLibraryTake.tone}</span>
                              )}
                            </div>
                            <p className="truncate text-[11px] text-muted-foreground">
                              {activeLibraryTake?.durationSec != null
                                ? `参考录音 ${activeLibraryTake.durationSec.toFixed(1)}s`
                                : "已选角色参考音频"}
                              {!acceptsReference ? " · 当前所选模型不支持参考克隆，请换克隆模型" : ""}
                            </p>
                          </div>
                          {referencePath && (
                            <button
                              type="button"
                              className={`voice-play size-8 shrink-0 ${refPlaying ? "is-playing" : ""}`}
                              title={refPlaying ? "停止试听" : "试听当前参考录音"}
                              aria-label={refPlaying ? "停止试听" : "试听参考录音"}
                              onClick={toggleRefPreview}
                            >
                              {refPlaying ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                            </button>
                          )}
                        </div>

                        {selectedVoiceLanguages.length > 1 && (
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                            <span className="shrink-0 text-[11px] font-medium text-muted-foreground">配音语种</span>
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

                        {filteredVoiceTakes.length > 1 && (
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                            <span className="shrink-0 text-[11px] font-medium text-muted-foreground">语气样本</span>
                            <div className="ad-emotion-presets">
                              {filteredVoiceTakes.map((t) => {
                                const active = (sharedTake || activeLibraryTake?.tone) === t.tone;
                                return (
                                  <button
                                    key={`${normalizeVoiceLanguage(t.language)}::${t.tone}`}
                                    type="button"
                                    className={`ad-chip ad-chip-btn ${active ? "is-on" : ""}`}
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

                        {/* 参考文本摘要条（已有文本时折叠为清爽一行，缺文本或点编辑时展开） */}
                        {usesReference && !showRefTextarea && (
                          <div className="ad-speech-ref-strip">
                            <span className="min-w-0 flex-1 truncate" title={referenceText}>
                              参考词：{referenceText || "（未填写）"}
                            </span>
                            <button
                              type="button"
                              className="ad-emotion-toggle inline-flex shrink-0 items-center gap-1"
                              onClick={() => setRefEditorOpen(true)}
                            >
                              <Pencil className="size-3" /> 编辑
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              )}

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
                <div className="grid gap-2 border-t border-border/60 pt-2.5">
                  <label className="ad-field">
                    <span className="flex items-center justify-between gap-2">
                      <span>
                        参考文本
                        {needsRefText && <em className="ml-1 not-italic text-warning">（当前模型必填）</em>}
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          className="ad-emotion-toggle inline-flex items-center gap-1"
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
                        {referenceSource === "library" && (
                          <button
                            type="button"
                            className="text-[11px] text-muted-foreground hover:text-foreground"
                            onClick={() => setRefEditorOpen(false)}
                          >
                            收起
                          </button>
                        )}
                      </div>
                    </span>
                    <Textarea
                      value={referenceText}
                      onChange={(event) => setReferenceText(event.target.value)}
                      rows={2}
                      className="min-h-[64px]"
                      placeholder="填写参考录音中实际说出的逐字内容"
                    />
                  </label>
                  {referenceSource === "temporary" && props.onMakeCard && (
                    <div className="flex justify-end">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!referencePath || referencePreparing}
                        onClick={() =>
                          props.onMakeCard?.({
                            source: draft.data.referenceAudio,
                            name: draft.data.referenceName,
                            promptText: referenceText,
                            language,
                          })
                        }
                      >
                        <Layers className="size-3.5" /> 存为正式角色卡
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 3. 核心台词输入卡 */}
          <section className="ad-speech-section">
            <div className="ad-speech-section-head">
              <div>
                <MessageSquareText />
                <span>{props.mode === "design" ? "试听台词" : "待合成台词"}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {props.mode === "tts" && (
                  <button
                    type="button"
                    className={`ad-cue-toggle ${cueBarOpen || hasInlineCues ? "is-active" : ""}`}
                    aria-expanded={cueBarOpen}
                    title="在台词中插入 {{语气}} 或 {{停顿}}，单段内切换情绪且不与 [laugh]/(sigh) 等模型原生标签冲突"
                    onClick={() => setCueBarOpen((v) => !v)}
                  >
                    <Sparkles className="size-3" />
                    <span>插语气</span>
                  </button>
                )}
                {undoScript !== null && !translatingScript && (
                  <button
                    type="button"
                    className="ad-speech-undo-btn"
                    onClick={() => {
                      setText(undoScript);
                      setUndoScript(null);
                    }}
                    title="恢复翻译前的原文台词"
                  >
                    <RotateCcw className="size-3" /> 恢复原文
                  </button>
                )}
                <div ref={translateMenuRef} className="relative">
                  <div className="ad-translate-split">
                    <button
                      type="button"
                      className="ad-translate-main"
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
                      {translatingScript ? (
                        <Loader2 className="size-3 animate-spin" />
                      ) : (
                        <Languages className="size-3" />
                      )}
                      <span>
                        {translatingScript
                          ? "翻译中…"
                          : smartTranslateLang
                            ? `译为${voiceLanguageLabel(smartTranslateLang)}`
                            : "快捷翻译"}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="ad-translate-caret"
                      disabled={translatingScript || !text.trim()}
                      aria-label="选择翻译目标语种"
                      aria-expanded={translateMenuOpen}
                      onClick={() => setTranslateMenuOpen((v) => !v)}
                    >
                      <ChevronDown className={`size-3 transition-transform ${translateMenuOpen ? "rotate-180" : ""}`} />
                    </button>
                  </div>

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

                <span className="tabular-nums text-[11px] text-muted-foreground">
                  {spokenCharCount} 字
                  {segmentCount > 1
                    ? hasInlineCues
                      ? ` · 多语气 ${segmentCount} 段`
                      : ` · 自动分 ${segmentCount} 段合并`
                    : ""}
                </span>
                {text.trim() && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      setText("");
                      setUndoScript(null);
                    }}
                    title="清空台词"
                  >
                    <X className="size-3" /> 清空
                  </button>
                )}
              </div>
            </div>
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
            <Textarea
              ref={scriptTextareaRef}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (undoScript !== null) setUndoScript(null);
              }}
              rows={4}
              className="min-h-[108px] text-[13.5px] leading-relaxed"
              placeholder={
                props.mode === "design"
                  ? "输入一句让这个新声音试读的台词，支持中文输入后点右上角快捷翻译…"
                  : "输入要配音的台词，支持 {{慵懒}}… {{惊讶}}… 句内切语气，或输中文点右上角一键翻译…"
              }
            />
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
          </section>

          {/* 4. 演绎与参数卡 */}
          <section className="ad-speech-section">
            <div className="ad-speech-section-head">
              <div>
                <SlidersHorizontal />
                <span>演绎与参数</span>
              </div>
              <button
                type="button"
                className="ad-speech-adv-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <span>高级参数</span>
                <ChevronDown className={`size-3.5 transition-transform ${advancedOpen ? "rotate-180" : ""}`} />
              </button>
            </div>

            {showEmotion && <EmotionControl params={params} values={emotionValues} onChange={setEmotionValues} />}

            <div className={`grid gap-3 ${hasSpeed ? "grid-cols-2 max-[640px]:grid-cols-1" : "grid-cols-1"}`}>
              <label className="ad-field">
                <span>目标语言</span>
                <AppSelect
                  value={language}
                  onValueChange={setLanguage}
                  allowEmpty
                  emptyLabel="自动检测"
                  items={withCurrentOption(LANGUAGE_OPTIONS, language)}
                />
              </label>
              {hasSpeed && (
                <label className="ad-field">
                  <span className="flex items-center justify-between gap-1">
                    <span>语速倍率</span>
                    <span className="inline-flex gap-1">
                      {SPEED_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          className={`ad-speed-pill ${speed === preset ? "is-on" : ""}`}
                          onClick={() => setSpeed(preset)}
                        >
                          {preset}x
                        </button>
                      ))}
                    </span>
                  </span>
                  <Input value={speed} onChange={(e) => setSpeed(e.target.value)} placeholder="1.0" />
                </label>
              )}
            </div>

            {advancedOpen && (
              <div className="grid grid-cols-2 gap-3 border-t border-border/60 pt-2.5 max-[640px]:grid-cols-1">
                <label className="ad-field">
                  <span>随机种子</span>
                  <Input value={seed} onChange={(e) => setSeed(e.target.value)} placeholder="留空则每次随机" />
                </label>
                {hasInstruct && props.mode !== "design" && !showEmotion && (
                  <label className="ad-field">
                    <span>风格 / 演绎指令</span>
                    <Input value={instruct} onChange={(e) => setInstruct(e.target.value)} placeholder="模型支持的演绎指令" />
                  </label>
                )}
              </div>
            )}
          </section>
        </div>

        {/* 底部行动栏 */}
        <div className="ad-action-bar ad-speech-actionbar">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12px] font-medium text-foreground" title={activeSummary}>
              {activeSummary}
            </p>
            <p className="text-[11px] text-muted-foreground">
              Ctrl + Enter 快速提交
              {segmentCount > 1
                ? hasInlineCues
                  ? ` · 多语气 ${segmentCount} 段拼接`
                  : ` · 共 ${segmentCount} 段`
                : ""}
            </p>
          </div>
          <Button onClick={() => submit()} disabled={referencePreparing}>
            {props.mode === "design" ? <Sparkles /> : <Play />}
            {props.mode === "design" ? "生成设计声音" : "开始生成"}
          </Button>
        </div>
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
            onReuse={props.onReuse}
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
  onReuse,
  onMakeCard,
}: {
  task: AppTask;
  voices: VoiceEntry[];
  onNotice: (message: string) => void;
  onReuse?: (task: AppTask) => void;
  onMakeCard?: (seed: { source?: string; name?: string; promptText?: string; language?: string }) => void;
}) {
  async function saveAs() {
    try {
      const dest = await native.saveFileDialog("另存为", "speech.wav");
      if (dest && task.resultPath) {
        await native.copyPath(task.resultPath, dest);
        onNotice("音频已另存为");
      }
    } catch (error) {
      resultActionError(error, onNotice);
    }
  }

  async function copyAudio() {
    if (!task.resultPath) return;
    try {
      await native.copyFileToClipboard(task.resultPath);
      onNotice("已复制音频文件，可在目标位置粘贴");
    } catch (error) {
      resultActionError(error, onNotice);
    }
  }

  const spokenText = stripSpeechCues(String(task.snapshot.text || "")) || task.title;
  const voiceId = String(task.snapshot.sharedVoice || "");
  const voiceName = voiceId
    ? voices.find((v) => v.id === voiceId)?.displayName || voiceId
    : String(task.snapshot.voice || "");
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
          {task.resultPath && onMakeCard && (
            task.kind === "design" ? (
              <button
                type="button"
                className="ad-speech-save-pill"
                title="把这段设计出的声音存成可复用的角色音色卡"
                onClick={() =>
                  onMakeCard({
                    source: task.resultPath,
                    name: "设计音色",
                    promptText: spokenText,
                    language: String(task.snapshot.language || ""),
                  })
                }
              >
                <Layers className="size-3" /> 存为角色
              </button>
            ) : (
              <button
                type="button"
                className="ad-tone-btn"
                title="存为角色音色"
                aria-label="存为角色音色"
                onClick={() =>
                  onMakeCard({
                    source: task.resultPath,
                    name: voiceName || "生成声音",
                    promptText: spokenText,
                    language: String(task.snapshot.language || ""),
                  })
                }
              >
                <Layers className="size-3.5" />
              </button>
            )
          )}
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
          {task.resultPath && (
            <button
              type="button"
              className="ad-tone-btn"
              title="复制音频文件"
              aria-label="复制音频文件"
              onClick={() => void copyAudio()}
            >
              <Copy className="size-3.5" />
            </button>
          )}
          {task.resultPath && (
            <button
              type="button"
              className="ad-tone-btn"
              title="另存为"
              aria-label="另存为"
              onClick={() => void saveAs()}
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
              onClick={() =>
                void native.openPath(task.resultDir!).catch((error) => resultActionError(error, onNotice))
              }
            >
              <FolderOpen className="size-3.5" />
            </button>
          )}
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
          accent="#1a73e8"
          className="ad-wave-speech"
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

      {task.warnings?.length ? (
        <p className="text-[11px] text-warning">{task.warnings.join("；")}</p>
      ) : null}
    </div>
  );
}
