import "@/styles/compose.css";
import { ChevronDown } from "lucide-react";
import { forwardRef, type ComponentProps, type ReactNode } from "react";
import { PackageSelect } from "@/components/PackageSelect";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { modelFamilyItems } from "@/lib/modelOptions";
import type { ModelFamily, ParamSpec } from "@/lib/types";
import { cn } from "@/lib/utils";

/**
 * 各生成页共用的「稿纸」：一整张纸，段落之间只有细线，文字直接写在纸上。
 * 与播放器窗口同一套语言，样式在 compose.css，前缀 cp-。
 */
export function ComposeBlock({ title, note, tools, className, children, ...rest }: Omit<ComponentProps<"section">, "title"> & {
  title?: ReactNode;
  note?: ReactNode;
  tools?: ReactNode;
}) {
  return (
    <section className={cn("cp-block", className)} {...rest}>
      {(title || tools) && (
        <header className="cp-head">
          <h3>{title}{note && <em>{note}</em>}</h3>
          {tools && <div className="cp-tools">{tools}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

/** 直接写在纸上的正文。高度跟着内容长，由外层滚动，不出现框中框。 */
export const ComposeText = forwardRef<HTMLTextAreaElement, ComponentProps<"textarea">>(({ className, ...props }, ref) => (
  <textarea ref={ref} className={cn("cp-text ad-bare-input", className)} {...props} />
));
ComposeText.displayName = "ComposeText";

export function ComposeTitle({ className, ...props }: ComponentProps<"input">) {
  return <input className={cn("cp-title ad-bare-input", className)} {...props} />;
}

export function ComposeTabs<T extends string>({ label, value, items, onChange }: {
  label: string;
  value: T;
  items: { value: T; label: ReactNode; hidden?: boolean }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="cp-tabs" role="tablist" aria-label={label}>
      {items.filter((item) => !item.hidden).map((item) => (
        <button key={item.value} type="button" role="tab" aria-selected={item.value === value} onClick={() => onChange(item.value)}>{item.label}</button>
      ))}
    </div>
  );
}

/** 模型是「用什么乐器」，放在纸的页眉，不和正文抢注意力。 */
export function ModelBar(props: {
  label: string;
  available: ModelFamily[];
  family?: ModelFamily;
  packageId?: string;
  installed: Set<string>;
  installedReady: boolean;
  onFamily: (family: string) => void;
  onPackage: (id: string) => void;
  /** 引擎不接受的版本由各页自己筛掉后传入 */
  packages?: ModelFamily["packages"];
  children?: ReactNode;
}) {
  return (
    <div className="cp-bar" role="group" aria-label={props.label}>
      <div className="cp-models">
        <AppSelect
          className="cp-family"
          value={props.family?.family ?? ""}
          onValueChange={props.onFamily}
          placeholder={props.available.length ? "选择模型" : "没有可用的模型"}
          items={modelFamilyItems(props.available, props.installedReady ? props.installed : undefined)}
        />
        <PackageSelect bare family={props.family} value={props.packageId} installed={props.installed} installedReady={props.installedReady} onChange={props.onPackage} />
      </div>
      {props.children}
    </div>
  );
}

/** 引擎声明的一个参数。取值留空就用模型默认值。 */
export function ParamField({ spec, label, value, onChange }: { spec: ParamSpec; label: string; value: string; onChange: (value: string) => void }) {
  const numeric = spec.type === "int" || spec.type === "float";
  const options = spec.type === "bool"
    ? [{ value: "true", label: "开启" }, { value: "false", label: "关闭" }]
    : spec.values?.map((item) => ({ value: item, label: item }));
  return (
    <label className="ad-field">
      <span>{label}</span>
      {options?.length
        ? <AppSelect value={value} onValueChange={onChange} allowEmpty emptyLabel="模型默认" items={options} />
        : <Input
            type={numeric ? "number" : "text"}
            min={spec.min}
            max={spec.max}
            step={spec.type === "int" ? 1 : "any"}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            placeholder={spec.default == null ? "模型默认" : String(spec.default)}
          />}
    </label>
  );
}

export function MoreParams({ children }: { children: ReactNode }) {
  return (
    <details className="cp-more">
      <summary>更多参数<ChevronDown aria-hidden="true" /></summary>
      <div className="cp-params">{children}</div>
    </details>
  );
}
