import { convertFileSrc } from "@tauri-apps/api/core";
import { FolderOpen, Globe, Loader2, Pause, Pencil, Play, Plus, Star, Trash2, Wand2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { RecordButton } from "@/components/RecordButton";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { importAudioFile } from "@/lib/audioImport";
import { executeAudio } from "@/lib/jobs";
import { isCancelled, native } from "@/lib/native";
import { queue } from "@/lib/queue";
import { referenceTranscriptionModel } from "@/lib/referenceTranscription";
import type { Settings, VoiceEntry, VoiceTake } from "@/lib/types";
import {
  nextFreeTone,
  normalizeVoiceLanguage,
  PRIMARY_TONE,
  takeCompositeKey,
  TONE_PRESETS,
  VOICE_LANGUAGE_PRESETS,
  voiceLanguageLabel,
  voiceLanguages,
} from "@/lib/voiceCard";

let stopToneAudio: (() => void) | null = null;

export function langPillClass(code?: string | null): string {
  const norm = normalizeVoiceLanguage(code);
  if (norm === "zh") return "is-zh";
  if (norm === "ja") return "is-ja";
  if (norm === "en") return "is-en";
  if (norm === "ko") return "is-ko";
  if (norm === "yue") return "is-yue";
  return "is-other";
}

function ToneRow(props: {
  take: VoiceTake;
  showLang: boolean;
  disabled: boolean;
  onPlay: (take: VoiceTake) => void;
  playing: boolean;
  onPromote: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const t = props.take;
  const lang = normalizeVoiceLanguage(t.language);
  return (
    <div className={`ad-tone-row ${t.primary ? "is-primary" : ""}`}>
      <button
        type="button"
        className={`voice-play size-7 ${props.playing ? "is-playing" : ""}`}
        aria-label={props.playing ? "停止试听" : `试听「${t.tone}」`}
        onClick={() => props.onPlay(t)}
      >
        {props.playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          {props.showLang && lang && (
            <span className={`ad-lang-pill ${langPillClass(lang)}`}>{voiceLanguageLabel(lang)}</span>
          )}
          <span className="ad-tone-name">{t.tone}</span>
          {t.primary && (
            <span className="ad-tone-badge">
              <Star className="size-2.5" /> 代表
            </span>
          )}
          {t.durationSec != null && (
            <span className="ml-auto shrink-0 text-[11px] tabular-nums text-muted-foreground">
              {t.durationSec.toFixed(1)}s
            </span>
          )}
        </div>
        <p className="ad-tone-meta" title={t.promptText}>
          {t.promptText || <span className="text-warning">未填写转录词 · 点击编辑补全</span>}
        </p>
      </div>
      <div className="ad-tone-actions">
        <button
          type="button"
          className="ad-tone-btn"
          title="编辑语种、语气与转录词"
          aria-label="编辑"
          onClick={props.onEdit}
          disabled={props.disabled}
        >
          <Pencil className="size-3.5" />
        </button>
        {!t.primary && (
          <button
            type="button"
            className="ad-tone-btn"
            title="设为代表段（对外默认试听与引用）"
            aria-label="设为代表段"
            onClick={props.onPromote}
            disabled={props.disabled}
          >
            <Star className="size-3.5" />
          </button>
        )}
        <button
          type="button"
          className="ad-tone-btn is-danger"
          title={t.primary ? "代表段不能删除，请先将其他段设为代表段" : "删除这段录音"}
          aria-label="删除"
          onClick={props.onRemove}
          disabled={props.disabled || t.primary}
        >
          <Trash2 className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

export function ToneManager(props: {
  voice: VoiceEntry;
  settings?: Settings;
  voices?: VoiceEntry[];
  onChanged: () => void;
  onNotice: (m: string) => void;
  onNeedModel?: (packageId: string) => void;
}) {
  const [takes, setTakes] = useState<VoiceTake[]>(props.voice.takes ?? []);
  const [playingKey, setPlayingKey] = useState<string | null>(null);
  const [activeLang, setActiveLang] = useState<string>(() => voiceLanguages(props.voice.takes ?? [])[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [cacheDir, setCacheDir] = useState("");
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [addFile, setAddFile] = useState("");
  const [addFileName, setAddFileName] = useState("");
  const [addLang, setAddLang] = useState("zh");
  const [addTone, setAddTone] = useState(PRIMARY_TONE);
  const [addPrompt, setAddPrompt] = useState("");

  const [editTake, setEditTake] = useState<VoiceTake | null>(null);
  const [editLang, setEditLang] = useState("");
  const [editName, setEditName] = useState("");
  const [editPrompt, setEditPrompt] = useState("");

  useEffect(() => {
    let active = true;
    void native.getAppInfo().then((info) => {
      if (active) setCacheDir(`${info.paths.cacheDir}\\references`);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const nextTakes = props.voice.takes ?? [];
    setTakes(nextTakes);
    const langs = voiceLanguages(nextTakes);
    setActiveLang(langs[0] ?? "");
  }, [props.voice.id]);

  useEffect(() => {
    setTakes(props.voice.takes ?? []);
  }, [props.voice.takes]);

  useEffect(
    () => () => {
      stopToneAudio?.();
      audioRef.current = null;
    },
    [],
  );

  const languages = useMemo(() => voiceLanguages(takes), [takes]);
  const selectedLang = languages.includes(activeLang) ? activeLang : (languages[0] ?? "");

  const visibleTakes = useMemo(
    () => takes.filter((t) => normalizeVoiceLanguage(t.language) === selectedLang),
    [takes, selectedLang],
  );

  function stop() {
    audioRef.current?.pause();
    audioRef.current = null;
    setPlayingKey(null);
    if (stopToneAudio === stop) stopToneAudio = null;
  }

  async function reload() {
    try {
      setTakes(await native.listVoiceTakes(props.voice.id));
      props.onChanged();
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    }
  }

  function play(take: VoiceTake) {
    const key = takeCompositeKey(take);
    if (playingKey === key) {
      stop();
      return;
    }
    stop();
    stopToneAudio?.();
    const el = new Audio(convertFileSrc(take.wavPath));
    audioRef.current = el;
    stopToneAudio = stop;
    setPlayingKey(key);
    el.onended = stop;
    el.onerror = () => {
      stop();
      props.onNotice(`无法播放「${take.tone}」的音频`);
    };
    void el.play().catch(() => {
      stop();
      props.onNotice(`无法播放「${take.tone}」的音频`);
    });
  }

  function openAddDialog(presetLang?: string) {
    const targetLang = presetLang !== undefined ? presetLang : selectedLang || "zh";
    setAddLang(targetLang);
    setAddTone(nextFreeTone(takes, targetLang) || PRIMARY_TONE);
    setAddFile("");
    setAddFileName("");
    setAddPrompt("");
    setAddOpen(true);
  }

  async function handleChooseAudioFile(file: File) {
    if (!cacheDir) return;
    setBusy(true);
    try {
      const saved = await importAudioFile(file, cacheDir);
      setAddFile(saved.path);
      setAddFileName(saved.name);
    } catch (err) {
      props.onNotice(`无法读取该音频：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function autoTranscribeAdd() {
    if (!addFile || !props.settings || transcribing) return;
    setTranscribing(true);
    try {
      const asr = await referenceTranscriptionModel(props.settings);
      if (!asr) {
        props.onNotice("未安装语音转录模型，可手动填写或在模型管理中安装转录模型。");
        return;
      }
      if (!asr.installed) {
        props.onNeedModel?.(asr.pkg.id);
        return;
      }
      const res = await queue.runDetached(
        "asr",
        {
          tool: "asr",
          family: asr.family.family,
          packageId: asr.pkg.id,
          file: addFile,
          language: normalizeVoiceLanguage(addLang),
          previewOnly: true,
        },
        (task, signal) => executeAudio(task, signal, props.settings!, props.voices ?? []),
      );
      if (res.status === "cancelled") return;
      if (!res.textResult) {
        props.onNotice("未能识别出文字，请手动填写或更换转录模型。");
        return;
      }
      setAddPrompt(res.textResult);
      props.onNotice("已自动填入转录词，请核对是否与录音一致");
    } catch (err) {
      if (!isCancelled(err)) props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setTranscribing(false);
    }
  }

  async function submitAdd() {
    if (!addFile) return;
    setBusy(true);
    try {
      const lang = normalizeVoiceLanguage(addLang);
      await native.addVoiceTake(props.voice.id, addFile, addTone.trim() || PRIMARY_TONE, addPrompt.trim(), lang);
      setAddOpen(false);
      await reload();
      setActiveLang(lang);
      props.onNotice(`已添加到「${voiceLanguageLabel(lang)}配音 · ${addTone.trim() || PRIMARY_TONE}」`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitEdit() {
    if (!editTake) return;
    setBusy(true);
    try {
      const oldLang = normalizeVoiceLanguage(editTake.language);
      const nextLang = normalizeVoiceLanguage(editLang);
      const nextTone = editName.trim() || PRIMARY_TONE;
      await native.updateVoiceTake(
        props.voice.id,
        editTake.tone,
        editPrompt.trim(),
        nextTone !== editTake.tone ? nextTone : undefined,
        oldLang,
        nextLang !== oldLang ? nextLang : undefined,
      );
      setEditTake(null);
      await reload();
      props.onNotice("已更新录音信息");
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function promote(take: VoiceTake) {
    setBusy(true);
    try {
      const lang = normalizeVoiceLanguage(take.language);
      await native.promoteVoiceTake(props.voice.id, take.tone, lang);
      await reload();
      props.onNotice(`已将「${lang ? `${voiceLanguageLabel(lang)} · ` : ""}${take.tone}」设为代表段`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(take: VoiceTake) {
    setBusy(true);
    try {
      const key = takeCompositeKey(take);
      const lang = normalizeVoiceLanguage(take.language);
      await native.removeVoiceTake(props.voice.id, take.tone, lang);
      if (playingKey === key) stop();
      await reload();
      props.onNotice(`已删除「${lang ? `${voiceLanguageLabel(lang)} · ` : ""}${take.tone}」`);
    } catch (err) {
      props.onNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="grid gap-3">
        {/* 第一级：该角色的配音语种版本（不同国家语言可以是完全不同的配音演员） */}
        <div className="grid gap-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Globe className="size-3.5 text-primary" />
              <span className="text-[12px] font-semibold text-foreground">配音语种版本</span>
              <span className="text-[11px] tabular-nums text-muted-foreground">({Math.max(1, languages.length)})</span>
            </div>
            <button
              type="button"
              className="ad-inline-add-btn"
              onClick={() => {
                const nextPreset = VOICE_LANGUAGE_PRESETS.find((p) => !languages.includes(p.code))?.code ?? "ja";
                openAddDialog(nextPreset);
              }}
              disabled={busy}
            >
              <Plus className="size-3" /> 新语种
            </button>
          </div>

          <div className="ad-lang-tabs" role="tablist" aria-label="选择配音语种版本">
            {languages.map((lang) => {
              const count = takes.filter((t) => normalizeVoiceLanguage(t.language) === lang).length;
              return (
                <button
                  key={lang || "__default__"}
                  type="button"
                  role="tab"
                  aria-selected={selectedLang === lang}
                  className="ad-lang-tab"
                  onClick={() => setActiveLang(lang)}
                >
                  {voiceLanguageLabel(lang)}配音 <span className="ad-lang-tab-count">{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 第二级：当前选中语种配音下的语气样本 */}
        <div className="grid gap-2 border-t border-border/70 pt-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-secondary">
              {voiceLanguageLabel(selectedLang)}配音 · 语气样本 ({visibleTakes.length})
            </span>
            <button
              type="button"
              className="ad-inline-add-btn"
              onClick={() => openAddDialog(selectedLang)}
              disabled={busy}
            >
              <Plus className="size-3" /> 加语气
            </button>
          </div>

          <div className="ad-tone-list">
            {visibleTakes.map((take) => {
              const key = takeCompositeKey(take);
              return (
                <ToneRow
                  key={key}
                  take={take}
                  showLang={false}
                  disabled={busy}
                  playing={playingKey === key}
                  onPlay={play}
                  onPromote={() => void promote(take)}
                  onEdit={() => {
                    setEditTake(take);
                    setEditLang(normalizeVoiceLanguage(take.language));
                    setEditPrompt(take.promptText);
                    setEditName(take.tone);
                  }}
                  onRemove={() => void remove(take)}
                />
              );
            })}
          </div>
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.wav,.mp3,.flac,.m4a,.ogg,.aac"
        className="hidden"
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (f) void handleChooseAudioFile(f);
        }}
      />

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent>
          <DialogTitle>为「{props.voice.displayName}」添加配音样本</DialogTitle>
          <DialogDescription>
            同一角色可添加不同语种（如中 / 日 / 英）或不同语气的参考录音，克隆时按需切换。
          </DialogDescription>

          <div className="grid gap-2">
            <span className="text-[12px] font-medium text-secondary">参考音频（支持 WAV / MP3 / FLAC / M4A 或现场录音）</span>
            {addFile ? (
              <div className="ad-slot-filled">
                <WaveformPlayer key={addFile} src={convertFileSrc(addFile)} title={addFileName || undefined} compact accent="#1a73e8" className="ad-wave-speech flex-1" />
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => fileInputRef.current?.click()}>更换</Button>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" disabled={busy || !cacheDir} onClick={() => fileInputRef.current?.click()}>
                  {busy ? <Loader2 className="animate-spin" /> : <FolderOpen />} 选择音频文件
                </Button>
                {cacheDir && (
                  <RecordButton
                    dir={cacheDir}
                    label="麦克风录音"
                    onNotice={props.onNotice}
                    onFile={(path) => {
                      setAddFile(path);
                      setAddFileName("麦克风录音.wav");
                    }}
                  />
                )}
              </div>
            )}
          </div>

          <label className="ad-field">
            <span>语种</span>
            <Input
              value={addLang}
              onChange={(e) => setAddLang(e.target.value)}
              placeholder="如：zh / ja / en 或自定义方言，留空为默认"
            />
            <div className="ad-emotion-presets">
              {VOICE_LANGUAGE_PRESETS.slice(0, 6).map((preset) => (
                <button
                  key={preset.code}
                  type="button"
                  className={`ad-chip ad-chip-btn ${normalizeVoiceLanguage(addLang) === preset.code ? "is-on" : ""}`}
                  onClick={() => {
                    setAddLang(preset.code);
                    setAddTone(nextFreeTone(takes, preset.code) || PRIMARY_TONE);
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </label>

          <label className="ad-field">
            <span>语气名</span>
            <Input value={addTone} onChange={(e) => setAddTone(e.target.value)} placeholder="如：平静、生气、温柔、低语" />
            <div className="ad-emotion-presets">
              {TONE_PRESETS.map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`ad-chip ad-chip-btn ${addTone === t ? "is-on" : ""}`}
                  onClick={() => setAddTone(t)}
                >
                  {t}
                </button>
              ))}
            </div>
          </label>

          <label className="ad-field">
            <span className="flex items-center justify-between gap-2">
              <span>这段录音说出的文字</span>
              {props.settings && (
                <button
                  type="button"
                  className="ad-emotion-toggle inline-flex items-center gap-1"
                  disabled={!addFile || transcribing || busy}
                  onClick={() => void autoTranscribeAdd()}
                >
                  {transcribing ? <Loader2 className="size-3 animate-spin" /> : <Wand2 className="size-3" />}
                  {transcribing ? "转录中…" : "自动转录"}
                </button>
              )}
            </span>
            <Textarea
              value={addPrompt}
              onChange={(e) => setAddPrompt(e.target.value)}
              placeholder="逐字填写录音内容，克隆时用于音色与发音对齐"
            />
          </label>

          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setAddOpen(false)}>取消</Button>
            <Button disabled={!addFile || busy || transcribing} onClick={() => void submitAdd()}>
              添加到角色卡
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(editTake)} onOpenChange={(open) => !open && setEditTake(null)}>
        <DialogContent>
          <DialogTitle>编辑配音样本</DialogTitle>
          <DialogDescription>调整该段录音所属的语种、语气名或逐字转录词。</DialogDescription>
          <label className="ad-field">
            <span>语种</span>
            <Input
              value={editLang}
              onChange={(e) => setEditLang(e.target.value)}
              placeholder="如：zh / ja / en，留空表示默认"
            />
            <div className="ad-emotion-presets">
              {VOICE_LANGUAGE_PRESETS.slice(0, 6).map((preset) => (
                <button
                  key={preset.code}
                  type="button"
                  className={`ad-chip ad-chip-btn ${normalizeVoiceLanguage(editLang) === preset.code ? "is-on" : ""}`}
                  onClick={() => setEditLang(preset.code)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </label>
          <label className="ad-field">
            <span>语气名</span>
            <Input value={editName} onChange={(e) => setEditName(e.target.value)} />
          </label>
          <label className="ad-field">
            <span>转录词</span>
            <Textarea value={editPrompt} onChange={(e) => setEditPrompt(e.target.value)} rows={3} />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setEditTake(null)}>取消</Button>
            <Button disabled={busy} onClick={() => void submitEdit()}>保存修改</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
