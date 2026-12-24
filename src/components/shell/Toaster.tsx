import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from "lucide-react";
import { useEffect, useState } from "react";
import { dismissToast, useToasts, type Toast } from "@/lib/notify";

const ICONS = { info: Info, success: CircleCheck, warning: TriangleAlert, error: CircleAlert };

export function Toaster() {
  const toasts = useToasts();
  return (
    <div className="sd-toasts" role="region" aria-label="通知">
      {toasts.map((toast) => <ToastCard key={toast.id} toast={toast} />)}
    </div>
  );
}

function ToastCard({ toast }: { toast: Toast }) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (held) return;
    const timer = window.setTimeout(() => dismissToast(toast.id), toast.duration);
    return () => window.clearTimeout(timer);
  }, [held, toast.id, toast.duration, toast.stamp]);
  const Icon = ICONS[toast.tone];
  return (
    <div
      className={`sd-toast is-${toast.tone}`}
      role={toast.tone === "error" ? "alert" : "status"}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
    >
      <Icon aria-hidden="true" />
      <p>{toast.message}{toast.count > 1 && <span className="sd-toast-count">×{toast.count}</span>}</p>
      <button type="button" aria-label="关闭通知" onClick={() => dismissToast(toast.id)}><X /></button>
    </div>
  );
}
