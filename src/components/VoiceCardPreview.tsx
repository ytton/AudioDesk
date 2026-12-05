import { convertFileSrc } from "@tauri-apps/api/core";
import { AudioLines, Pause, Play, Star } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { langPillClass } from "./ToneManager";
import { claimAudio, releaseAudio } from "@/lib/audioPlayback";
import {
  normalizeVoiceLanguage,
  takeCompositeKey,
  totalDuration,
  voiceLanguageLabel,
  voiceLanguages,
} from "@/lib/voiceCard";
import { avatarGradientClass } from "@/lib/utils";
import type { CardTakeDraft, VoiceTake } from "@/lib/types";

interface PreviewRow {
  key: string;
  language: string;
  tone: string;
  path: string;
  durationSec?: number | null;
  primary: boolean;
  origin: "" | "new" | "replace";
}

/**
 * 角色声音卡实时成品预览：按语种清晰分组展示该角色拥有的全部多国配音与语气，
 * 支持任意点击试听。
 */
export function VoiceCardPreview(props: {
  name: string;
  tags: string[];
  takes: CardTakeDraft[];
  primaryKey: string;
  mode: "new" | "append";
  existing: VoiceTake[];
}) {
  const recorded = props.takes.filter((take) => take.source);

  const rows = useMemo(() => {
    const map = new Map<string, PreviewRow>();
    for (const take of props.existing) {
      const lang = normalizeVoiceLanguage(take.language);
      const comp = takeCompositeKey({ language: lang, tone: take.tone });
      map.set(comp, {
        key: `e:${comp}`,
        language: lang,
        tone: take.tone,
        path: take.wavPath,
        durationSec: take.durationSec,
        primary: take.primary,
        origin: "",
      });
    }
    for (const take of recorded) {
      const lang = normalizeVoiceLanguage(take.language);
      const tone = take.tone.trim() || "未命名";
      const comp = takeCompositeKey({ language: lang, tone });
      const prev = map.get(comp);
      map.set(comp, {
        key: take.key,
        language: lang,
        tone,
        path: take.source,
        durationSec: take.durationSec,
        primary: props.mode === "append" ? Boolean(prev?.primary) : take.key === props.primaryKey,
        origin: props.mode === "append" ? (prev ? "replace" : "new") : "",
      });
    }
    return [...map.values()];
  }, [props.existing, recorded, props.mode, props.primaryKey]);

  const grouped = useMemo(() => {
    const langs = voiceLanguages(rows);
    return langs.map((lang) => ({
      lang,
      label: voiceLanguageLabel(lang),
      items: rows.filter((row) => normalizeVoiceLanguage(row.language) === lang),
    }));
  }, [rows]);

  const missing = props.takes.length - recorded.length;
  const displayName = props.name.trim() || (props.mode === "append" ? "选择目标角色" : "未命名角色卡");
  const seconds = totalDuration(rows);
  const namedLangCount = grouped.filter((g) => g.lang !== "").length;

  return (
    <section className="ad-preview ad-preview-auto" aria-label="角色音色卡预览">
      <header className="ad-preview-head">
        <span className={`ad-voice-avatar ${avatarGradientClass(displayName)}`} aria-hidden="true">
          {displayName.trim().charAt(0) || <AudioLines className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="ad-preview-name" title={displayName}>{displayName}</p>
          <p className="ad-preview-meta">
            {rows.length
              ? [
                  namedLangCount > 0 ? `${namedLangCount} 种语种` : "",
                  `${rows.length} 段录音`,
                  seconds > 0 ? `${seconds.toFixed(1)}s` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")
              : "录入声音后即时呈现角色档案"}
          </p>
        </div>
      </header>

      {props.tags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {props.tags.slice(0, 5).map((tag) => (
            <span key={tag} className="ad-chip">{tag}</span>
          ))}
        </div>
      )}

      {rows.length === 0 ? (
        <p className="ad-preview-empty">录一段或导入音频，这里将按语种展示完整角色卡</p>
      ) : (
        <div className="ad-preview-groups tool-scroll">
          {grouped.map((group) => (
            <div key={group.lang || "__default__"} className="ad-preview-group">
              {(grouped.length > 1 || group.lang !== "") && (
                <div className="ad-preview-group-head">
                  <span className={`ad-lang-pill ${langPillClass(group.lang)}`}>{group.label}</span>
                  <span className="text-[10.5px] tabular-nums text-muted-foreground">{group.items.length} 段</span>
                </div>
              )}
              <div className="grid gap-0.5">
                {group.items.map((row) => (
                  <PreviewTone key={row.key} row={row} />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {missing > 0 && recorded.length > 0 && (
        <p className="ad-preview-note">另有 {missing} 段待录音频</p>
      )}
    </section>
  );
}

function PreviewTone({ row }: { row: PreviewRow }) {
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

  function toggle() {
    if (playing) {
      stop.current();
      return;
    }
    const el = new Audio(convertFileSrc(row.path));
    audio.current = el;
    claimAudio(stop.current);
    setPlaying(true);
    el.onended = () => stop.current();
    el.onerror = () => stop.current();
    void el.play().catch(() => stop.current());
  }

  return (
    <div className={`ad-preview-row ${row.primary ? "is-primary" : ""}`}>
      <button
        type="button"
        className={`ad-tone-btn ${playing ? "is-playing" : ""}`}
        aria-label={playing ? `停止试听「${row.tone}」` : `试听「${row.tone}」`}
        onClick={toggle}
      >
        {playing ? <Pause className="size-3" /> : <Play className="size-3" />}
      </button>
      <span className="ad-preview-tone" title={row.tone}>{row.tone}</span>
      {row.primary && <Star className="size-2.5 shrink-0 text-primary" aria-label="代表段" />}
      <span className="ad-preview-dur">
        {row.durationSec != null ? `${row.durationSec.toFixed(1)}s` : ""}
      </span>
      {row.origin === "new" && <span className="ad-chip ad-chip-primary">新增</span>}
      {row.origin === "replace" && <span className="ad-chip ad-chip-warn">覆盖</span>}
    </div>
  );
}
