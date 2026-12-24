import * as React from "react";
import { cn } from "@/lib/utils";

export interface SliderProps {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  /** 默认值：轨道上画出刻度，双击滑块回到这里 */
  origin?: number;
  /** 在右侧显示可直接输入的数值，值为小数位数 */
  digits?: number;
  disabled?: boolean;
  className?: string;
  title?: string;
  "aria-label": string;
}

/** 全站统一的滑块。底层仍是 range，键盘操作与读屏由浏览器负责，外观见 studio.css 的 .ui-slider */
export function Slider({ value, onChange, min = 0, max = 1, step = 0.01, origin, digits, disabled, className, title, ...aria }: SliderProps) {
  const label = aria["aria-label"];
  const safe = clamp(Number.isFinite(value) ? value : (origin ?? min), min, max);
  const ratio = (n: number) => (max > min ? (n - min) / (max - min) : 0);
  const style = { "--at": ratio(safe), "--origin": origin == null ? 0 : ratio(origin) } as React.CSSProperties;

  return (
    <div className={cn("ui-slider", disabled && "is-disabled", className)} style={style}>
      <span className="ui-slider-track">
        {origin != null && <i className={cn("ui-slider-origin", safe >= origin && "is-passed")} aria-hidden="true" />}
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={safe}
          disabled={disabled}
          aria-label={label}
          title={title ?? (origin != null ? `双击恢复默认值 ${origin.toFixed(digits ?? 2)}` : undefined)}
          onChange={(event) => onChange(Number(event.target.value))}
          onDoubleClick={() => origin != null && !disabled && onChange(origin)}
        />
      </span>
      {digits != null && (
        <SliderValue value={safe} digits={digits} min={min} max={max} disabled={disabled} label={`${label}数值`} onCommit={onChange} />
      )}
    </div>
  );
}

function SliderValue(props: { value: number; digits: number; min: number; max: number; disabled?: boolean; label: string; onCommit: (value: number) => void }) {
  const [text, setText] = React.useState<string | null>(null);
  const cancelled = React.useRef(false);

  function commit() {
    const parsed = parseSliderInput(text, props.min, props.max, props.digits);
    if (!cancelled.current && parsed != null && parsed !== props.value) props.onCommit(parsed);
    cancelled.current = false;
    setText(null);
  }

  return (
    <input
      className="ui-field ui-slider-value"
      inputMode="decimal"
      aria-label={props.label}
      disabled={props.disabled}
      value={text ?? props.value.toFixed(props.digits)}
      onFocus={(event) => event.target.select()}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        cancelled.current = event.key === "Escape";
        event.currentTarget.blur();
      }}
    />
  );
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}

/** 解析手动输入的数值：接受全角句号与逗号小数点，超界收回范围内；无效返回 null */
export function parseSliderInput(text: string | null, min: number, max: number, digits: number): number | null {
  const cleaned = (text ?? "").trim().replace(/[，,。．]/g, ".");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? Number(clamp(n, min, max).toFixed(digits)) : null;
}
