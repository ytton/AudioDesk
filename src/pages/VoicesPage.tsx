import { convertFileSrc } from "@tauri-apps/api/core";
import {
  ArrowRight,
  AudioLines,
  Check,
  FileAudio2,
  FolderOpen,
  Layers,
  Loader2,
  Package,
  Pause,
  Pencil,
  Play,
  Plus,
  Search,
  SearchX,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ToneManager, langPillClass } from "@/components/ToneManager";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { claimAudio, releaseAudio } from "@/lib/audioPlayback";
import { ensureMonoWav } from "@/lib/audioPrep";
import { openContextMenu, type MenuEntry } from "@/lib/contextMenu";
import { revealFile } from "@/lib/fileActions";
import { native } from "@/lib/native";
import { createPending } from "@/lib/results";
import type { Settings, VoiceEntry } from "@/lib/types";
import { avatarGradientClass } from "@/lib/utils";
import {
  normalizeVoiceLanguage,
  PRIMARY_TONE,
  TONE_PRESETS,
  totalDuration,
  VOICE_LANGUAGE_PRESETS,
  voiceLanguageLabel,
  voiceLanguages,
} from "@/lib/voiceCard";

function VoiceAvatar({ voice, large }: { voice: VoiceEntry; large?: boolean }) {
  const initial = voice.displayName.trim().charAt(0).toUpperCase();
  return (
    <span className={`ad-voice-avatar ${avatarGradientClass(voice.id)} ${large ? "ad-voice-avatar-lg" : ""}`} aria-hidden>
      {initial || <AudioLines className="size-4" />}
    </span>
  );
}

function VoiceCard(props: {
  voice: VoiceEntry;
  selected: boolean;
  onSelect: () => void;
  onUse: () => void;
  onMenu: (event: React.MouseEvent, preview: MenuEntry) => void;
}) {
  const v = props.voice;
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const stop = useRef(() => {});
  stop.current = () => {
    const el = audioRef.current;
    if (el) {
      el.pause();
      el.currentTime = 0;
    }
    setPlaying(false);
    releaseAudio(stop.current);
  };
  useEffect(() => () => stop.current(), []);

  function togglePlay() {
    const el = audioRef.current;
    if (!el) return;
    if (playing) {
      stop.current();
      return;
    }
    claimAudio(stop.current);
    el.play().then(() => setPlaying(true)).catch(() => stop.current());
  }

  const takes = v.takes ?? [];
  const langs = useMemo(() => voiceLanguages(takes).filter(Boolean), [takes]);
  const totalSec = useMemo(() => totalDuration(takes) || v.durationSec || 0, [takes, v.durationSec]);
  const primaryTone = takes.find((t) => t.primary)?.tone || takes[0]?.tone || "";

  return (
    <article
      className={`ad-voice-card group ${props.selected ? "is-selected" : ""}`}
      role="button"
      tabIndex={0}
      aria-pressed={props.selected}
      onClick={props.onSelect}
      onContextMenu={(event) => props.onMenu(event, v.wavPath && { id: "play", label: playing ? "停止试听" : "试听", icon: playing ? Pause : Play, run: togglePlay })}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        props.onSelect();
      }}
    >
      {v.wavPath ? (
        <audio
          ref={audioRef}
          src={convertFileSrc(v.wavPath)}
          preload="none"
          onEnded={() => stop.current()}
          onError={() => playing && stop.current()}
        />
      ) : null}

      <div className="flex items-center gap-2.5">
        <VoiceAvatar voice={v} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <strong className="truncate text-[14px] font-semibold leading-snug text-foreground">{v.displayName}</strong>
            {v.owned === false && <span className="ad-chip">外部</span>}
          </div>
          <p className="mt-0.5 text-[12px] tabular-nums text-muted-foreground">
            {takes.length > 1 ? `${takes.length} 段录音` : "单段参考"}
            {totalSec > 0 ? ` · ${totalSec.toFixed(1)}s` : ""}
          </p>
        </div>
        {v.wavPath && (
          <button
            type="button"
            className={`voice-play size-8 ${playing ? "is-playing" : ""}`}
            aria-label={playing ? "停止试听" : "试听代表音色"}
            title={playing ? "停止试听" : "试听"}
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
          >
            {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
          </button>
        )}
      </div>

      <p className="ad-voice-card-quote" title={v.promptText || undefined}>
        {v.promptText || "暂无参考文本，可在右侧补全以提升克隆准确度"}
      </p>

      <div className="ad-voice-card-foot">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 overflow-hidden">
          {langs.slice(0, 3).map((code) => {
            const count = takes.filter((t) => normalizeVoiceLanguage(t.language) === code).length;
            return (
              <span key={code} className={`ad-lang-pill ${langPillClass(code)}`}>
                {voiceLanguageLabel(code)}
                {count > 1 ? `·${count}` : ""}
              </span>
            );
          })}
          {langs.length === 0 && v.tags.slice(0, 2).map((t) => (
            <span key={t} className="ad-chip">{t}</span>
          ))}
          {langs.length === 0 && v.tags.length === 0 && primaryTone && (
            <span className="ad-chip">{primaryTone}</span>
          )}
          {langs.length > 0 && v.tags.slice(0, 1).map((t) => (
            <span key={t} className="ad-chip">{t}</span>
          ))}
        </div>

        <button
          type="button"
          className="ad-voice-card-use"
          onClick={(e) => {
            e.stopPropagation();
            props.onUse();
          }}
        >
          使用 <ArrowRight className="size-3" />
        </button>
      </div>
    </article>
  );
}

