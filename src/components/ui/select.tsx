import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, Search } from "lucide-react";
import * as React from "react";
import { FloatingPopover } from "./floating-popover";
import { cn } from "@/lib/utils";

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
      "flex min-h-[34px] w-full items-center justify-between gap-2 rounded-[6px] border border-input bg-card px-[9px] py-[7px] text-left text-foreground outline-none hover:bg-card focus-visible:border-primary disabled:opacity-50 data-[placeholder]:text-muted-foreground",
      className,
    )}
    {...props}
  >
    {children}
    <SelectPrimitive.Icon asChild>
      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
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
      sideOffset={4}
      className={cn(
        "z-[80] max-h-[min(320px,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-[8px] border border-border bg-card text-foreground shadow-md",
        position === "popper" && "translate-y-1",
        className,
      )}
      {...props}
    >
      <SelectPrimitive.Viewport className="tool-scroll max-h-[min(320px,var(--radix-select-content-available-height))] p-1">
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

function OptionBadge({ badge }: { badge: SelectBadge }) {
  return <span className={cn("ml-auto inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] leading-4",
    badge.tone === "success" ? "bg-[#ecfdf3] text-success" : "bg-muted text-muted-foreground")}>
    {badge.tone === "success" && <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />}
    {badge.label}
  </span>;
}

export const SelectItem = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item> & { badge?: SelectBadge }
>(({ className, children, badge, ...props }, ref) => (
  <SelectPrimitive.Item
    ref={ref}
    className={cn(
      "relative flex min-h-[32px] cursor-default select-none items-center gap-3 rounded-[6px] py-1 pl-2 pr-8 outline-none focus:bg-accent focus:text-accent-foreground data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
      className,
    )}
    {...props}
  >
    <SelectPrimitive.ItemText className="min-w-0 flex-1 truncate">{children}</SelectPrimitive.ItemText>
    {badge && <OptionBadge badge={badge} />}
    <SelectPrimitive.ItemIndicator className="absolute right-2 flex size-4 items-center justify-center">
      <Check className="size-3.5" />
    </SelectPrimitive.ItemIndicator>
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
        {selected?.badge && <OptionBadge badge={selected.badge} />}
      </SelectTrigger>
      <SelectContent>
        {props.allowEmpty && <SelectItem value={EMPTY}>{props.emptyLabel ?? "不使用"}</SelectItem>}
        {props.items
          .filter((item) => item.value)
          .map((item) => (
            <SelectItem key={item.value} value={item.value} textValue={item.label} badge={item.badge}>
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
        <Search className="pointer-events-none absolute left-[9px] top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          id={props.id}
          ref={inputRef}
          role="combobox"
          aria-expanded={open}
          aria-label={props.placeholder}
          disabled={props.disabled}
          className="flex min-h-[34px] w-full items-center rounded-[6px] border border-input bg-card pl-[26px] pr-7 text-left text-foreground outline-none placeholder:text-muted-foreground hover:bg-card focus:border-primary disabled:opacity-50"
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
        <button
          type="button"
          tabIndex={-1}
          aria-label="展开选项"
          className="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-soft"
          onClick={() => {
            if (open) close();
            else inputRef.current?.focus();
          }}
        >
          <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </button>
      </div>
      <FloatingPopover open={open} anchor={rootRef.current} onClose={close} gap={4}>
          <div className="tool-scroll min-h-0 flex-1 p-1">
            {options.length === 0 ? (
              <p className="px-2 py-3 text-center text-[12px] text-muted-foreground">无匹配项</p>
            ) : (
              options.map((item, index) => (
                <button
                  key={item.value}
                  ref={(node) => {
                    if (node) rowRefs.current.set(index, node);
                    else rowRefs.current.delete(index);
                  }}
                  type="button"
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-[6px] border-0 bg-transparent px-2 py-1.5 text-left text-foreground outline-none",
                    item.description ? "min-h-[42px] items-center" : "min-h-[32px]",
                    index === highlight && "bg-accent",
                    item.value === props.value && "text-primary",
                  )}
                  onPointerEnter={() => setHighlight(index)}
                  onClick={() => select(item.value)}
                >
                  {item.description ? (
                    <>
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          item.badge?.tone === "success" ? "bg-success shadow-[0_0_0_2.5px_rgba(23,163,110,0.15)]" : "bg-[#c4ccd8]",
                        )}
                        aria-hidden="true"
                      />
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <span className={cn("truncate text-[13px] leading-snug", item.value === props.value && "font-medium")}>
                          {item.label}
                        </span>
                        <span className="truncate text-[11px] leading-snug text-muted-foreground">{item.description}</span>
                      </span>
                      {item.meta && (
                        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{item.meta}</span>
                      )}
                    </>
                  ) : (
                    <>
                      <span className={cn("min-w-0 flex-1 truncate text-[13px]", item.value === props.value && "font-medium")}>
                        {item.label}
                      </span>
                      {item.badge && <OptionBadge badge={item.badge} />}
                    </>
                  )}
                  {item.value === props.value && <Check className="size-3.5 shrink-0" />}
                </button>
              ))
            )}
          </div>
      </FloatingPopover>
    </div>
  );
}
