import { Share } from "lucide-react";
import { useRef, useState } from "react";
import { FloatingPopover } from "@/components/ui/floating-popover";
import { useAppActions, type SendPayload } from "@/lib/appActions";
import { SEND_ICONS, sendTargetsFor, type SendTarget } from "@/lib/sendTo";

/** 把一段成品直接带进下一道工序，不必先去资源管理器里找文件。 */
export function SendToMenu({ payload, exclude = [] }: { payload: SendPayload; exclude?: SendTarget[] }) {
  const actions = useAppActions();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  if (!actions || !payload.path) return null;
  const targets = sendTargetsFor(payload.path).filter((target) => !exclude.includes(target.id));
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="ad-tone-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="继续处理"
        title="继续处理"
        onClick={() => setOpen((value) => !value)}
      >
        <Share className="size-3.5" />
      </button>
      <FloatingPopover open={open} anchor={anchor.current} onClose={() => setOpen(false)} width={236}>
        <div
          className="sd-menu tool-scroll"
          role="menu"
          aria-label="继续处理"
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.stopPropagation(); setOpen(false); anchor.current?.focus(); }
          }}
        >
          <p className="sd-tray-label">继续处理</p>
          {targets.map((target) => {
            const Icon = SEND_ICONS[target.id];
            return (
              <button key={target.id} type="button" role="menuitem" onClick={() => { setOpen(false); actions.sendTo(target.id, payload); }}>
                <Icon aria-hidden="true" />
                <span><strong>{target.label}</strong><em>{target.hint}</em></span>
              </button>
            );
          })}
        </div>
      </FloatingPopover>
    </>
  );
}
