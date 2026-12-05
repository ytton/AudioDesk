import type { ModelPackage } from "./types";

const PACKAGE_DEPENDENCIES: Record<string, string[]> = {
  yue2_main_q8_0: ["yue2_vae_f16"],
  yue2_main_bf16: ["yue2_vae_f16"],
  yue2_main_q4_0: ["yue2_vae_f16"],
};

export function packageDependencyIds(pkg: ModelPackage): string[] {
  return [...new Set([...(pkg.dependencies ?? []), ...(PACKAGE_DEPENDENCIES[pkg.id] ?? [])])];
}
