import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, Search } from "lucide-react";
import * as React from "react";
import { FloatingPopover } from "./floating-popover";
import { cn } from "@/lib/utils";

// 普通下拉与可搜索下拉共用这些尺寸和 studio.css 里的 .ui-option，两种外观必须一致
const OPTIONS_GAP = 4;
const OPTIONS_MAX_HEIGHT = 360;
const OPTIONS_PANEL = "overflow-hidden rounded-[10px] border border-border bg-raised";

export const Select = SelectPrimitive.Root;
export const SelectGroup = SelectPrimitive.Group;
export const SelectValue = SelectPrimitive.Value;

export const SelectTrigger = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Trigger
    ref={ref}
    className={cn(
      "ui-field group flex min-h-[34px] w-full items-center justify-between gap-2 rounded-[8px] border border-input bg-card px-2.5 py-[6px] text-[13px] text-left text-foreground hover:bg-card disabled:opacity-50 data-[placeholder]:text-muted-foreground",
      className,
    )}
    {...props}
  >
    {children}
    <SelectPrimitive.Icon asChild>
      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
));
SelectTrigger.displayName = SelectPrimitive.Trigger.displayName;

export const SelectContent = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = "popper", ...props }, ref) => (
  <SelectPrimitive.Portal>
    <SelectPrimitive.Content
      ref={ref}
      position={position}
      collisionPadding={8}
      sideOffset={OPTIONS_GAP}
      style={{ maxHeight: `min(${OPTIONS_MAX_HEIGHT}px, var(--radix-select-content-available-height))` }}
      className={cn("z-[80] flex min-w-[var(--radix-select-trigger-width)] flex-col text-foreground shadow-lg", OPTIONS_PANEL, className)}
      {...props}
    >
      <SelectPrimitive.Viewport className="tool-scroll min-h-0 flex-1 p-1">
        {children}
      </SelectPrimitive.Viewport>
    </SelectPrimitive.Content>
  </SelectPrimitive.Portal>
));
SelectContent.displayName = SelectPrimitive.Content.displayName;

export interface SelectBadge {
  label: string;
  tone?: "success" | "muted";
}

/** 安装状态等小标签。底色半透明，叠在悬停、选中的行上也分得清 */
export function OptionBadge({ badge }: { badge: SelectBadge }) {
  return <span className={cn("ui-tag", badge.tone === "success" && "is-success")}>{badge.label}</span>;
}

function OptionExtras({ item }: { item: Pick<SelectOption, "badge" | "meta"> }) {
  return (
    <>
      {item.meta && <span className="ui-option-meta">{item.meta}</span>}
      {item.badge && <OptionBadge badge={item.badge} />}
    </>
  );
}

export const SelectItem = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item> & Pick<SelectOption, "badge" | "description" | "meta">
>(({ className, children, badge, description, meta, ...props }, ref) => (
  <SelectPrimitive.Item ref={ref} className={cn("ui-option", className)} {...props}>
    <span className="ui-option-copy">
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      {description && <em>{description}</em>}
    </span>
    <OptionExtras item={{ badge, meta }} />
    <SelectPrimitive.ItemIndicator className="ui-option-check"><Check /></SelectPrimitive.ItemIndicator>
  </SelectPrimitive.Item>
));
SelectItem.displayName = SelectPrimitive.Item.displayName;

const EMPTY = "__empty__";

export interface SelectOption {
  value: string;
  label: string;
  badge?: SelectBadge;
  /** 副行描述（灰色小字），呈现富选项时使用 */
  description?: string;
  /** 行右侧的元信息（如大小） */
  meta?: string;
}

interface AppSelectProps {
  value: string;
  onValueChange: (value: string) => void;
  items: SelectOption[];
  placeholder?: string;
  allowEmpty?: boolean;
  emptyLabel?: string;
  disabled?: boolean;
  className?: string;
  id?: string;
  searchable?: boolean;
}

export function AppSelect(props: AppSelectProps) {
  const value = props.value || (props.allowEmpty ? EMPTY : props.items[0]?.value || EMPTY);
  const searchable = props.searchable ?? props.items.length >= 10;
  if (searchable) {
    return <SearchableSelect {...props} value={value} />;
  }
  const selected = props.items.find((item) => item.value === value);
  return (
    <Select value={value} onValueChange={(next) => props.onValueChange(next === EMPTY ? "" : next)} disabled={props.disabled}>
      <SelectTrigger id={props.id} className={cn("min-w-0 [&>span:first-child]:min-w-0 [&>span:first-child]:truncate", props.className)} aria-label={props.placeholder}>
        <SelectValue placeholder={props.placeholder} />
        {selected?.badge && <span className="ml-auto flex shrink-0"><OptionBadge badge={selected.badge} /></span>}
      </SelectTrigger>
      <SelectContent>
        {props.allowEmpty && <SelectItem value={EMPTY}>{props.emptyLabel ?? "不使用"}</SelectItem>}
        {props.items
          .filter((item) => item.value)
          .map((item) => (
            <SelectItem key={item.value} value={item.value} textValue={item.label} badge={item.badge} description={item.description} meta={item.meta}>
              {item.label}
            </SelectItem>
          ))}
      </SelectContent>
    </Select>
  );
}

