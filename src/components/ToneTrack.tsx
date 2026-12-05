import { convertFileSrc } from "@tauri-apps/api/core";
import { ChevronDown, Loader2, Pause, Play, Star, Trash2, Wand2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AudioSlot } from "./AudioSlot";
import { langPillClass } from "./ToneManager";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { claimAudio, releaseAudio } from "@/lib/audioPlayback";
import {
  normalizeVoiceLanguage,
  takeStatus,
  TONE_PRESETS,
  VOICE_LANGUAGE_PRESETS,
  voiceLanguageLabel,
} from "@/lib/voiceCard";
import type { CardTakeDraft } from "@/lib/types";

/**
 * 角色声音工作室中的一条配音样本轨道。
 * 收起态一目了然（状态点 + 语种标 + 语气 + 代表标 + 时长/摘要 + 试听），
 * 展开态呈现清爽的工作台结构：语种/语气快选 → 录音槽 → 转录词 + 自动转录。
 */
export function ToneTrack(props: {
  take: CardTakeDraft;
  index: number;
  isPrimary: boolean;
  expanded: boolean;
  showLanguageBadge?: boolean;
  /** 同语种下其它段落已占用的语气名，用于避免同语种内重复命名。 */
  usedTones: string[];
  dir: string;
  busy: boolean;
  transcribing: boolean;
  canRemove: boolean;
  onToggle: () => void;
  onPatch: (patch: Partial<CardTakeDraft>) => void;
  onRemove: () => void;
  onSetPrimary: () => void;
  onTranscribe: () => void;
  onNotice: (message: string) => void;
  onBusy: (busy: boolean) => void;
}) {
  const take = props.take;
  const status = takeStatus(take);
  const lang = normalizeVoiceLanguage(take.language);
  const [playing, setPlaying] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const stop = useRef(() => {});
  stop.current = () => {
    audio.current?.pause();
    audio.current = null;
    setPlaying(false);
    releaseAudio(stop.current);
  };
  useEffect(() => () => stop.current(), []);
  useEffect(() => {
    stop.current();
  }, [take.source]);

  function togglePlay() {
    if (playing) {
      stop.current();
      return;
    }
    if (!take.source) return;
    const el = new Audio(convertFileSrc(take.source));
    audio.current = el;
    claimAudio(stop.current);
    setPlaying(true);
    el.onended = () => stop.current();
    el.onerror = () => {
      stop.current();
      props.onNotice("无法播放这段录音，文件可能已被移动");
    };
    void el.play().catch(() => stop.current());
  }

  const label = take.tone.trim() || `第 ${props.index + 1} 段`;
  const statusText =
    status === "empty" ? "待录音频" : status === "no-text" ? "待填文本" : take.transcribed ? "已转录 · 请核对" : "已就绪";
  const excerpt = take.source
    ? [take.durationSec ? `${take.durationSec.toFixed(1)}s` : "", take.promptText.trim() || "请填写或自动转录这段录音的台词"]
        .filter(Boolean)
        .join(" · ")
    : "展开后录音或拖入音频文件";

  return (
    <div className={`ad-track ${props.expanded ? "is-open" : ""} ${props.isPrimary ? "is-primary" : ""}`}>
      <div
        className="ad-track-head"
        role="button"
        tabIndex={0}
        aria-expanded={props.expanded}
        onClick={props.onToggle}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          props.onToggle();
        }}
      >
        <span className={`ad-track-dot is-${status}`} aria-hidden="true" />
        {props.showLanguageBadge && lang && (
          <span className={`ad-lang-pill ${langPillClass(lang)}`}>{voiceLanguageLabel(lang)}</span>
        )}
        <span className="ad-track-tone">{label}</span>
        {props.isPrimary && (
          <span className="ad-tone-badge" title="对外试听和未指定语种/语气时的默认代表段">
            <Star className="size-2.5" /> 代表
          </span>
        )}
        <span className="ad-track-excerpt" title={excerpt}>
          {excerpt}
        </span>
        <span className={`ad-track-status is-${status}`}>{statusText}</span>
        {take.source && (
          <button
            type="button"
            className={`ad-tone-btn ${playing ? "is-playing" : ""}`}
            aria-label={playing ? "停止试听" : "试听原音"}
            title={playing ? "停止" : "试听原音"}
            onClick={(event) => {
              event.stopPropagation();
              togglePlay();
            }}
          >
            {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
          </button>
        )}
        <ChevronDown className="ad-track-chevron size-3.5" aria-hidden="true" />
      </div>

      {props.expanded && (
        <div className="ad-track-body">
          <div className={props.showLanguageBadge ? "grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-2.5 max-[760px]:grid-cols-1" : "grid gap-2"}>
            {props.showLanguageBadge && (
              <label className="ad-field">
                <span>配音语种版本</span>
                <Input
                  value={take.language ?? ""}
                  onChange={(event) => props.onPatch({ language: event.target.value })}
                  placeholder="如：zh / ja / en（可自填方言）"
                  aria-label="配音语种版本"
                />
                <div className="ad-emotion-presets">
                  {VOICE_LANGUAGE_PRESETS.slice(0, 5).map((preset) => (
                    <button
                      key={preset.code}
                      type="button"
                      className={`ad-chip ad-chip-btn ${lang === preset.code ? "is-on" : ""}`}
                      onClick={() => props.onPatch({ language: preset.code })}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </label>
            )}

            <label className="ad-field">
              <span>语气名</span>
              <Input
                value={take.tone}
                onChange={(event) => props.onPatch({ tone: event.target.value })}
                placeholder="如：平静 / 温柔 / 生气"
                aria-label="语气名"
              />
              <div className="ad-emotion-presets">
                {TONE_PRESETS.slice(0, 8).map((tone) => {
                  const taken = props.usedTones.includes(tone) && take.tone.trim() !== tone;
                  return (
                    <button
                      key={tone}
                      type="button"
                      className={`ad-chip ad-chip-btn ${take.tone.trim() === tone ? "is-on" : ""}`}
                      disabled={taken}
                      title={taken ? `当前语种下「${tone}」已被占用` : `设为「${tone}」`}
                      onClick={() => props.onPatch({ tone })}
                    >
                      {tone}
                    </button>
                  );
                })}
              </div>
            </label>
          </div>

          <AudioSlot
            dir={props.dir}
            path={take.source}
            name={take.name}
            onChange={(path, name, durationSec) =>
              props.onPatch({
                source: path,
                name,
                durationSec,
                promptText: take.source && path !== take.source ? "" : take.promptText,
                transcribed: false,
              })
            }
            onNotice={props.onNotice}
            onBusy={props.onBusy}
          />

          <label className="ad-field">
            <span className="flex items-center justify-between gap-2">
              <span>
                录音转录词
                <span className="ad-field-note">需与该段录音逐字一致，保证克隆音色还原度</span>
              </span>
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-[11.5px]"
                disabled={!take.source || props.transcribing || props.busy}
                onClick={props.onTranscribe}
              >
                {props.transcribing ? <Loader2 className="size-3 animate-spin" /> : <Wand2 className="size-3" />}
                {props.transcribing ? "转录中…" : "自动转录"}
              </Button>
            </span>
            <textarea
              className="ad-take-textarea"
              value={take.promptText}
              onChange={(event) => props.onPatch({ promptText: event.target.value, transcribed: false })}
              rows={2}
              placeholder="输入这段录音中实际说出的台词…"
              aria-label="转录词"
            />
          </label>

          <div className="ad-track-foot">
            <span className={`ad-track-hint is-${status}`}>
              {take.source
                ? take.promptText.trim()
                  ? take.transcribed
                    ? "已由 ASR 自动识别，建议快速核对错字"
                    : "已就绪"
                  : "请填写转录词或点右上角自动转录"
                : "录制或导入 5–15 秒清晰干声效果最佳"}
            </span>
            <div className="ad-track-actions">
              {!props.isPrimary && (
                <Button size="sm" variant="ghost" disabled={!take.source} onClick={props.onSetPrimary}>
                  <Star /> 设为代表段
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive"
                disabled={!props.canRemove || props.busy}
                title={props.canRemove ? "移除这段录音" : "至少需保留一段"}
                onClick={props.onRemove}
              >
                <Trash2 />
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
