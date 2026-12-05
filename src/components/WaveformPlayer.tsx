import { emit } from "@tauri-apps/api/event";
import { Pause, Play } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { claimAudio, releaseAudio } from "@/lib/audioPlayback";
import { sampleWaveform } from "@/lib/audioWaveform";
import { formatDuration } from "@/lib/utils";

const WAVE_BARS = 80;

export function WaveformPlayer(props: {
  src?: string;
  title?: string;
  compact?: boolean;
  accent?: string;
  className?: string;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bars, setBars] = useState<number[]>([]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const stop = () => {
      if (!audio.paused) audio.pause();
    };
    const onTime = () => setPosition(audio.currentTime);
    const onMetadata = () => setDuration(Number.isFinite(audio.duration) ? audio.duration : 0);
    const onEnded = () => {
      releaseAudio(stop);
      setPlaying(false);
    };
    const onPause = () => {
      releaseAudio(stop);
      setPlaying(false);
    };
    const onPlay = () => {
      claimAudio(stop);
      setPlaying(true);
      void emit("audio-stop-others", { source: "main" }).catch(() => undefined);
    };
    audio.addEventListener("timeupdate", onTime);
    audio.addEventListener("loadedmetadata", onMetadata);
    audio.addEventListener("durationchange", onMetadata);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("play", onPlay);
    return () => {
      audio.removeEventListener("timeupdate", onTime);
      audio.removeEventListener("loadedmetadata", onMetadata);
      audio.removeEventListener("durationchange", onMetadata);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("play", onPlay);
      releaseAudio(stop);
    };
  }, [props.src]);

  useEffect(() => {
    if (!props.src) return;
    let cancelled = false;
    setBars([]);
    void (async () => {
      const response = await fetch(props.src!);
      if (!response.ok) throw new Error(`waveform request failed: ${response.status}`);
      const context = new AudioContext();
      try {
        const buffer = await context.decodeAudioData(await response.arrayBuffer());
        if (!cancelled) setBars(sampleWaveform(buffer.getChannelData(0), WAVE_BARS));
      } finally {
        await context.close().catch(() => undefined);
      }
    })().catch(() => {
      if (!cancelled) setBars(Array.from({ length: WAVE_BARS }, () => 0.12));
    });
    return () => { cancelled = true; };
  }, [props.src]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const ratio = window.devicePixelRatio || 1;
      const width = Math.max(1, canvas.clientWidth);
      const height = Math.max(1, canvas.clientHeight);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      const context = canvas.getContext("2d");
      if (!context) return;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      const values = bars.length ? bars : Array.from({ length: WAVE_BARS }, (_, index) => 0.12 + ((index * 13) % 5) * 0.025);
      const gap = props.compact ? 1 : 1.5;
      const barWidth = Math.max(1, (width - gap * (values.length - 1)) / values.length);
      const progress = duration > 0 ? position / duration : 0;
      values.forEach((level, index) => {
        const barHeight = Math.max(2, level * height * 0.88);
        context.fillStyle = (index + 0.5) / values.length <= progress ? (props.accent || "#ef3f8f") : "#d2d5da";
        context.beginPath();
        context.roundRect(index * (barWidth + gap), (height - barHeight) / 2, barWidth, barHeight, Math.min(1.5, barWidth / 2));
        context.fill();
      });
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [bars, duration, position, props.compact, props.accent]);

  const seek = useCallback((clientX: number) => {
    const canvas = canvasRef.current;
    const audio = audioRef.current;
    if (!canvas || !audio || duration <= 0) return;
    const rect = canvas.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    audio.currentTime = duration * fraction;
    setPosition(audio.currentTime);
  }, [duration]);

  const toggle = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) void audio.play();
    else audio.pause();
  }, []);

  if (!props.src) return <p className="text-[12px] text-muted-foreground">暂无可播放音频</p>;

  return (
    <div className={`ad-wave-player${props.compact ? " is-compact" : ""}${props.className ? ` ${props.className}` : ""}`}>
      <audio ref={audioRef} src={props.src} preload="metadata" />
      <button type="button" className="ad-wave-play" aria-label={playing ? "暂停" : "播放"} title={playing ? "暂停" : "播放"} onClick={toggle}>
        {playing ? <Pause /> : <Play />}
      </button>
      <div className="ad-wave-main">
        {props.title && <strong className="ad-wave-title" title={props.title}>{props.title}</strong>}
        <canvas
          ref={canvasRef}
          className="ad-wave-canvas"
          role="slider"
          tabIndex={0}
          aria-label="播放进度"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(position)}
          onPointerDown={(event) => {
            dragRef.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            seek(event.clientX);
          }}
          onPointerMove={(event) => { if (dragRef.current) seek(event.clientX); }}
          onPointerUp={(event) => {
            dragRef.current = false;
            event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onPointerCancel={() => { dragRef.current = false; }}
          onKeyDown={(event) => {
            const audio = audioRef.current;
            if (!audio) return;
            if (event.key === " " || event.code === "Space") {
              event.preventDefault();
              toggle();
            } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
              event.preventDefault();
              const direction = event.key === "ArrowLeft" ? -1 : 1;
              audio.currentTime = Math.max(0, Math.min(duration, audio.currentTime + direction * 5));
              setPosition(audio.currentTime);
            }
          }}
        />
      </div>
      <span className="ad-wave-time">{formatDuration(position * 1000)} / {formatDuration(duration * 1000)}</span>
    </div>
  );
}
