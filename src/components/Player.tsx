import { Pause, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/lib/utils";

export function Player({ src, compact }: { src?: string; compact?: boolean }) {
  const ref = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onTime = () => setPos(el.currentTime * 1000);
    const onMeta = () => setDur(el.duration * 1000);
    const onEnd = () => setPlaying(false);
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("ended", onEnd);
    return () => {
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("ended", onEnd);
    };
  }, [src]);

  if (!src) return <p className="text-[12px] text-muted-foreground">暂无可播放结果</p>;

  return (
    <div
      className={`ad-player${compact ? " is-compact" : ""}`}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key !== " " && e.code !== "Space") return;
        const target = e.target as HTMLElement;
        if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
        e.preventDefault();
        const el = ref.current;
        if (!el) return;
        if (playing) {
          el.pause();
          setPlaying(false);
        } else {
          void el.play();
          setPlaying(true);
        }
      }}
    >
      <audio ref={ref} src={src} />
      <Button
        size={compact ? "sm" : "icon"}
        variant="outline"
        aria-label={playing ? "暂停" : "播放"}
        onClick={() => {
          const el = ref.current;
          if (!el) return;
          if (playing) {
            el.pause();
            setPlaying(false);
          } else {
            void el.play();
            setPlaying(true);
          }
        }}
      >
        {playing ? <Pause /> : <Play />}
      </Button>
      <input
        type="range"
        min={0}
        max={Math.max(dur, 1)}
        value={Math.min(pos, Math.max(dur, 1))}
        aria-label="播放进度"
        onChange={(event) => {
          const next = Number(event.target.value);
          if (ref.current) ref.current.currentTime = next / 1000;
          setPos(next);
        }}
      />
      <span className="text-[12px] text-muted-foreground">
        {formatDuration(pos)} / {formatDuration(dur)}
      </span>
    </div>
  );
}
