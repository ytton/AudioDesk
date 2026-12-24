import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import * as React from "react";
import { cn } from "@/lib/utils";

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogTitle = DialogPrimitive.Title;
export const DialogDescription = DialogPrimitive.Description;

export const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn("fixed bottom-0 left-0 right-0 top-11 z-50 bg-[var(--overlay)]", className)}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

function isTitlebarTarget(target: EventTarget | null) {
  return target instanceof Element && !!target.closest(".titlebar, .titlebar-btn, [data-tauri-drag-region]");
}

export const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, onPointerDownOutside, onInteractOutside, onFocusOutside, ...props }, ref) => (
  <DialogPortal>
    <DialogOverlay />
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        // 居中不用 transform：带 transform 的祖先会让里面的 fixed 浮层定位错并被裁掉
        "fixed inset-x-0 top-[calc(48px+20px)] z-50 mx-auto grid w-[min(520px,calc(100%-32px))] max-h-[calc(100vh-88px)] gap-3 overflow-y-auto rounded-[12px] border border-border bg-raised p-5 shadow-lg",
        className,
      )}
      onPointerDownOutside={(e) => {
        if (isTitlebarTarget(e.target)) e.preventDefault();
        onPointerDownOutside?.(e);
      }}
      onInteractOutside={(e) => {
        if (isTitlebarTarget(e.target)) e.preventDefault();
        onInteractOutside?.(e);
      }}
      onFocusOutside={(e) => {
        if (isTitlebarTarget(e.target)) e.preventDefault();
        onFocusOutside?.(e);
      }}
      {...props}
    >
      {children}
      <DialogPrimitive.Close
        className="absolute right-2 top-2 flex size-[30px] items-center justify-center rounded-[6px] border-0 bg-transparent p-0 text-secondary hover:bg-soft hover:text-foreground"
        aria-label="关闭"
      >
        <X className="size-3.5" />
      </DialogPrimitive.Close>
    </DialogPrimitive.Content>
  </DialogPortal>
));
DialogContent.displayName = DialogPrimitive.Content.displayName;
