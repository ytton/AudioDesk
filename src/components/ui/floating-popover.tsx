import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

/**
 * 挂到 body 上的浮层。
 *
 * 下拉框如果留在原地用 `absolute`，会被祖先的 `overflow: auto/hidden` 裁掉——
 * 侧栏、表单滚动区都会出现「浮层被小格子切掉」的问题。这里改成 `position: fixed`
 * 的独立节点，并跟着锚点算位置：优先向下展开，空间不够时向上，左右贴边内收。
 */
export function FloatingPopover(props: {
  open: boolean;
  anchor: HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
  /** 期望宽度；不给则与锚点同宽 */
  width?: number;
  /** 与锚点的间距 */
  gap?: number;
  className?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties | null>(null);

  useLayoutEffect(() => {
    if (!props.open || !props.anchor) {
      setStyle(null);
      return;
    }
    const gap = props.gap ?? 6;
    const place = () => {
      const anchor = props.anchor;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const margin = 8;
      const maxAvailable = vw - margin * 2;
      const desired = props.width ?? rect.width;
      // 浮层至少和锚点一样宽，但永远不超出窗口
      const width = Math.min(Math.max(desired, Math.min(rect.width, maxAvailable)), maxAvailable);
      let left = rect.left;
      if (left + width > vw - margin) left = vw - margin - width;
      if (left < margin) left = margin;

      const spaceBelow = vh - rect.bottom - gap - margin;
      const spaceAbove = rect.top - gap - margin;
      const up = spaceBelow < 220 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(180, Math.min(up ? spaceAbove : spaceBelow, 460));

      setStyle(
        up
          ? { position: "fixed", left, width, bottom: vh - rect.top + gap, maxHeight }
          : { position: "fixed", left, width, top: rect.bottom + gap, maxHeight },
      );
    };

    place();
    // capture 阶段监听，能收到侧栏等内部滚动容器的滚动
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [props.open, props.anchor, props.width, props.gap]);

  useEffect(() => {
    if (!props.open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target)) return;
      // 锚点自己负责开关，不在这里重复关闭
      if (props.anchor?.contains(target)) return;
      props.onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [props.open, props.anchor, props.onClose]);

  if (!props.open || !style) return null;
  return createPortal(
    <div
      ref={panelRef}
      style={{ ...style, zIndex: 200 }}
      className={cn(
        "flex flex-col overflow-hidden rounded-[12px] border border-border bg-card text-foreground shadow-[0_12px_32px_rgba(16,24,40,0.16)]",
        props.className,
      )}
    >
      {props.children}
    </div>,
    document.body,
  );
}
