import { convertFileSrc } from "@tauri-apps/api/core";
import {
  ArrowRight,
  Check,
  CircleAlert,
  FolderOpen,
  Globe,
  Layers,
  Loader2,
  Plus,
  Sparkles,
  Wand2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ModelPickerSelect, type ModelPickerOption } from "@/components/ModelPickerSelect";
import { ToneTrack } from "@/components/ToneTrack";
import { VoiceCardPreview } from "@/components/VoiceCardPreview";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import LOGOS_RAW from "@/data/model-logos.json";
import { bundledPackageSize, recommendedPackage, visibleRequestParams } from "@/lib/catalog";
import { usePersistedDraft } from "@/lib/drafts";
import { executeAudio, executeSpeech } from "@/lib/jobs";
import { modelsForOperation } from "@/lib/modelDefaults";
import { isCancelled, native } from "@/lib/native";
import { queue } from "@/lib/queue";
import { referenceTranscriptionModel } from "@/lib/referenceTranscription";
import { useInstalledModels } from "@/lib/useInstalledModels";
import { useModelSelection } from "@/lib/useModelSelection";
import {
  cardChecklist,
  cardTakePayload,
  formatTakeLabel,
  MAX_CARD_TAKES,
  newCardTake,
  nextFreeTone,
  normalizeVoiceLanguage,
  PRIMARY_TONE,
  primaryTakeIndex,
  takeCompositeKey,
  totalDuration,
  VOICE_LANGUAGE_PRESETS,
  voiceLanguageLabel,
  voiceLanguages,
} from "@/lib/voiceCard";
import type { CardTakeDraft, ModelFamily, Settings, VoiceEntry } from "@/lib/types";
import { avatarGradientClass, formatBytes } from "@/lib/utils";

const LOGOS = LOGOS_RAW as Record<string, string>;

interface LabDraft extends Record<string, unknown> {
  mode: "new" | "append";
  appendTo: string;
  name: string;
  tags: string;
  takes: CardTakeDraft[];
  /** 用户指定的主代表段（段落 key）；空表示按默认规则推导。 */
  primaryKey: string;
  familyId: string;
  packageId: string;
  modelDefault: string;
  speechText: string;
  language: string;
  speed: string;
}

/** 从别的页面带进来的初始素材（语音创作/声音设计的一键存卡、音色库里的补充配音）。 */
export interface VoiceLabSeed {
  mode?: "new" | "append";
  appendTo?: string;
  name?: string;
  takes?: CardTakeDraft[];
}

function modelOptionsFor(families: ModelFamily[], installed: ReadonlySet<string>): ModelPickerOption[] {
  return families
    .flatMap((family) => {
      const recommendedId = recommendedPackage(family)?.id;
      return [...family.packages]
        .sort((a, b) => {
          const ia = installed.has(a.id) ? 0 : 1;
          const ib = installed.has(b.id) ? 0 : 1;
          if (ia !== ib) return ia - ib;
          if (a.id === recommendedId) return -1;
          if (b.id === recommendedId) return 1;
          return 0;
        })
        .map((pkg) => {
          const size = bundledPackageSize(pkg);
          return {
            value: pkg.id,
            title: pkg.display_name || pkg.id,
            subtitle: [family.display_name, pkg.precision || pkg.format || "", size ? formatBytes(size) : ""]
              .filter(Boolean)
              .join(" · "),
            installed: installed.has(pkg.id),
            logo: LOGOS[family.family] ? `/${LOGOS[family.family]}` : undefined,
          };
        });
    })
    .sort((a, b) => Number(b.installed) - Number(a.installed));
}

/**
 * 角色声音工作室（音色制作）：
 * 围绕「一个角色一张卡，内含多国语种 × 多段语气」设计。
 * - 顶部一键切新建角色 / 补充已有角色，并提供直达 AI 声音设计入口；
 * - 中央按语种分栏管理多国配音与语气录音，支持批量自动转录；
 * - 右侧实时呈现按语种分组的角色成品卡，并支持任选某一段直接试听克隆效果。
 */
