import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, Search } from "lucide-react";
import * as React from "react";
import { FloatingPopover } from "./floating-popover";
import { cn } from "@/lib/utils";

// 普通下拉与可搜索下拉共用这些尺寸和 studio.css 里的 .ui-option，两种外观必须一致
const OPTIONS_GAP = 4;
const OPTIONS_MAX_HEIGHT = 360;
const OPTIONS_PANEL = "overflow-hidden rounded-[10px] border border-border bg-raised";

const TRIGGER = "ui-field group flex min-h-[34px] w-full items-center justify-between gap-2 rounded-[8px] border border-input bg-card px-2.5 py-[6px] text-[13px] text-left text-foreground hover:bg-card disabled:opacity-50 data-[placeholder]:text-muted-foreground";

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
      TRIGGER,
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

/** 弹层按最长的一项定宽：触发框可以很窄，名字仍要看得全。按全部选项算，过滤时宽度不会跳动。 */
export function optionsWidth(items: readonly Pick<SelectOption, "label" | "badge" | "meta">[]): number {
  const text = (value = "") => [...value].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x2e7f ? 13.5 : 7.6), 0);
  const widest = Math.max(0, ...items.map((item) => text(item.label) + (item.meta ? text(item.meta) + 10 : 0) + (item.badge ? 62 : 0)));
  return Math.round(Math.min(440, Math.max(240, widest + 64)));
}

/** 选项多时的下拉：触发框与普通下拉相同，弹层顶部多一个搜索框，展开即可打字过滤 */
function SearchableSelect(props: AppSelectProps & { value: string }) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [highlight, setHighlight] = React.useState(0);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const rowRefs = React.useRef(new Map<number, HTMLButtonElement>());
  const listId = React.useId();

  const selected = props.items.find((item) => item.value === props.value);
  const label = selected?.label ?? (props.allowEmpty ? props.emptyLabel ?? "不使用" : undefined);
  const width = React.useMemo(() => optionsWidth(props.items), [props.items]);
  const keyword = query.trim().toLowerCase();

  const options: SelectOption[] = React.useMemo(() => {
    const base = props.items.filter((item) => item.value);
    const list = keyword
      ? base.filter((item) =>
          `${item.label} ${item.description ?? ""} ${item.meta ?? ""}`.toLowerCase().includes(keyword),
        )
      : base;
    return props.allowEmpty && !keyword
      ? [{ value: EMPTY, label: props.emptyLabel ?? "不使用" }, ...list]
      : list;
  }, [props.items, props.allowEmpty, props.emptyLabel, keyword]);

  React.useEffect(() => {
    if (open) rowRefs.current.get(highlight)?.scrollIntoView({ block: "nearest" });
  }, [highlight, open]);

  function show() {
    setQuery("");
    setHighlight(Math.max(0, props.items.filter((item) => item.value).findIndex((item) => item.value === props.value) + (props.allowEmpty ? 1 : 0)));
    setOpen(true);
  }

  const close = React.useCallback(() => {
    setOpen(false);
    setQuery("");
  }, []);

  function select(value: string) {
    props.onValueChange(value === EMPTY ? "" : value);
    close();
    triggerRef.current?.focus();
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        id={props.id}
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-haspopup="listbox"
        aria-label={props.placeholder}
        disabled={props.disabled}
        data-state={open ? "open" : "closed"}
        data-placeholder={label ? undefined : ""}
        className={cn(TRIGGER, "min-w-0", props.className)}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (open || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
          event.preventDefault();
          show();
        }}
      >
        <span className="min-w-0 truncate">{label ?? props.placeholder ?? "点击选择"}</span>
        {selected?.badge && <span className="ml-auto flex shrink-0"><OptionBadge badge={selected.badge} /></span>}
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
      </button>
      <FloatingPopover open={open} anchor={triggerRef.current} onClose={close} width={width} gap={OPTIONS_GAP} maxHeight={OPTIONS_MAX_HEIGHT} className={OPTIONS_PANEL}>
        <label className="ui-option-search">
          <Search aria-hidden="true" />
          <input
            autoFocus
            className="ad-bare-input"
            value={query}
            placeholder="搜索"
            aria-label="搜索选项"
            aria-controls={listId}
            onChange={(event) => {
              setQuery(event.target.value);
              setHighlight(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setHighlight((h) => Math.max(0, Math.min(options.length - 1, event.key === "ArrowDown" ? h + 1 : h - 1)));
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (options[highlight]) select(options[highlight].value);
              } else if (event.key === "Tab") {
                event.preventDefault();
                close();
                triggerRef.current?.focus();
              }
            }}
          />
        </label>
        <div id={listId} className="tool-scroll min-h-0 flex-1 py-1 pl-1 [scrollbar-gutter:stable]" role="listbox" aria-label={props.placeholder}>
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
                  tabIndex={-1}
                  aria-selected={checked}
                  className="ui-option"
                  title={item.label}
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
    </>
  );
}