/** 可搜索下拉：输入框即下拉框，直接输入过滤，无需先展开 */
function SearchableSelect(props: AppSelectProps & { value: string }) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [highlight, setHighlight] = React.useState(0);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const rowRefs = React.useRef(new Map<number, HTMLButtonElement>());

  const selected = props.items.find((item) => item.value === props.value);
  // 展开后输入框用来打字，标签只在收起时显示，和普通下拉一致
  const closedBadge = open ? undefined : selected?.badge;
  const keyword = query.trim().toLowerCase();

  const options: SelectOption[] = React.useMemo(() => {
    const base = props.items.filter((item) => item.value);
    const list = keyword
      ? base.filter((item) =>
          `${item.label} ${item.description ?? ""} ${item.meta ?? ""}`.toLowerCase().includes(keyword),
        )
      : base;
    return props.allowEmpty
      ? [{ value: EMPTY, label: props.emptyLabel ?? "不使用" }, ...list]
      : list;
  }, [props.items, props.allowEmpty, props.emptyLabel, keyword]);

  React.useEffect(() => {
    if (open) rowRefs.current.get(highlight)?.scrollIntoView({ block: "nearest" });
  }, [highlight, open]);

  function close() {
    setOpen(false);
    setQuery("");
  }

  function select(value: string) {
    props.onValueChange(value === EMPTY ? "" : value);
    close();
    inputRef.current?.blur();
  }

  return (
    <div ref={rootRef} className={cn("relative", props.className)}>
      <div className="relative">
        {open && <Search className="pointer-events-none absolute left-[10px] top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />}
        <input
          id={props.id}
          ref={inputRef}
          role="combobox"
          aria-expanded={open}
          aria-label={props.placeholder}
          disabled={props.disabled}
          className={cn(
            "ui-field flex min-h-[34px] w-full items-center truncate rounded-[8px] border border-input bg-card px-2.5 py-[6px] text-left text-[13px] text-foreground placeholder:text-muted-foreground hover:bg-card disabled:opacity-50",
            open ? "pl-[31px] pr-8" : closedBadge ? "cursor-pointer pr-[88px]" : "cursor-pointer pr-8",
          )}
          value={open ? query : (selected?.label ?? "")}
          placeholder={open ? "输入关键词过滤…" : (props.placeholder ?? "点击选择")}
          onFocus={() => {
            setOpen(true);
            setQuery("");
            const index = options.findIndex((item) => item.value === props.value);
            setHighlight(index >= 0 ? index : 0);
          }}
          onChange={(e) => {
            setOpen(true);
            setQuery(e.target.value);
            setHighlight(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (!open) setOpen(true);
              setHighlight((h) => {
                const next = e.key === "ArrowDown" ? h + 1 : h - 1;
                return Math.max(0, Math.min(options.length - 1, next));
              });
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (open && options[highlight]) select(options[highlight].value);
              else setOpen(true);
            } else if (e.key === "Escape") {
              if (query) setQuery("");
              else {
                close();
                inputRef.current?.blur();
              }
            } else if (e.key === "Tab") {
              close();
            }
          }}
        />
        {closedBadge && <span className="pointer-events-none absolute right-8 top-1/2 flex -translate-y-1/2"><OptionBadge badge={closedBadge} /></span>}
        <button
          type="button"
          tabIndex={-1}
          aria-label="展开选项"
          className="absolute right-[5px] top-1/2 flex size-6 -translate-y-1/2 items-center justify-center text-muted-foreground"
          onClick={() => {
            if (open) close();
            else inputRef.current?.focus();
          }}
        >
          <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </button>
      </div>
      <FloatingPopover open={open} anchor={rootRef.current} onClose={close} gap={OPTIONS_GAP} maxHeight={OPTIONS_MAX_HEIGHT} className={OPTIONS_PANEL}>
        <div className="tool-scroll min-h-0 flex-1 py-1 pl-1 [scrollbar-gutter:stable]" role="listbox" aria-label={props.placeholder}>
          {options.length === 0 ? (
            <p className="px-2 py-3 text-center text-[12px] text-muted-foreground">无匹配项</p>
          ) : (
            options.map((item, index) => {
              const checked = item.value === props.value;
              return (
                <button
                  key={item.value}
                  ref={(node) => {
                    if (node) rowRefs.current.set(index, node);
                    else rowRefs.current.delete(index);
                  }}
                  type="button"
                  role="option"
                  aria-selected={checked}
                  className="ui-option"
                  data-state={checked ? "checked" : "unchecked"}
                  data-highlighted={index === highlight ? "" : undefined}
                  onPointerEnter={() => setHighlight(index)}
                  onClick={() => select(item.value)}
                >
                  <span className="ui-option-copy">
                    <span>{item.label}</span>
                    {item.description && <em>{item.description}</em>}
                  </span>
                  <OptionExtras item={item} />
                  {checked && <span className="ui-option-check"><Check /></span>}
                </button>
              );
            })
          )}
        </div>
      </FloatingPopover>
    </div>
  );
}
