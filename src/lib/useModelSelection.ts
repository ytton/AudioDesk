import { useEffect } from "react";
import { resolvePageModel, type ModelSelection } from "./modelDefaults";
import type { ModelFamily } from "./types";

export function useModelSelection(
  available: ModelFamily[], installed: Set<string>, selection: ModelSelection, configuredId: string,
  ready: boolean, apply: (selection: ModelSelection, family?: ModelFamily) => void,
) {
  const result = resolvePageModel(available, installed, selection, configuredId);
  useEffect(() => {
    if (!ready || !result.changed) return;
    apply({ familyId: result.family?.family || "", packageId: result.pkg?.id || "", modelDefault: configuredId }, result.family);
  }, [ready, result.changed, configuredId, result.family, result.pkg, apply]);
  return result;
}