export function VoicesPage(props: {
  settings: Settings;
  voices: VoiceEntry[];
  onRefresh: () => void;
  onNotice: (m: string) => void;
  onUse: (id: string) => void;
  onNeedModel?: (packageId: string) => void;
  onCreateVoice?: () => void;
  onManageInLab?: (voiceId: string) => void;
}) {
  const [selected, setSelected] = useState<string | null>(props.voices[0]?.id ?? null);
  const current = props.voices.find((v) => v.id === selected) ?? null;

  const [editingMeta, setEditingMeta] = useState(false);
  const [displayName, setDisplayName] = useState(current?.displayName ?? "");
  const [tags, setTags] = useState((current?.tags ?? []).join(", "));

  const [query, setQuery] = useState("");
  const [langFilter, setLangFilter] = useState<string>("__all__");

  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState("");
  const [importPrompt, setImportPrompt] = useState("");
  const [importName, setImportName] = useState("");
  const [importLang, setImportLang] = useState("zh");
  const [importTone, setImportTone] = useState(PRIMARY_TONE);
  const [importing, setImporting] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  // 从右键菜单进入编辑时要先切到那张卡，切换本身会退出编辑，所以记下来再打开
  const editAfterSelect = useRef("");
  function editVoice(id: string) {
    if (id === current?.id) setEditingMeta(true);
    else {
      editAfterSelect.current = id;
      setSelected(id);
    }
  }

  async function exportPackage(voice: VoiceEntry) {
    try {
      const dest = await native.saveFileDialog("导出角色音色包", `${voice.id}.adv`);
      if (!dest) return;
      await native.exportVoicePackage(voice.id, dest);
      props.onNotice(`已导出角色音色包（${voice.takes?.length ?? 1} 段录音）`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    }
  }

  function openVoiceMenu(event: React.MouseEvent, voice: VoiceEntry, preview: MenuEntry) {
    openContextMenu(event, {
      label: `${voice.displayName} 的操作`,
      entries: [
        { id: "use", label: "用于配音创作", icon: Sparkles, run: () => props.onUse(voice.id) },
        preview,
        "separator",
        { id: "edit", label: "编辑名称与标签", icon: Pencil, run: () => editVoice(voice.id) },
        props.onManageInLab && { id: "lab", label: "在工作室中管理", icon: Layers, run: () => props.onManageInLab?.(voice.id) },
        "separator",
        { id: "export", label: "导出音色包…", icon: Package, run: () => void exportPackage(voice) },
        voice.wavPath && { id: "reveal", label: "打开文件所在位置", icon: FolderOpen, run: () => revealFile(voice.wavPath!) },
        "separator",
        { id: "remove", label: "删除音色…", icon: Trash2, danger: true, run: () => { setSelected(voice.id); setDeleteOpen(true); } },
      ],
    });
  }

  useEffect(() => {
    setEditingMeta(Boolean(current && editAfterSelect.current === current.id));
    editAfterSelect.current = "";
    setDisplayName(current?.displayName ?? "");
    setTags((current?.tags ?? []).join(", "));
  }, [current?.id]);

  useEffect(() => {
    if (!current || editingMeta) return;
    setDisplayName(current.displayName);
    setTags(current.tags.join(", "));
  }, [current?.id, current?.displayName, current?.tags, editingMeta]);

  useEffect(() => {
    if (selected && !props.voices.some((v) => v.id === selected)) {
      setSelected(props.voices[0]?.id ?? null);
    } else if (!selected && props.voices.length > 0) {
      setSelected(props.voices[0].id);
    }
  }, [props.voices, selected]);

  const availableLanguages = useMemo(() => {
    const allTakes = props.voices.flatMap((v) => v.takes ?? []);
    return voiceLanguages(allTakes).filter(Boolean);
  }, [props.voices]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return props.voices.filter((v) => {
      if (langFilter !== "__all__") {
        const hasLang = (v.takes ?? []).some((t) => normalizeVoiceLanguage(t.language) === langFilter);
        if (!hasLang) return false;
      }
      if (!q) return true;
      const takeText = (v.takes ?? [])
        .map((t) => `${voiceLanguageLabel(t.language)} ${t.tone} ${t.promptText}`)
        .join(" ");
      return `${v.displayName} ${v.id} ${v.promptText} ${v.tags.join(" ")} ${takeText}`.toLowerCase().includes(q);
    });
  }, [props.voices, query, langFilter]);

  function startImport(file: string, name: string) {
    setImportFile(file);
    setImportName(name);
    setImportPrompt("");
    setImportLang("zh");
    setImportTone(PRIMARY_TONE);
    setConflict(false);
    setImportOpen(true);
  }

  async function pickImportFile() {
    const file = await native.pickFile("选择角色音色音频或 .adv 音色包", [
      ["音频与音色包", ["wav", "mp3", "flac", "m4a", "ogg", "aac", "adv"]],
      ["音色包 (.adv)", ["adv"]],
      ["音频文件", ["wav", "mp3", "flac", "m4a", "ogg", "aac"]],
    ]);
    if (!file) return;
    if (/\.adv$/i.test(file)) {
      await importPackage(file);
      return;
    }
    startImport(file, file.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "");
  }

  async function importPackage(file: string, overwrite = false) {
    try {
      const result = await native.importVoicePackage(file, undefined, overwrite);
      props.onNotice(`已导入角色音色包「${result.displayName}」，含 ${result.takeCount} 段录音`);
      props.onRefresh();
      setSelected(result.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("已存在") && !overwrite) {
        if (window.confirm(`${message}\n\n要覆盖导入吗？原有角色音色与其全部录音会被替换。`)) {
          await importPackage(file, true);
        }
        return;
      }
      props.onNotice(message);
    }
  }

  async function importVoice(overwrite = false) {
    if (!importFile || importing) return;
    setImporting(true);
    let pendingDir = "";
    try {
      let sourceWav = importFile;
      if (!/\.wav$/i.test(importFile)) {
        pendingDir = await createPending(`voice-import-${Date.now()}`);
        sourceWav = await ensureMonoWav(importFile, pendingDir, null);
      }
      const name = importName.trim() || importFile.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") || "voice";
      const id = name.replace(/[^\w-]+/g, "_").replace(/^_+|_+$/g, "") || undefined;
      const lang = normalizeVoiceLanguage(importLang);
      const tone = importTone.trim() || PRIMARY_TONE;
      const entry = await native.importVoice(sourceWav, importPrompt.trim(), id, overwrite, lang || undefined, tone);
      if (importName.trim() && importName.trim() !== entry.id) {
        await native.updateVoiceMeta(entry.id, importName.trim(), []);
      }
      props.onNotice(`已添加角色音色「${importName.trim() || entry.displayName}」`);
      setImportOpen(false);
      setImportFile("");
      setImportPrompt("");
      setImportName("");
      setConflict(false);
      props.onRefresh();
      setSelected(entry.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("已存在") && !overwrite) {
        setConflict(true);
        return;
      }
      props.onNotice(message);
    } finally {
      setImporting(false);
      if (pendingDir) void native.removePath(pendingDir).catch(() => undefined);
    }
  }

  async function saveIdentity() {
    if (!current) return;
    await native.updateVoiceMeta(
      current.id,
      displayName.trim() || current.id,
      tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
    );
    setEditingMeta(false);
    props.onRefresh();
    props.onNotice("已更新角色资料");
  }

  const currentLangs = current ? voiceLanguages(current.takes ?? []).filter(Boolean) : [];
  const currentTotalSec = current ? totalDuration(current.takes ?? []) || current.durationSec || 0 : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* 顶部清爽工具栏 */}
      <div className="ad-voices-toolbar">
        <label className="relative min-w-[200px] max-w-[290px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-8 pr-8 pl-8 text-[13px]"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索角色、语种、标签或台词…"
            aria-label="搜索角色音色"
          />
          {query && (
            <button
              type="button"
              className="absolute right-1.5 top-1/2 grid size-5 -translate-y-1/2 place-content-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label="清空搜索"
              onClick={() => setQuery("")}
            >
              <X className="size-3" />
            </button>
          )}
        </label>

        {availableLanguages.length > 0 ? (
          <div className="ad-lang-tabs" role="tablist" aria-label="按语种筛选角色">
            <button
              type="button"
              role="tab"
              aria-selected={langFilter === "__all__"}
              className="ad-lang-tab"
              onClick={() => setLangFilter("__all__")}
            >
              全部 <span className="ad-lang-tab-count">{props.voices.length}</span>
            </button>
            {availableLanguages.map((code) => (
              <button
                key={code}
                type="button"
                role="tab"
                aria-selected={langFilter === code}
                className="ad-lang-tab"
                onClick={() => setLangFilter(code)}
              >
                {voiceLanguageLabel(code)}
              </button>
            ))}
          </div>
        ) : (
          props.voices.length > 0 && (
            <span className="text-[12px] tabular-nums text-muted-foreground">共 {props.voices.length} 个角色</span>
          )
        )}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Button variant="ghost" size="sm" onClick={() => void native.openPath(props.settings.paths.voiceDir)}>
            <FolderOpen /> 目录
          </Button>
          <Button variant="outline" size="sm" onClick={() => void pickImportFile()}>
            <Plus /> 快速导入
          </Button>
          {props.onCreateVoice && (
            <Button size="sm" onClick={props.onCreateVoice}>
              <Layers /> 制作角色卡
            </Button>
          )}
        </div>
      </div>

      {/* 主体：左侧角色网格 + 右侧精致角色详情卡 */}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(340px,380px)] gap-3.5 max-[960px]:grid-cols-1">
        <div className="tool-scroll min-h-0 p-0.5">
          {props.voices.length === 0 ? (
            <div className="ad-drop min-h-[320px] content-center p-8">
              <AudioLines className="size-8 text-muted-foreground" />
              <p className="text-[15px] font-medium">还没有角色音色卡</p>
              <p className="max-w-[420px] text-center text-[13px] leading-relaxed text-muted-foreground">
                每张角色卡可以收纳同一角色的中 / 日 / 英多国配音与多种语气，避免音色越积越乱。
              </p>
              <div className="mt-2 flex flex-wrap justify-center gap-2">
                {props.onCreateVoice && (
                  <Button onClick={props.onCreateVoice}>
                    <Layers /> 去制作角色卡
                  </Button>
                )}
                <Button variant="outline" onClick={() => void pickImportFile()}>
                  <Plus /> 导入音频 / .adv
                </Button>
              </div>
            </div>
          ) : shown.length === 0 ? (
            <div className="ad-empty min-h-[300px]">
              <SearchX className="ad-empty-icon" />
              <p className="text-[13px] text-foreground">没有匹配的角色音色</p>
              <p className="max-w-[300px] text-[12px]">可以切换语种筛选或清空搜索关键词查看全部角色。</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setQuery("");
                  setLangFilter("__all__");
                }}
              >
                重置筛选
              </Button>
            </div>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(238px,1fr))] gap-2.5">
              {shown.map((v) => (
                <VoiceCard
                  key={v.id}
                  voice={v}
                  selected={selected === v.id}
                  onSelect={() => setSelected(v.id)}
                  onUse={() => props.onUse(v.id)}
                  onMenu={(event, preview) => openVoiceMenu(event, v, preview)}
                />
              ))}
            </div>
          )}
        </div>

        {/* 右侧角色档案卡 */}
        <aside className="ad-panel ad-voice-detail-shell">
          {current ? (
            <>
              <div className="tool-scroll min-h-0 flex-1 grid content-start gap-3.5 pr-0.5">
                {/* 角色头卡 + 波形试听 */}
                <div className="ad-voice-hero">
                  <header className="flex items-start gap-3">
                    <VoiceAvatar voice={current} large />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <h2 className="truncate text-[15px] font-semibold text-foreground">
                          {current.displayName || current.id}
                        </h2>
                        {current.owned === false && <span className="ad-chip">外部</span>}
                      </div>
                      <p className="mt-0.5 truncate text-[12px] tabular-nums text-muted-foreground" title={`ID: ${current.id}`}>
                        {[
                          currentLangs.length > 0 ? `${currentLangs.length} 种语种` : "",
                          `${current.takes?.length ?? 1} 段录音`,
                          currentTotalSec > 0 ? `${currentTotalSec.toFixed(1)}s` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                      {(currentLangs.length > 0 || current.tags.length > 0) && !editingMeta && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {currentLangs.map((code) => (
                            <span key={code} className={`ad-lang-pill ${langPillClass(code)}`}>
                              {voiceLanguageLabel(code)}
                            </span>
                          ))}
                          {current.tags.map((tag) => (
                            <span key={tag} className="ad-chip">{tag}</span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        className={`ad-tone-btn ${editingMeta ? "is-playing" : ""}`}
                        title={editingMeta ? "取消编辑资料" : "编辑角色名与标签"}
                        aria-label="编辑角色资料"
                        onClick={() => {
                          if (editingMeta) {
                            setDisplayName(current.displayName);
                            setTags(current.tags.join(", "));
                            setEditingMeta(false);
                          } else {
                            setEditingMeta(true);
                          }
                        }}
                      >
                        <Pencil className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        className="ad-tone-btn is-danger"
                        title="删除该角色音色"
                        aria-label="删除角色"
                        onClick={() => setDeleteOpen(true)}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  </header>

                  {editingMeta && (
                    <div className="grid gap-2 border-t border-border/70 pt-2.5">
                      <div className="grid grid-cols-2 gap-2">
                        <label className="ad-field">
                          <span>角色名</span>
                          <Input
                            className="h-8 text-[13px]"
                            value={displayName}
                            onChange={(e) => setDisplayName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void saveIdentity();
                            }}
                          />
                        </label>
                        <label className="ad-field">
                          <span>标签</span>
                          <Input
                            className="h-8 text-[13px]"
                            value={tags}
                            onChange={(e) => setTags(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void saveIdentity();
                            }}
                            placeholder="女声, 旁白"
                          />
                        </label>
                      </div>
                      <div className="flex justify-end gap-1.5">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            setDisplayName(current.displayName);
                            setTags(current.tags.join(", "));
                            setEditingMeta(false);
                          }}
                        >
                          取消
                        </Button>
                        <Button size="sm" onClick={() => void saveIdentity()}>
                          <Check className="size-3.5" /> 保存资料
                        </Button>
                      </div>
                    </div>
                  )}

                  {current.wavPath ? (
                    <div className="ad-voice-hero-wave">
                      <WaveformPlayer
                        key={current.wavPath}
                        src={convertFileSrc(current.wavPath)}
                        compact
                        tone="voice"
                        
                      />
                    </div>
                  ) : (
                    <p className="rounded-[6px] bg-warning-soft px-3 py-2 text-[12px] text-warning">缺少代表段音频，无法试听</p>
                  )}
                </div>

                {/* 多语种 × 多语气样本管理 */}
                <ToneManager
                  voice={current}
                  settings={props.settings}
                  voices={props.voices}
                  onChanged={props.onRefresh}
                  onNotice={props.onNotice}
                  onNeedModel={props.onNeedModel}
                />
              </div>

              {/* 底部单行清爽操作栏（绝不折行） */}
              <footer className="ad-voice-detail-footer">
                <Button size="sm" className="flex-1" onClick={() => props.onUse(current.id)}>
                  <Sparkles className="size-3.5" /> 用于配音创作
                </Button>
                {props.onManageInLab && (
                  <Button
                    size="sm"
                    variant="outline"
                    title="在角色声音工作室批量补充语种与语气"
                    onClick={() => props.onManageInLab?.(current.id)}
                  >
                    <Layers className="size-3.5" /> 工作室
                  </Button>
                )}
                <Button
                  size="icon"
                  variant="outline"
                  className="size-8 shrink-0"
                  title="导出 .adv 角色音色包"
                  aria-label="导出 .adv 角色音色包"
                  onClick={() => void exportPackage(current)}
                >
                  <Package className="size-3.5" />
                </Button>
              </footer>
            </>
          ) : (
            <div className="grid flex-1 place-content-center text-center">
              <p className="text-[13px] text-muted-foreground">点击左侧任意角色卡查看多语种配音详情</p>
            </div>
          )}
        </aside>
      </div>

      {/* 快速导入音频弹窗 */}
      <Dialog
        open={importOpen}
        onOpenChange={(open) => {
          if (!open) setConflict(false);
          setImportOpen(open);
        }}
      >
        <DialogContent>
          <DialogTitle>快速导入角色音色</DialogTitle>
          <DialogDescription>支持 WAV / MP3 / FLAC / M4A 等格式，非 WAV 会自动转为标准单声道 WAV 落库。</DialogDescription>
          <div className="ad-file-row">
            <FileAudio2 className="size-5 shrink-0 text-primary" />
            <div className="min-w-0">
              <p className="truncate text-[13px] font-medium">{importFile.split(/[\\/]/).pop() || "未选择文件"}</p>
              <p className="truncate text-[12px] text-muted-foreground" title={importFile}>{importFile}</p>
            </div>
          </div>
          {conflict && (
            <p role="status" className="rounded-[6px] bg-danger-soft px-3 py-2 text-[12px] text-destructive">
              同名角色音色已存在。可修改名称后导入，或直接覆盖原有音色。
            </p>
          )}
          <label className="ad-field">
            <span>角色名称</span>
            <Input
              value={importName}
              onChange={(e) => {
                setImportName(e.target.value);
                setConflict(false);
              }}
              placeholder="如：陈千语"
            />
          </label>
          <label className="ad-field">
            <span>① 配音语种版本</span>
            <Input value={importLang} onChange={(e) => setImportLang(e.target.value)} placeholder="如：zh / ja / en 或方言" />
            <div className="ad-emotion-presets">
              {VOICE_LANGUAGE_PRESETS.slice(0, 6).map((preset) => (
                <button
                  key={preset.code}
                  type="button"
                  className={`ad-chip ad-chip-btn ${normalizeVoiceLanguage(importLang) === preset.code ? "is-on" : ""}`}
                  onClick={() => setImportLang(preset.code)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </label>
          <label className="ad-field">
            <span>② 语气名</span>
            <Input value={importTone} onChange={(e) => setImportTone(e.target.value)} placeholder="如：平静、温柔、生气" />
            <div className="ad-emotion-presets">
              {TONE_PRESETS.slice(0, 6).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`ad-chip ad-chip-btn ${importTone === t ? "is-on" : ""}`}
                  onClick={() => setImportTone(t)}
                >
                  {t}
                </button>
              ))}
            </div>
          </label>
          <label className="ad-field">
            <span>录音对应文本（建议填写）</span>
            <Textarea
              value={importPrompt}
              onChange={(e) => setImportPrompt(e.target.value)}
              placeholder="这段录音实际说出的内容，填写后克隆质量更稳"
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setImportOpen(false)}>取消</Button>
            {conflict && (
              <Button variant="outline" disabled={importing} onClick={() => void importVoice(true)}>覆盖导入</Button>
            )}
            <Button disabled={!importFile || importing} onClick={() => void importVoice(false)}>
              {importing ? <Loader2 className="animate-spin" /> : null}
              {importing ? "导入中…" : "导入音色"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 删除确认弹窗 */}
      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent>
          <DialogTitle>删除角色音色</DialogTitle>
          <DialogDescription>
            将删除「{current?.displayName}」及其下全部语种和语气录音。历史生成结果仍可试听。
          </DialogDescription>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>取消</Button>
            <Button
              variant="destructive"
              onClick={async () => {
                if (!current) return;
                await native.deleteVoice(current.id);
                setDeleteOpen(false);
                setEditingMeta(false);
                props.onRefresh();
                props.onNotice("已删除角色音色");
              }}
            >
              确认删除
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
