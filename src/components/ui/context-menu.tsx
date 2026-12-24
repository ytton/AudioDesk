import { ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { closeContextMenu, placeMenu, useOpenMenu, type MenuAction, type OpenMenu } from "@/lib/contextMenu";

/** 全应用只有这一个右键菜单实例，挂在根节点；各处用 openContextMenu 打开。 */
export function ContextMenuHost() {
  const menu = useOpenMenu();
  return menu ? createPortal(<Menu key={menu.key} menu={menu} />, document.body) : null;
}

const rows = (panel: HTMLElement | null) => Array.from(panel?.querySelectorAll<HTMLButtonElement>(":scope > [role=menuitem]:not(:disabled)") ?? []);

function moveFocus(panel: HTMLElement, key: string) {
  const items = rows(panel);
  if (!items.length) return;
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = key === "Home" ? 0 : key === "End" ? items.length - 1 : key === "ArrowDown" ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1;
  items[next].focus();
}

function Menu({ menu }: { menu: OpenMenu }) {
  const panel = useRef<HTMLDivElement>(null);
  const sub = useRef<HTMLDivElement>(null);
  const subFocus = useRef(false);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });
  const [open, setOpen] = useState<{ action: MenuAction; box: DOMRect } | null>(null);
  const [subPos, setSubPos] = useState({ left: 0, top: 0 });

  useLayoutEffect(() => {
    const box = panel.current!;
    setPos({ left: placeMenu(menu.x, box.offsetWidth, window.innerWidth), top: placeMenu(menu.y, box.offsetHeight, window.innerHeight) });
    box.focus({ preventScroll: true });
  }, [menu]);

  useLayoutEffect(() => {
    if (!open || !sub.current) return;
    const { offsetWidth: width, offsetHeight: height } = sub.current;
    const right = open.box.right + 2;
    setSubPos({
      left: right + width <= window.innerWidth - 8 ? right : Math.max(8, open.box.left - width - 2),
      top: Math.max(8, Math.min(open.box.top - 5, window.innerHeight - 8 - height)),
    });
    if (subFocus.current) rows(sub.current)[0]?.focus();
    subFocus.current = false;
  }, [open]);

  useEffect(() => {
    const inside = (target: EventTarget | null) => target instanceof Node && (panel.current?.contains(target) || sub.current?.contains(target));
    const onPointerDown = (event: PointerEvent) => {
      if (!inside(event.target)) closeContextMenu();
    };
    const onScroll = (event: Event) => {
      if (!inside(event.target)) closeContextMenu();
    };
    // 在 window 捕获阶段接管按键：菜单开着时，页面和浮层的快捷键都不该响应
    const onKeyDown = (event: KeyboardEvent) => {
      const inSub = Boolean(sub.current?.contains(document.activeElement));
      const { key } = event;
      if (key === "Escape" || key === "Tab") {
        closeContextMenu();
        menu.restore?.focus({ preventScroll: true });
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) {
        moveFocus(inSub ? sub.current! : panel.current!, key);
      } else if (key === "ArrowLeft" && inSub) {
        panel.current?.querySelector<HTMLButtonElement>("[aria-expanded=true]")?.focus();
        setOpen(null);
      } else if (["ArrowRight", "Enter", " "].includes(key)) {
        const item = document.activeElement;
        if (item instanceof HTMLButtonElement && inside(item) && (key !== "ArrowRight" || item.hasAttribute("aria-haspopup"))) {
          subFocus.current = true;
          item.click();
        }
      } else if (event.ctrlKey || event.altKey || event.metaKey) {
        closeContextMenu();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", closeContextMenu);
    window.addEventListener("resize", closeContextMenu);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", closeContextMenu);
      window.removeEventListener("resize", closeContextMenu);
    };
  }, [menu]);

  const row = (action: MenuAction, nested: boolean) => {
    const expanded = !nested && open?.action.id === action.id;
    const expand = (node: HTMLElement) => setOpen({ action, box: node.getBoundingClientRect() });
    return (
      <button
        key={action.id}
        type="button"
        role="menuitem"
        tabIndex={-1}
        className={action.danger ? "is-danger" : undefined}
        disabled={action.disabled}
        aria-haspopup={action.children ? "menu" : undefined}
        aria-expanded={action.children ? expanded : undefined}
        // 焦点跟着鼠标走，键盘和鼠标就只有一处高亮
        onPointerMove={(event) => {
          if (document.activeElement !== event.currentTarget) event.currentTarget.focus({ preventScroll: true });
          if (nested || expanded) return;
          if (action.children) expand(event.currentTarget);
          else if (open) setOpen(null);
        }}
        onClick={(event) => {
          if (action.children) {
            expand(event.currentTarget);
            return;
          }
          closeContextMenu();
          action.run?.();
        }}
      >
        {action.icon ? <action.icon aria-hidden="true" /> : <i aria-hidden="true" />}
        <span>{action.label}</span>
        {action.children && <ChevronRight className="ui-menu-more" aria-hidden="true" />}
      </button>
    );
  };

  return (
    <>
      <div ref={panel} className="ui-menu" role="menu" aria-label={menu.label} tabIndex={-1} style={pos} onContextMenu={(event) => event.preventDefault()}>
        {menu.caption && <p title={menu.caption}>{menu.caption}</p>}
        {menu.entries.map((entry, index) => (entry === "separator" ? <hr key={`line-${index}`} /> : row(entry, false)))}
      </div>
      {open?.action.children && (
        <div ref={sub} className="ui-menu" role="menu" aria-label={open.action.label} tabIndex={-1} style={subPos} onContextMenu={(event) => event.preventDefault()}>
          {open.action.children.map((child) => row(child, true))}
        </div>
      )}
    </>
  );
}