export function VoiceLabPage(props: {
  settings: Settings;
  voices: VoiceEntry[];
  onNotice: (message: string) => void;
  onNeedModel: (packageId: string) => void;
  onVoicesRefresh: () => void;
  onGoVoices: () => void;
  onOpenDesign?: () => void;
  seed?: VoiceLabSeed | null;
  onSeedConsumed?: () => void;
}) {
  const draft = usePersistedDraft<LabDraft>("voicelab", undefined, {
    mode: "new",
    appendTo: "",
    name: "",
    tags: "",
    takes: [],
    primaryKey: "",
    familyId: "",
    packageId: "",
    modelDefault: "",
    speechText: "你好，我是这个角色的声音。",
    language: "",
    speed: "1",
  });
  const { takes, mode, name, tags, appendTo, primaryKey } = draft.data;

  const [cacheDir, setCacheDir] = useState("");
  const [expanded, setExpanded] = useState<string[]>([]);
  const [activeLangTab, setActiveLangTab] = useState<string>("__all__");
  const [addLangOpen, setAddLangOpen] = useState(false);
  const [customLang, setCustomLang] = useState("");
  const [previewTakeKey, setPreviewTakeKey] = useState("");

  const [transcribingKey, setTranscribingKey] = useState("");
  const [importingKey, setImportingKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewAudio, setPreviewAudio] = useState("");
  const previewRef = useRef<HTMLAudioElement | null>(null);
  const transcriptLock = useRef(false);
  const seeded = useRef(false);

  useEffect(() => {
    let active = true;
    void native.getAppInfo().then((info) => {
      if (active) setCacheDir(`${info.paths.cacheDir}\\references`);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  // 初次进入放一段中文·平静，立即可录
  useEffect(() => {
    if (!draft.ready || seeded.current) return;
    seeded.current = true;
    if (draft.data.takes.length === 0) {
      const first = newCardTake({ language: "zh", tone: PRIMARY_TONE });
      draft.patch({ takes: [first] });
      setExpanded([first.key]);
      setActiveLangTab("zh");
    } else {
      setExpanded(draft.data.takes.filter((take) => !take.source).map((take) => take.key).slice(0, 1));
      const langs = voiceLanguages(draft.data.takes);
      setActiveLangTab(langs.length === 1 ? langs[0] : "__all__");
    }
  }, [draft.ready, draft.data.takes.length]);

  // 接收来自语音创作 / 声音设计 / 音色库的素材
  useEffect(() => {
    if (!props.seed || !draft.ready) return;
    const seed = props.seed;
    const nextMode = seed.mode ?? (seed.appendTo ? "append" : "new");
    const nextTakes = seed.takes?.length
      ? seed.takes
      : nextMode === "append"
        ? [newCardTake({ language: "ja", tone: PRIMARY_TONE })]
        : [newCardTake({ language: "zh", tone: PRIMARY_TONE })];
    draft.setData((previous) => ({
      ...previous,
      mode: nextMode,
      appendTo: seed.appendTo ?? (nextMode === "new" ? "" : previous.appendTo),
      name: seed.name ?? (nextMode === "new" ? "" : previous.name),
      takes: nextTakes,
      primaryKey: "",
    }));
    setExpanded(nextTakes.map((take) => take.key));
    const seedLangs = voiceLanguages(nextTakes);
    setActiveLangTab(seedLangs.length === 1 ? seedLangs[0] : "__all__");
    props.onSeedConsumed?.();
  }, [props.seed, draft.ready]);

  useEffect(() => {
    const el = previewRef.current;
    if (el && previewAudio) void el.play().catch(() => undefined);
  }, [previewAudio]);

  const cloneFamilies = useMemo(() => modelsForOperation("clone"), []);
  const { installed: cloneInstalled, ready: cloneReady } = useInstalledModels(props.settings.paths.modelsRoot, cloneFamilies);
  const selection = useModelSelection(
    cloneFamilies,
    cloneInstalled,
    draft.data,
    props.settings.modelDefaults?.clone || "",
    draft.ready && cloneReady,
    (next) => draft.patch({ ...next }),
  );
  const modelOptions = useMemo(() => modelOptionsFor(cloneFamilies, cloneInstalled), [cloneFamilies, cloneInstalled]);
  const params = selection.family ? visibleRequestParams(selection.family) : [];
  const needsRefText = params.some((param) => param.name === "reference_text" && param.required);

  const autoPrimary = takes[primaryTakeIndex(takes)] ?? null;
  const primary = takes.find((take) => take.key === primaryKey) ?? autoPrimary;
  const primaryToken = primary?.key ?? "";
  const primaryTone = primary?.tone.trim() || "";
  const primaryLang = normalizeVoiceLanguage(primary?.language);

  const draftLanguages = useMemo(() => voiceLanguages(takes), [takes]);
  const currentTabLang =
    activeLangTab !== "__all__" && draftLanguages.includes(activeLangTab)
      ? activeLangTab
      : draftLanguages.length === 1
        ? draftLanguages[0]
        : "__all__";

  const visibleTakes = useMemo(() => {
    if (currentTabLang === "__all__") return takes;
    return takes.filter((t) => normalizeVoiceLanguage(t.language) === currentTabLang);
  }, [takes, currentTabLang]);

  const checklist = cardChecklist({ takes, mode, name, appendTo });
  const targetVoice = mode === "append" ? props.voices.find((voice) => voice.id === appendTo) ?? null : null;
  const existingTakes = targetVoice?.takes ?? [];
  const existingKeys = new Set(existingTakes.map((take) => takeCompositeKey(take)));
  const overwriteLabels = mode === "append"
    ? [
        ...new Set(
          takes
            .filter((take) => take.source && existingKeys.has(takeCompositeKey(take)))
            .map((take) => formatTakeLabel(take)),
        ),
      ]
    : [];
  const existingLangSummary = useMemo(() => {
    if (!existingTakes.length) return "";
    return voiceLanguages(existingTakes)
      .map((code) => {
        const count = existingTakes.filter((t) => normalizeVoiceLanguage(t.language) === code).length;
        return `${voiceLanguageLabel(code)}(${count})`;
      })
      .join(" · ");
  }, [existingTakes]);

  const recordedTakes = takes.filter((t) => t.source);
  const selectedPreviewTake =
    recordedTakes.find((t) => t.key === previewTakeKey) ??
    (primary?.source ? primary : recordedTakes[0]) ??
    null;

  const missingTextCount = takes.filter((take) => take.source && !take.promptText.trim()).length;
  const busy = saving || Boolean(transcribingKey) || Boolean(importingKey);
  const canSave = !checklist.blocked && !busy;

  function patchTake(key: string, patch: Partial<CardTakeDraft>) {
    draft.setData((previous) => ({
      ...previous,
      takes: previous.takes.map((take) => (take.key === key ? { ...take, ...patch } : take)),
    }));
  }

  function addTakeForLanguage(targetLang?: string) {
    if (takes.length >= MAX_CARD_TAKES) return;
    const lang = targetLang !== undefined
      ? normalizeVoiceLanguage(targetLang)
      : currentTabLang === "__all__"
        ? (draftLanguages[0] ?? "zh")
        : currentTabLang;
    const take = newCardTake({
      language: lang,
      tone: nextFreeTone(takes, lang) || PRIMARY_TONE,
    });
    draft.patch({ takes: [...takes, take] });
    setExpanded((previous) => [...previous, take.key]);
    setActiveLangTab(lang);
  }

  function addNewLanguageTab(code: string) {
    const norm = normalizeVoiceLanguage(code);
    if (!norm) return;
    setAddLangOpen(false);
    setCustomLang("");
    if (draftLanguages.includes(norm)) {
      setActiveLangTab(norm);
      return;
    }
    addTakeForLanguage(norm);
  }

  function removeTake(key: string) {
    if (takes.length <= 1) return;
    draft.setData((previous) => ({
      ...previous,
      takes: previous.takes.filter((take) => take.key !== key),
      primaryKey: previous.primaryKey === key ? "" : previous.primaryKey,
    }));
    setExpanded((previous) => previous.filter((item) => item !== key));
  }

  function toggleExpanded(key: string) {
    setExpanded((previous) => (previous.includes(key) ? previous.filter((item) => item !== key) : [...previous, key]));
  }

  async function transcribeTake(take: CardTakeDraft, silent = false) {
    if (transcriptLock.current || !take.source) return;
    transcriptLock.current = true;
    setTranscribingKey(take.key);
    try {
      const asr = await referenceTranscriptionModel(props.settings);
      if (!asr) {
        props.onNotice("未安装语音转录模型。可手动填写转录词，或前往模型管理安装转录模型。");
        return;
      }
      if (!asr.installed) {
        props.onNeedModel(asr.pkg.id);
        return;
      }
      const key = take.key;
      const source = take.source;
      const result = await queue.runDetached(
        "asr",
        {
          tool: "asr",
          family: asr.family.family,
          packageId: asr.pkg.id,
          file: source,
          language: normalizeVoiceLanguage(take.language) || draft.data.language,
          previewOnly: true,
        },
        (task, signal) => executeAudio(task, signal, props.settings, props.voices),
      );
      if (result.status === "cancelled") return;
      if (!result.textResult) {
        props.onNotice("转录未返回文字，请更换转录模型重试。");
        return;
      }
      const text = result.textResult;
      draft.setData((previous) => ({
        ...previous,
        takes: previous.takes.map((item) =>
          item.key === key && item.source === source ? { ...item, promptText: text, transcribed: true } : item,
        ),
      }));
      if (!silent) props.onNotice(`已填入转录词（${asr.pkg.display_name || asr.pkg.id}），请核对`);
    } catch (error) {
      if (!isCancelled(error) && !silent) props.onNotice(error instanceof Error ? error.message : String(error));
    } finally {
      transcriptLock.current = false;
      setTranscribingKey("");
    }
  }

  async function transcribeMissing() {
    const targets = takes.filter((take) => take.source && !take.promptText.trim());
    if (!targets.length) return;
    for (const take of targets) await transcribeTake(take, true);
    props.onNotice(`已完成 ${targets.length} 段自动转录，请核对台词`);
  }

  async function previewWithModel() {
    if (previewBusy) return;
    const take = selectedPreviewTake;
    if (!take?.source) {
      props.onNotice("先录入至少一段参考音频再来试听");
      return;
    }
    if (!take.promptText.trim() && needsRefText) {
      props.onNotice(`「${formatTakeLabel(take)}」缺少转录词，当前模型无法试听`);
      return;
    }
    const family = selection.family;
    const pkg = selection.pkg;
    if (!family || !pkg) {
      props.onNotice("请先在模型管理中安装一个支持声音克隆的模型。");
      return;
    }
    if (!cloneInstalled.has(pkg.id)) {
      props.onNeedModel(pkg.id);
      return;
    }
    setPreviewBusy(true);
    try {
      const result = await queue.runDetached(
        "clone",
        {
          mode: "clone",
          family: family.family,
          packageId: pkg.id,
          precision: pkg.precision,
          text: draft.data.speechText,
          language: normalizeVoiceLanguage(take.language) || draft.data.language,
          speed: draft.data.speed,
          cardTake: { source: take.source, tone: take.tone, promptText: take.promptText },
          previewOnly: true,
        },
        (task, signal) => executeSpeech(task, signal, props.settings, props.voices),
      );
      if (!result.resultPath) {
        props.onNotice("试听未产生音频，请检查模型与参考录音。");
        return;
      }
      setPreviewAudio(result.resultPath);
    } catch (error) {
      if (!isCancelled(error)) props.onNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setPreviewBusy(false);
    }
  }

  async function save() {
    if (checklist.blocked) {
      props.onNotice(checklist.blocked);
      return;
    }
    setSaving(true);
    try {
      const entry = await native.saveVoiceCard({
        id: mode === "append" ? appendTo : null,
        displayName: mode === "append" ? "" : name.trim(),
        tags: mode === "append" ? [] : tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
        takes: cardTakePayload(takes),
      });
      const autoTone = autoPrimary?.tone.trim() ?? "";
      const autoLang = normalizeVoiceLanguage(autoPrimary?.language);
      if (mode === "new" && primaryTone && (primaryTone !== autoTone || primaryLang !== autoLang) && primary) {
        await native.promoteVoiceTake(entry.id, primaryTone, primaryLang || undefined).catch(() => undefined);
      }
      props.onVoicesRefresh();
      const langCount = voiceLanguages(entry.takes ?? []).filter(Boolean).length;
      props.onNotice(
        mode === "append"
          ? `已为角色「${entry.displayName}」补充 ${takes.length} 段录音`
          : `已创建角色音色卡「${entry.displayName}」（${langCount ? `${langCount} 语种 · ` : ""}${entry.takes.length} 段录音）`,
      );
      const fresh = newCardTake({ language: "zh", tone: PRIMARY_TONE });
      draft.patch({
        takes: [fresh],
        name: "",
        tags: "",
        primaryKey: "",
        ...(mode === "new" ? { appendTo: "" } : {}),
      });
      setExpanded([fresh.key]);
      setActiveLangTab("zh");
      setPreviewAudio("");
    } catch (error) {
      props.onNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  const avatarSeed = mode === "append" ? targetVoice?.displayName || "角" : name.trim() || "角";
  const unusedLangPresets = VOICE_LANGUAGE_PRESETS.filter((p) => !draftLanguages.includes(p.code));
  const namedLangCount = draftLanguages.filter(Boolean).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {draft.error && <p role="status" className="mb-2 text-[12px] text-warning">{draft.error}</p>}

      <div className="ad-lab">
        <div className="ad-lab-main">
          {/* 顶部工作流切换条 */}
          <div className="ad-lab-toolbar">
            <div className="ad-seg" role="tablist" aria-label="制作模式">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "new"}
                className="ad-seg-item"
                onClick={() => draft.patch({ mode: "new" })}
              >
                新建角色卡
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "append"}
                className="ad-seg-item"
                disabled={props.voices.length === 0}
                title={props.voices.length === 0 ? "音色库还没有角色，先新建一张" : "给已有角色补充新语种或新语气"}
                onClick={() => draft.patch({ mode: "append" })}
              >
                补充到已有角色
              </button>
            </div>
            <span className="ad-lab-toolbar-hint">
              同一角色支持多国语种 × 多段语气，不再拆成多张卡
            </span>
            <div className="ml-auto flex items-center gap-1.5">
              {props.onOpenDesign && (
                <Button variant="outline" size="sm" onClick={props.onOpenDesign}>
                  <Sparkles /> AI 声音设计
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => void native.openPath(props.settings.paths.voiceDir)}>
                <FolderOpen /> 目录
              </Button>
            </div>
          </div>

          {/* 角色身份头栏（紧凑双列） */}
          <section className="ad-lab-identity">
            <span className={`ad-voice-avatar ${avatarGradientClass(avatarSeed)}`} aria-hidden="true">
              {avatarSeed.charAt(0).toUpperCase() || <Layers className="size-4" />}
            </span>
            <div className="ad-lab-identity-grid">
              {mode === "new" ? (
                <>
                  <Input
                    value={name}
                    onChange={(event) => draft.patch({ name: event.target.value })}
                    placeholder="角色名称，如：陈千语 / 赫萝"
                    aria-label="角色名称"
                  />
                  <Input
                    value={tags}
                    onChange={(event) => draft.patch({ tags: event.target.value })}
                    placeholder="标签（可选），如：女声, 主角"
                    aria-label="角色标签"
                  />
                </>
              ) : (
                <>
                  <AppSelect
                    value={appendTo}
                    onValueChange={(id) => draft.patch({ appendTo: id })}
                    placeholder="选择要补充的角色音色卡"
                    allowEmpty
                    emptyLabel="选择角色卡"
                    items={props.voices.map((voice) => {
                      const l = voiceLanguages(voice.takes ?? []).filter(Boolean).map(voiceLanguageLabel).join("/");
                      return {
                        value: voice.id,
                        label: `${voice.displayName}（${l ? `${l} · ` : ""}${voice.takes?.length ?? 1} 段）`,
                        description: voice.promptText.slice(0, 40),
                      };
                    })}
                  />
                  <div
                    className={`ad-identity-strip ${overwriteLabels.length ? "is-warning" : ""}`}
                    title={existingLangSummary || undefined}
                  >
                    <Globe className="size-3.5 shrink-0 opacity-65" />
                    <span className="truncate">
                      {!targetVoice
                        ? "选一个角色，把新语种或新语气追加进去"
                        : overwriteLabels.length
                          ? `已有 ${existingLangSummary}；本次将覆盖 ${overwriteLabels.join("、")}`
                          : `已有 ${existingLangSummary}，本次全部作为新增段`}
                    </span>
                  </div>
                </>
              )}
            </div>
          </section>

          {/* 核心两级配音工作台：一级配音语种版本 → 二级当前语种下的语气样本 */}
          <section className="ad-lab-tracks">
            <header className="ad-lab-tracks-head">
              <div className="ad-lang-tabs" role="tablist" aria-label="角色配音语种版本">
                <span className="ad-lab-level-tag">
                  <Globe className="size-3" /> 配音语种
                </span>
                {draftLanguages.length > 1 && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={currentTabLang === "__all__"}
                    className="ad-lang-tab"
                    onClick={() => setActiveLangTab("__all__")}
                  >
                    全部 <span className="ad-lang-tab-count">{takes.length}</span>
                  </button>
                )}
                {draftLanguages.map((lang) => {
                  const group = takes.filter((t) => normalizeVoiceLanguage(t.language) === lang);
                  const readyCount = group.filter((t) => t.source && t.promptText.trim()).length;
                  const allReady = readyCount === group.length && group.length > 0;
                  return (
                    <button
                      key={lang || "__default__"}
                      type="button"
                      role="tab"
                      aria-selected={currentTabLang === lang}
                      className="ad-lang-tab"
                      onClick={() => setActiveLangTab(lang)}
                    >
                      <span className={`ad-lang-dot ${allReady ? "is-ready" : "is-pending"}`} />
                      {voiceLanguageLabel(lang)}配音
                      <span className="ad-lang-tab-count">{readyCount}/{group.length}</span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="ad-lang-add-pill"
                  disabled={takes.length >= MAX_CARD_TAKES || busy}
                  onClick={() => setAddLangOpen((v) => !v)}
                >
                  <Plus className="size-3" /> 新语种版本
                </button>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {missingTextCount > 0 && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void transcribeMissing()}>
                    <Wand2 /> 转录 ({missingTextCount})
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  title="在当前配音语种下新增一条语气样本"
                  disabled={takes.length >= MAX_CARD_TAKES || busy}
                  onClick={() => addTakeForLanguage()}
                >
                  <Plus /> 加语气
                </Button>
              </div>
            </header>

            {addLangOpen && (
              <div className="ad-lang-picker-bar">
                <span className="text-[11.5px] font-medium text-secondary">新增配音语种版本（各语种独立管理语气样本）：</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {unusedLangPresets.map((preset) => (
                    <button
                      key={preset.code}
                      type="button"
                      className="ad-chip ad-chip-btn"
                      onClick={() => addNewLanguageTab(preset.code)}
                    >
                      + {preset.label}
                    </button>
                  ))}
                  <div className="inline-flex items-center gap-1">
                    <Input
                      className="h-6 w-[112px] px-2 text-[11.5px]"
                      value={customLang}
                      onChange={(e) => setCustomLang(e.target.value)}
                      placeholder="其他语种/方言"
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && customLang.trim()) addNewLanguageTab(customLang);
                      }}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11.5px]"
                      disabled={!customLang.trim()}
                      onClick={() => addNewLanguageTab(customLang)}
                    >
                      确定
                    </Button>
                  </div>
                </div>
              </div>
            )}

            <div className="ad-track-list tool-scroll">
              {visibleTakes.map((take) => {
                const index = takes.indexOf(take);
                const takeLang = normalizeVoiceLanguage(take.language);
                return (
                  <ToneTrack
                    key={take.key}
                    take={take}
                    index={index}
                    isPrimary={mode === "new" && take.key === primaryToken}
                    expanded={expanded.includes(take.key)}
                    showLanguageBadge={currentTabLang === "__all__"}
                    usedTones={takes
                      .filter((item) => item.key !== take.key && normalizeVoiceLanguage(item.language) === takeLang)
                      .map((item) => item.tone.trim())}
                    dir={cacheDir}
                    busy={busy}
                    transcribing={transcribingKey === take.key}
                    canRemove={takes.length > 1}
                    onToggle={() => toggleExpanded(take.key)}
                    onPatch={(patch) => patchTake(take.key, patch)}
                    onRemove={() => removeTake(take.key)}
                    onSetPrimary={() => draft.patch({ primaryKey: take.key })}
                    onTranscribe={() => void transcribeTake(take)}
                    onNotice={props.onNotice}
                    onBusy={(value) => setImportingKey(value ? take.key : "")}
                  />
                );
              })}
            </div>
          </section>
        </div>

        {/* 右侧：成品预览 + 任选段即时克隆试听 */}
        <aside className="ad-lab-side tool-scroll">
          <VoiceCardPreview
            name={mode === "append" ? targetVoice?.displayName ?? "" : name}
            tags={mode === "append" ? targetVoice?.tags ?? [] : tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean)}
            takes={takes}
            primaryKey={primaryToken}
            mode={mode}
            existing={existingTakes}
          />

          <section className="ad-lab-side-block">
            <header className="ad-lab-side-head">
              <Sparkles className="size-3.5 text-primary" />
              <strong>即时克隆试听</strong>
              <span className="ml-auto text-[11px] text-muted-foreground">不入历史</span>
            </header>

            {recordedTakes.length > 1 && (
              <AppSelect
                value={selectedPreviewTake?.key ?? ""}
                onValueChange={setPreviewTakeKey}
                placeholder="选择试听源录音"
                items={recordedTakes.map((t) => ({
                  value: t.key,
                  label: `试听源：${formatTakeLabel(t)}`,
                }))}
              />
            )}

            <ModelPickerSelect
              value={selection.pkg?.id ?? ""}
              options={modelOptions}
              onChange={(id) => {
                const hit = cloneFamilies
                  .map((family) => ({ family, pkg: family.packages.find((pkg) => pkg.id === id) }))
                  .find((item) => item.pkg);
                if (hit?.pkg) draft.patch({ familyId: hit.family.family, packageId: hit.pkg.id });
              }}
              placeholder="选择克隆模型"
            />
            <Input
              value={draft.data.speechText}
              onChange={(event) => draft.patch({ speechText: event.target.value })}
              placeholder="输入一句台词听克隆效果…"
              aria-label="试听台词"
            />
            <Button size="sm" variant="outline" disabled={previewBusy || busy || !selectedPreviewTake} onClick={() => void previewWithModel()}>
              {previewBusy ? <Loader2 className="animate-spin" /> : <Sparkles />}
              {previewBusy
                ? "正在生成试听…"
                : selectedPreviewTake
                  ? `用「${formatTakeLabel(selectedPreviewTake)}」试听`
                  : "先录入参考音频"}
            </Button>
            {previewAudio && (
              <WaveformPlayer
                key={previewAudio}
                src={convertFileSrc(previewAudio)}
                compact
                accent="#1a73e8"
                className="ad-wave-speech"
              />
            )}
            <audio ref={previewRef} src={previewAudio ? convertFileSrc(previewAudio) : undefined} />
          </section>
        </aside>
      </div>

      {/* 底部行动栏：精炼单一状态提示 + 保存主按钮 */}
      <div className="ad-action-bar ad-action-bar-quiet">
        <span className={`inline-flex items-center gap-1.5 text-[12px] ${checklist.blocked ? "text-[#b45309]" : "text-success"}`}>
          {checklist.blocked ? (
            <>
              <CircleAlert className="size-3.5 shrink-0" />
              <span>{checklist.blocked}</span>
            </>
          ) : (
            <>
              <Check className="size-3.5 shrink-0" />
              <span>
                已就绪 · {namedLangCount > 0 ? `${namedLangCount} 种语种 · ` : ""}
                {takes.length} 段录音
                {totalDuration(takes) > 0 ? ` · ${totalDuration(takes).toFixed(1)}s` : ""}
              </span>
            </>
          )}
        </span>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={props.onGoVoices}>
            去音色库 <ArrowRight />
          </Button>
          <Button disabled={!canSave} onClick={() => void save()}>
            {saving ? <Loader2 className="animate-spin" /> : <Check />}
            {saving
              ? "正在保存…"
              : mode === "append"
                ? `补充到「${targetVoice?.displayName || "角色卡"}」`
                : "保存角色音色卡"}
          </Button>
        </div>
      </div>
    </div>
  );
}
