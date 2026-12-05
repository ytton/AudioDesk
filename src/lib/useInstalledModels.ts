import { useEffect, useState } from "react";
import { collectInstalledIds } from "./engineApi";
import type { ModelFamily } from "./types";
import { useCompletedModelDownloads } from "./useCompletedModelDownloads";

const emptyInstalled = new Set<string>();

export function useInstalledModels(modelsRoot: string, available: ModelFamily[]) {
  const revision = useCompletedModelDownloads();
  const [scan, setScan] = useState<{
    modelsRoot: string; available: ModelFamily[]; revision: string; installed: Set<string>; error: string;
  }>();
  useEffect(() => {
    let active = true;
    void collectInstalledIds(modelsRoot, available.flatMap(family => family.packages)).then(installed => {
      if (active) setScan({ modelsRoot, available, revision, installed, error: "" });
    }).catch(error => {
      if (active) setScan({ modelsRoot, available, revision, installed: emptyInstalled,
        error: `无法读取模型安装状态：${error instanceof Error ? error.message : String(error)}` });
    });
    return () => { active = false; };
  }, [modelsRoot, available, revision]);
  const current = scan?.modelsRoot === modelsRoot && scan.available === available && scan.revision === revision ? scan : undefined;
  return { installed: current?.installed ?? emptyInstalled, ready: Boolean(current && !current.error), error: current?.error || "" };
}
