import { AudioLines, ChevronDown, Search, Target, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { FloatingPopover } from "./ui/floating-popover";
import { cn } from "@/lib/utils";

export interface ModelPickerOption {
  value: string;
  /** 主标题，如包的友好名 */
  title: string;
  /** 副标题，如家族名 · 量化规格 */
  subtitle: string;
  installed?: boolean;
  /** 速度参考评级 1-5 */
  speed?: number;
  /** 质量参考评级 1-5 */
  quality?: number;
  /** 厂商 logo（/model-logos/…），缺失时回落文字块 */
  logo?: string;
}

/** 厂商 logo 头像；无 logo 或加载失败时回落到统一的模型图标（选择器与模型管理页共用） */
export function ModelAvatar({ option, size = 8 }: { option: Pick<ModelPickerOption, "title" | "logo">; size?: number }) {
  const [failed, setFailed] = useState(false);
  const box = size === 9 ? "size-9" : "size-8";
  if (!option.logo || failed) {
    return (
      <span className={cn(box, "grid shrink-0 place-items-center rounded-[8px] bg-muted text-muted-foreground")}>
        <AudioLines className="size-4" aria-hidden="true" />
      </span>
    );
  }
  return (
    <img
      src={option.logo}
      alt=""
      className={cn(box, "shrink-0 rounded-[8px] bg-card object-cover shadow-[0_1px_2px_rgba(16,24,40,0.08)]")}
      onError={() => setFailed(true)}
      loading="lazy"
    />
  );
}

const RATING_HINT = "速度 / 质量为按参数规模与量化等级推导的相对参考（非实测），帮助快速比较模型";

function RatingBar({ value, active }: { value: number; active?: boolean }) {
  return (
    <span className="flex gap-[3px]" aria-hidden="true">
      {[1, 2, 3, 4, 5].map((i) => (
        <span
          key={i}
          className={cn("h-[5px] w-[9px] rounded-full", i <= value ? (active ? "bg-primary" : "bg-primary/60") : "bg-muted-foreground/20")}
        />
      ))}
    </span>
  );
}

export function RatingGroup({ option }: { option: Pick<ModelPickerOption, "speed" | "quality"> }) {
  if (option.speed == null && option.quality == null) return null;
  return (
    <span className="grid shrink-0 content-center justify-items-end gap-1 text-[10px] leading-none text-muted-foreground" title={RATING_HINT}>
      <span className="flex items-center gap-1">
        <Zap className="size-3 shrink-0" aria-hidden="true" />
        <RatingBar value={option.speed ?? 3} active />
      </span>
      <span className="flex items-center gap-1">
        <Target className="size-3 shrink-0" aria-hidden="true" />
        <RatingBar value={option.quality ?? 3} active />
      </span>
    </span>
  );
}

/**
 * 模型卡式选择器：触发器展示图标块 + 两行文字（名称粗体 + 规格/状态灰字），
 * 展开为带搜索的浮层。让模型选择看起来像「挑一张模型卡」而不是填表单。
 */
export function ModelPickerSelect(props: {
  value: string;
  options: ModelPickerOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  id?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef(new Map<number, HTMLButtonElement>());

  const selected = useMemo(
    () => props.options.find((o) => o.value === props.value),
    [props.options, props.value],
  );

  const keyword = query.trim().toLowerCase();
  const options = useMemo(
    () =>
      keyword
        ? props.options.filter((o) => `${o.title} ${o.subtitle}`.toLowerCase().includes(keyword))
        : props.options,
    [props.options, keyword],
  );

  useEffect(() => {
    if (open) rowRefs.current.get(highlight)?.scrollIntoView({ block: "nearest" });
  }, [highlight, open]);

  function close() {
    setOpen(false);
    setQuery("");
  }

  function select(value: string) {
    props.onChange(value);
    close();
  }

  return (
    <div ref={rootRef} className={cn("relative", props.className)}>
      <button
        type="button"
        id={props.id}
        disabled={props.disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        className={cn(
          "flex min-h-[46px] w-full items-center gap-2.5 rounded-[10px] bg-muted px-2.5 py-1.5 text-left outline-none transition-colors",
          "hover:bg-[#e8ecf1] focus-visible:bg-[#e8ecf1] focus-visible:shadow-[0_0_0_1px_var(--color-primary)] disabled:opacity-50",
        )}
      >
        {selected ? (
          <ModelAvatar option={selected} />
        ) : (
          <span className="grid size-8 shrink-0 place-items-center rounded-[8px] bg-card text-muted-foreground shadow-[0_1px_2px_rgba(16,24,40,0.08)]">
            <AudioLines className="size-4" aria-hidden="true" />
          </span>
        )}
        {selected ? (
          <span className="grid min-w-0 flex-1 gap-0.5">
            <span className="truncate text-[13px] font-medium leading-tight text-foreground">{selected.title}</span>
            <span className="flex min-w-0 items-center gap-2 leading-tight">
              <span className="truncate text-[11px] text-muted-foreground">
                {selected.subtitle}
                {selected.installed === false ? " · 未安装" : ""}
              </span>
            </span>
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">{props.placeholder ?? "选择模型"}</span>
        )}
        <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden="true" />
      </button>

      <FloatingPopover open={open} anchor={rootRef.current} onClose={close}>
          <div className="border-b border-border p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <input
                ref={inputRef}
                autoFocus
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setHighlight(0);
                }}
                placeholder="搜索模型…"
                aria-label="搜索模型"
                className="h-8 w-full rounded-[8px] border border-input bg-surface pl-8 pr-2 text-[13px] outline-none placeholder:text-muted-foreground focus:border-primary"
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    setHighlight((h) => Math.max(0, Math.min(options.length - 1, e.key === "ArrowDown" ? h + 1 : h - 1)));
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    if (options[highlight]) select(options[highlight].value);
                  } else if (e.key === "Escape") {
                    if (query) setQuery("");
                    else close();
                  }
                }}
              />
            </div>
          </div>
          <div className="tool-scroll min-h-0 flex-1 p-1.5">
            {options.length === 0 ? (
              <p className="px-2 py-4 text-center text-[12px] text-muted-foreground">无匹配模型</p>
            ) : (
              options.map((option, index) => {
                const active = option.value === props.value;
                return (
                  <button
                    key={option.value}
                    ref={(node) => {
                      if (node) rowRefs.current.set(index, node);
                      else rowRefs.current.delete(index);
                    }}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={cn(
                      "relative flex w-full items-center gap-2.5 rounded-[9px] border-0 px-2 py-2 text-left outline-none transition-colors",
                      active ? "bg-[#e8f0fe]" : index === highlight ? "bg-muted/70" : "bg-transparent",
                    )}
                    onPointerEnter={() => setHighlight(index)}
                    onClick={() => select(option.value)}
                  >
                    {/* 选中态只靠底色 + 左侧细条表达，不占用行首空间 */}
                    {active && (
                      <span
                        className="pointer-events-none absolute inset-y-[6px] left-[2px] w-[3px] rounded-full bg-primary"
                        aria-hidden="true"
                      />
                    )}
                    <ModelAvatar option={option} />
                    <span className="grid min-w-0 flex-1 gap-1">
                      <span className={cn("truncate text-[13px] leading-tight", active ? "font-semibold text-primary" : "font-medium text-foreground")}>
                        {option.title}
                      </span>
                      <span className="flex min-w-0 items-center gap-1.5 leading-tight">
                        {option.installed !== undefined && (
                          <span
                            className={cn(
                              "shrink-0 rounded-full px-1.5 py-px text-[10px] font-medium leading-[14px]",
                              option.installed ? "bg-[#ecfdf3] text-success" : "bg-muted text-muted-foreground",
                            )}
                          >
                            {option.installed ? "已安装" : "未安装"}
                          </span>
                        )}
                        <span className="truncate text-[11px] text-muted-foreground">{option.subtitle}</span>
                      </span>
                    </span>
                    {/* 速度/质量指标在右侧竖排展示 */}
                    <RatingGroup option={option} />
                  </button>
                );
              })
            )}
          </div>
      </FloatingPopover>
    </div>
  );
}
