import { useCallback, useEffect, useRef } from "react";
import { useResolvedTheme } from "@/lib/theme";
import type { Tone } from "@/lib/kinds";

const PLACEHOLDER = Array.from({ length: 64 }, (_, index) => 0.1 + ((index * 13) % 7) * 0.02);

/** 把任意数量的采样归并成 count 根柱子，窄处自动变疏，柱宽始终清晰。 */
export function resampleBars(values: number[], count: number) {
  if (count <= 0 || !values.length) return [];
  if (count >= values.length) return values;
  return Array.from({ length: count }, (_, index) => {
    const start = Math.floor((index * values.length) / count);
    const end = Math.max(start + 1, Math.floor(((index + 1) * values.length) / count));
    return Math.max(...values.slice(start, end));
  });
}

export function WaveCanvas(props: {
  bars: number[];
  /** 0–1 */
  progress: number;
  tone: Tone;
  duration: number;
  position: number;
  className?: string;
  label?: string;
  onSeek: (seconds: number) => void;
  onToggle: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragging = useRef(false);
  const theme = useResolvedTheme();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const ratio = window.devicePixelRatio || 1;
      const width = Math.max(1, canvas.clientWidth);
      const height = Math.max(1, canvas.clientHeight);
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      // 重设尺寸会清空并重新分配缓冲，只在真的变化时做
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      const context = canvas.getContext("2d");
      if (!context) return;
      const style = getComputedStyle(document.documentElement);
      const played = style.getPropertyValue(`--${props.tone}`).trim() || "#2456e6";
      const idle = style.getPropertyValue("--wave-idle").trim() || "#c6ccd6";
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      const barWidth = 2;
      const gap = 1.5;
      const values = resampleBars(props.bars.length ? props.bars : PLACEHOLDER, Math.floor((width + gap) / (barWidth + gap)));
      const step = (width + gap) / values.length;
      const paint = (color: string) => {
        context.fillStyle = color;
        context.beginPath();
        values.forEach((level, index) => {
          const barHeight = Math.max(2, level * height * 0.94);
          context.roundRect(index * step, (height - barHeight) / 2, step - gap, barHeight, 1);
        });
        context.fill();
      };
      paint(idle);
      if (props.progress > 0) {
        // 用裁剪做分界，进度可以停在一根柱子中间，走起来是连续的
        context.save();
        context.beginPath();
        context.rect(0, 0, width * Math.min(1, props.progress), height);
        context.clip();
        context.clearRect(0, 0, width, height);
        paint(played);
        context.restore();
      }
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [props.bars, props.progress, props.tone, theme]);

  const { duration, onSeek } = props;
  const seekTo = useCallback(
    (clientX: number) => {
      const canvas = canvasRef.current;
      if (!canvas || duration <= 0) return;
      const rect = canvas.getBoundingClientRect();
      onSeek(duration * Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width))));
    },
    [duration, onSeek],
  );

  return (
    <canvas
      ref={canvasRef}
      className={`ad-wave-canvas ${props.className ?? ""}`}
      role="slider"
      tabIndex={0}
      aria-label={props.label ?? "播放进度"}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(props.position)}
      onPointerDown={(event) => {
        // 右键留给菜单，中键留给系统；只有左键（或触摸）拖动进度
        if (event.button !== 0) return;
        dragging.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        seekTo(event.clientX);
      }}
      onPointerMove={(event) => {
        if (dragging.current) seekTo(event.clientX);
      }}
      onPointerUp={() => {
        dragging.current = false;
      }}
      onPointerCancel={() => {
        dragging.current = false;
      }}
      onKeyDown={(event) => {
        if (event.key === " " || event.code === "Space") {
          event.preventDefault();
          props.onToggle();
        } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          const direction = event.key === "ArrowLeft" ? -1 : 1;
          onSeek(Math.max(0, Math.min(duration, props.position + direction * 5)));
        }
      }}
    />
  );
}
