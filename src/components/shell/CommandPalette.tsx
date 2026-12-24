import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Search, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { searchCommands } from "@/lib/commandMatch";

export interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  shortcut?: string;
  icon: LucideIcon;
  tone?: string;
  run: () => void;
}

export function CommandPalette(props: { open: boolean; onClose: () => void; commands: Command[] }) {
  return (
    <DialogPrimitive.Root open={props.open} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="sd-palette-overlay" />
        <DialogPrimitive.Content className="sd-palette" aria-describedby={undefined}>
          <DialogPrimitive.Title className="sr-only">搜索与命令</DialogPrimitive.Title>
          <PaletteBody commands={props.commands} onClose={props.onClose} />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function PaletteBody({ commands, onClose }: { commands: Command[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const found = useMemo(() => {
    // 没输入时只给导航和操作，作品、音色等长列表等搜索了再出现
    const pool = query.trim() ? commands : commands.filter((item) => !["作品", "音色", "设置"].includes(item.group));
    const hits = searchCommands(pool, query);
    // 按最佳命中排组，同组放一起，避免分组标题来回重复
    const groups = [...new Set(hits.map((item) => item.group))];
    return groups.flatMap((group) => hits.filter((item) => item.group === group));
  }, [commands, query]);
  const current = Math.min(index, Math.max(0, found.length - 1));

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);

  function run(command: Command | undefined) {
    if (!command) return;
    onClose();
    command.run();
  }

  return (
    <>
      <div className="sd-palette-input">
        <Search aria-hidden="true" />
        <input
          autoFocus
          className="ad-bare-input"
          role="combobox"
          aria-expanded="true"
          aria-controls="sd-palette-list"
          aria-activedescendant={found.length ? `sd-cmd-${current}` : undefined}
          aria-label="搜索页面、操作、作品与音色"
          placeholder="搜索页面、操作、作品与音色"
          value={query}
          onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown") { event.preventDefault(); setIndex(found.length ? (current + 1) % found.length : 0); }
            else if (event.key === "ArrowUp") { event.preventDefault(); setIndex(found.length ? (current - 1 + found.length) % found.length : 0); }
            else if (event.key === "Enter") { event.preventDefault(); run(found[current]); }
          }}
        />
        <kbd>Esc</kbd>
      </div>
      <div ref={listRef} id="sd-palette-list" className="tool-scroll sd-palette-list" role="listbox" aria-label="搜索结果">
        {!found.length && <p className="sd-tray-empty">没有匹配「{query}」的内容</p>}
        {found.map((command, position) => (
          <div key={command.id}>
            {(position === 0 || found[position - 1].group !== command.group) && <p className="sd-tray-label">{command.group}</p>}
            <div
              id={`sd-cmd-${position}`}
              data-index={position}
              role="option"
              aria-selected={position === current}
              className="sd-palette-row"
              style={command.tone ? ({ "--tone": `var(--${command.tone})` } as React.CSSProperties) : undefined}
              onPointerMove={() => { if (position !== current) setIndex(position); }}
              onClick={() => run(command)}
            >
              <command.icon aria-hidden="true" />
              <span className="sd-palette-label">{command.label}</span>
              {command.hint && <span className="sd-palette-hint">{command.hint}</span>}
              {command.shortcut && <kbd>{command.shortcut}</kbd>}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
