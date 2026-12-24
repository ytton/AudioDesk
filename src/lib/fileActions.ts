import { Copy, Download, FolderOpen } from "lucide-react";
import type { MenuEntry } from "./contextMenu";
import { native } from "./native";
import { notify } from "./notify";

export const reportError = (error: unknown) => notify(error instanceof Error ? error.message : String(error), "error");

const baseName = (path: string) => path.split(/[\\/]/).pop() || "audio.wav";

export function revealFile(path: string) {
  void native.revealPath(path).catch(reportError);
}

export function copyFile(path: string) {
  void native.copyFileToClipboard(path).then(() => notify("已复制文件，可粘贴到文件夹或聊天窗口"), reportError);
}

export async function saveFileAs(path: string) {
  try {
    const dest = await native.saveFileDialog("另存为", baseName(path));
    if (!dest) return;
    await native.copyPath(path, dest);
    notify("文件已另存");
  } catch (error) {
    reportError(error);
  }
}

export function copyText(text: string, done: string) {
  void navigator.clipboard.writeText(text).then(() => notify(done), reportError);
}

/** 任何本机文件都适用的一组菜单项 */
export function fileEntries(path: string): MenuEntry[] {
  return [
    { id: "copy-file", label: "复制文件", icon: Copy, run: () => copyFile(path) },
    { id: "save-as", label: "另存为…", icon: Download, run: () => void saveFileAs(path) },
    { id: "reveal", label: "打开文件所在位置", icon: FolderOpen, run: () => revealFile(path) },
  ];
}
