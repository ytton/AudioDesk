import { ChevronDown, TriangleAlert } from "lucide-react";
import { useId, useState } from "react";
import { parseTaskWarning, summarizeWarnings } from "@/lib/taskWarnings";
import { cn } from "@/lib/utils";

/** 结果已经生成、只是附带步骤没做成时的提醒：默认一行，点开才看原因和处理办法。 */
export function TaskWarnings({ warnings, className }: { warnings?: readonly string[]; className?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!warnings?.length) return null;
  return (
    <div className={cn("sd-warnings", className)}>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((value) => !value)}>
        <TriangleAlert aria-hidden="true" />
        <span>{summarizeWarnings(warnings)}</span>
        <ChevronDown className="sd-warnings-chevron" aria-hidden="true" />
      </button>
      <dl id={id} hidden={!open}>
        {warnings.map((raw) => {
          const { headline, detail } = parseTaskWarning(raw);
          return (
            <div key={raw}>
              <dt>{headline}</dt>
              {detail && <dd>{detail}</dd>}
            </div>
          );
        })}
      </dl>
    </div>
  );
}
