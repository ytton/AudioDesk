import { useEffect, useMemo, useState } from "react";
import { AppSelect, type SelectBadge } from "@/components/ui/select";
import { families } from "@/lib/catalog";
import { collectInstalledIds } from "@/lib/engineApi";
import { MODEL_OPERATIONS, modelsForOperation } from "@/lib/modelDefaults";
import { modelPackageItems } from "@/lib/modelOptions";
import type { Settings } from "@/lib/types";
import { useCompletedModelDownloads } from "@/lib/useCompletedModelDownloads";

export function DefaultModelsSettings({ settings, onChange }: { settings: Settings; onChange: (value: Settings["modelDefaults"]) => void }) {
  const [installed, setInstalled] = useState<Set<string> | null>(null);
  const [error, setError] = useState("");
  const completedDownloads = useCompletedModelDownloads();
  const operations = useMemo(() => MODEL_OPERATIONS.map(operation => ({ ...operation,
    packages: modelsForOperation(operation.id).flatMap(family => family.packages),
  })), []);
  useEffect(() => {
    let active = true;
    setInstalled(null);
    setError("");
    void collectInstalledIds(settings.paths.modelsRoot, families.flatMap(family => family.packages)).then(found => {
      if (active) setInstalled(found);
    }).catch(error => {
      if (active) setError(`无法读取模型安装状态：${error instanceof Error ? error.message : String(error)}`);
    });
    return () => { active = false; };
  }, [settings.paths.modelsRoot, completedDownloads]);

  return (
    <section className="ad-panel ad-setting-block">
      <h3 className="mb-2 text-[14px] font-medium">默认模型</h3>
      <p className="mb-3 text-[12px] text-muted-foreground">
        默认转录模型也用于参考音频生成文本。更改后下次打开对应页面生效，页面内可临时更换。
      </p>
      <div className="grid gap-2.5">
        {operations.map(operation => {
          const value = settings.modelDefaults?.[operation.id] || "";
          const items: { value: string; label: string; badge?: SelectBadge }[] = modelPackageItems(operation.packages, installed ?? undefined);
          const unavailable = value && !operation.packages.some(pkg => pkg.id === value);
          if (unavailable) items.unshift({ value, label: value, badge: { label: "已不可用", tone: "muted" } });
          return (
            <label key={operation.id} className="grid grid-cols-[100px_minmax(0,1fr)] items-center gap-3">
              <span>{operation.label}</span>
              <AppSelect value={value} items={items} allowEmpty emptyLabel="自动选择已安装模型"
                className="min-w-0 [&>span:first-child]:truncate"
                onValueChange={id => onChange({ ...settings.modelDefaults, [operation.id]: id })} />
            </label>
          );
        })}
      </div>
      <p className="mt-3 text-[12px] text-muted-foreground">未指定默认转录模型时，参考音频优先沿用转录页所选的已安装模型。选择未安装的模型后，使用时会提示下载。</p>
      {error && <p role="status" className="mt-2 text-[12px] text-warning">{error}</p>}
    </section>
  );
}
