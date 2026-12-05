import { AppSelect } from "@/components/ui/select";
import { modelPackageItems } from "@/lib/modelOptions";
import type { ModelFamily } from "@/lib/types";

export function PackageSelect(props: {
  family?: ModelFamily;
  value?: string;
  installed: Set<string>;
  installedReady: boolean;
  onChange: (id: string) => void;
  /** 覆盖默认的「量化 / 包」标签，用于按页面语境重新表述。 */
  label?: string;
}) {
  const packages = props.family?.packages ?? [];
  return (
    <label className="ad-field">
      <span>{props.label ?? "量化 / 包"}</span>
      <AppSelect
        value={props.value ?? ""}
        onValueChange={props.onChange}
        placeholder={packages.length ? "选择已安装的包" : "没有可选包"}
        items={modelPackageItems(packages, props.installedReady ? props.installed : undefined)}
      />
    </label>
  );
}
