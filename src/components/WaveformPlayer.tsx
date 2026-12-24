import { Pause, Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { WaveCanvas } from "@/components/WaveCanvas";
import type { Tone } from "@/lib/kinds";
import { player, usePlayer, type PlayerTrack } from "@/lib/player";
import { formatDuration } from "@/lib/utils";
import { cachedWave, loadWave, type WaveData } from "@/lib/waveCache";

const FLAT: WaveData = { bars: Array.from({ length: 64 }, () => 0.12), duration: 0 };

function nameFromSrc(src: string) {
  try {
    return decodeURIComponent(src).split(/[\\/]/).pop() || "音频";
  } catch {
    return "音频";
  }
}

/** 进入视口才去解码波形；长历史列表不会一打开就解几十段音频。 */
export function useWave(src: string | undefined, target: React.RefObject<HTMLElement | null>) {
  const [wave, setWave] = useState<WaveData | undefined>(() => (src ? cachedWave(src) : undefined));
  useEffect(() => {
    if (!src) return;
    const hit = cachedWave(src);
    setWave(hit);
    const node = target.current;
    if (hit || !node) return;
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void loadWave(src).then(
        (data) => active && setWave(data),
        () => active && setWave(FLAT),
      );
    }, { rootMargin: "120px" });
    observer.observe(node);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [src, target]);
  return wave;
}

/**
 * 波形播放条：全局播放器的一个视图。
 * 自己不持有 <audio>，所以卸载（切页、折叠列表）不会打断正在播的声音。
 */
export function WaveformPlayer(props: {
  src?: string;
  /** 显示在波形上方，同时作为底部走带条的曲名 */
  title?: string;
  /** 不想在卡片里重复显示标题时，只给走带条用 */
  trackTitle?: string;
  kind?: PlayerTrack["kind"];
  path?: string;
  compact?: boolean;
  tone?: Tone;
  className?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { src } = props;
  const wave = useWave(src, rootRef);
  const current = usePlayer((state) => state.track?.src === src);
  const playing = usePlayer((state) => state.playing && state.track?.src === src);
  // 非当前音轨固定返回 0，这样播放时只有正在播的那一条会逐帧重渲染
  const position = usePlayer((state) => (state.track?.src === src ? state.position : 0));
  const liveDuration = usePlayer((state) => (state.track?.src === src ? state.duration : 0));
  const duration = liveDuration || wave?.duration || 0;
  const tone = props.tone ?? "music";

  const track = useMemo<PlayerTrack | null>(
    () => (src ? { src, title: props.trackTitle || props.title || nameFromSrc(src), kind: props.kind, path: props.path } : null),
    [src, props.trackTitle, props.title, props.kind, props.path],
  );

  if (!track) return <p className="text-[12px] text-muted-foreground">暂无可播放音频</p>;

  return (
    <div
      ref={rootRef}
      data-track-path={props.path}
      className={`ad-wave-player${props.compact ? " is-compact" : ""}${current ? " is-current" : ""}${props.className ? ` ${props.className}` : ""}`}
      style={{ "--tone": `var(--${tone})` } as React.CSSProperties}
    >
      <button
        type="button"
        className="ad-wave-play"
        aria-label={playing ? "暂停" : "播放"}
        title={playing ? "暂停" : "播放"}
        onClick={() => player.toggle(track)}
      >
        {playing ? <Pause /> : <Play />}
      </button>
      <div className="ad-wave-main">
        {props.title && <strong className="ad-wave-title" title={props.title}>{props.title}</strong>}
        <WaveCanvas
          bars={wave?.bars ?? []}
          progress={duration > 0 ? position / duration : 0}
          tone={tone}
          duration={duration}
          position={position}
          onSeek={(seconds) => (current ? player.seek(seconds) : player.play(track, seconds))}
          onToggle={() => player.toggle(track)}
        />
      </div>
      <span className="ad-wave-time">
        {current ? `${formatDuration(position * 1000)} / ` : ""}{duration ? formatDuration(duration * 1000) : "–:––"}
      </span>
    </div>
  );
}
