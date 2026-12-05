import { modelFileUrl } from "./catalog";
import { localFileName } from "./packages";
import type { ModelPackage } from "./types";

export interface ModelDownloadLink {
  file: string;
  name: string;
  url: string;
}

export function modelDownloadLinks(pkg: ModelPackage): ModelDownloadLink[] {
  if (pkg.download?.kind === "unsupported") return [];
  return [...new Set(pkg.files)].map((file) => ({
    file,
    name: localFileName(pkg, file) || file.split("/").pop() || file,
    url: modelFileUrl(pkg, file),
  }));
}

export function modelDownloadLinkText(pkg: ModelPackage): string {
  return modelDownloadLinks(pkg).map((item) => item.url).join("\r\n");
}

export function modelDownloadIdmCommandText(pkg: ModelPackage, targetDir: string): string {
  const exe = '"E:\\Program Files (x86)\\Internet Download Manager\\IDMan.exe"';
  const dir = targetDir.replace(/[\\/]+$/, "");
  return modelDownloadLinks(pkg)
    .map(item => `${exe} /d "${item.url}" /p "${dir}" /f "${item.name}" /n`)
    .join("\r\n");
}
