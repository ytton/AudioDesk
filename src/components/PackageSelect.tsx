import { AppSelect } from "@/components/ui/select";
import { modelPackageItems, shortPackageItems } from "@/lib/modelOptions";
import type { ModelFamily } from "@/lib/types";

export function PackageSelect(props: {
  family?: ModelFamily;
  value?: string;
  installed: Set<string>;
  installedReady: boolean;
  onChange: (id: string) => void;
  /** 只要下拉框本身，用在模型条里 */
  bare?: boolean;
  /** 覆盖默认的「量化 / 包」标签，用于按页面语境重新表述。 */
  label?: string;
}) {
  const packages = props.family?.packages ?? [];
  const items = modelPackageItems(packages, props.installedReady ? props.installed : undefined);
  const select = (
    <AppSelect
      value={props.value ?? ""}
      onValueChange={props.onChange}
      placeholder={packages.length ? "选择版本" : "没有可选版本"}
      items={props.bare ? shortPackageItems(items, props.family?.display_name) : items}
    />
  );
  if (props.bare) return select;
  return (
    <label className="ad-field">
      <span>{props.label ?? "版本"}</span>
      {select}
    </label>
  );
}
