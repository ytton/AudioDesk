import { getCurrentWebview } from "@tauri-apps/api/webview";
import { FilePlus2, FolderOpen, Loader2, PackagePlus, PackageSearch, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { families, familyById, packageById } from "@/lib/catalog";
import { registerLocalModels, type RegisterItem } from "@/lib/localModels";
import {
  defaultSelection,
  matchModelPackages,
  planImport,
  type ImportCandidate,
  type SourceFile,
} from "@/lib/modelImport";
import { isCancelled, native, onEvent } from "@/lib/native";
import type { GgufInfo } from "@/lib/types";
import { formatBytes } from "@/lib/utils";

const FILE_FILTERS: [string, string[]][] = [
  ["模型文件", ["gguf", "safetensors", "bin", "onnx", "pt", "pth", "ckpt", "model"]],
  ["配置与词表", ["json", "yaml", "yml", "txt", "tsv"]],
];

/** 训练框架原始权重（音色/分离模型常见发布形态），AudioDesk 不能直接加载。 */
const TORCH_WEIGHT = /\.(ckpt|pth|pt|safetensors)$/i;

interface Progress {
  percent: number;
  bytes: number;
  total: number;
  file: string;
}

/**
 * 一个「对不上 catalog 里任何包」的 GGUF。微调模型就走这条路：
 * 读文件头拿到家族和量化类型，登记成该家族下的一个新包。
 */
interface NewModelDraft {
  path: string;
  fileName: string;
  size: number;
  displayName: string;
  /** 家族 id；空串表示文件头里没写、需要用户自己选 */
  family: string;
  enabled: boolean;
  inspecting: boolean;
  info?: GgufInfo;
  error?: string;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

/** 家族下拉的候选：可以按 GGUF 加载的家族 + 检测不到时的兜底 */
const familyOptions = families
  .map((family) => ({ value: family.family, label: `${family.display_name || family.family}` }))
  .sort((a, b) => a.label.localeCompare(b.label, "zh-Hans-CN"));

/**
 * 导入本地模型：把用户硬盘上已有的模型文件搬到模型目录里，
 * 让「模型目录」里的包直接变成已安装，不用再走一遍下载。
 */
export function ModelImportDialog(props: {
  open: boolean;
  modelsRoot: string;
  installed: Set<string>;
  preferredPackageId?: string;
  onOpenChange: (open: boolean) => void;
  onImported: (count: number) => void;
  onNotice: (message: string) => void;
}) {
  const [sources, setSources] = useState<SourceFile[] | null>(null);
  const [sourceLabel, setSourceLabel] = useState("");
  const [scanning, setScanning] = useState(false);
  const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [moveSource, setMoveSource] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [newModels, setNewModels] = useState<NewModelDraft[]>([]);
  const jobId = useRef("");
  const busyRef = useRef(false);
  const installedRef = useRef(props.installed);
  installedRef.current = props.installed;

  const complete = useMemo(() => candidates.filter((item) => item.complete), [candidates]);
  const partial = useMemo(() => candidates.filter((item) => !item.complete), [candidates]);
  const chosen = useMemo(() => complete.filter((item) => selected.has(item.pkg.id)), [complete, selected]);
  const plan = useMemo(() => planImport(candidates, selected), [candidates, selected]);
  const planBytes = plan.reduce((sum, file) => sum + file.size, 0);
  const sourceBytes = (sources ?? []).reduce((sum, file) => sum + file.size, 0);
  const importedInstalled = chosen.filter((item) => props.installed.has(item.pkg.id));
  const busy = Boolean(progress) || scanning;
  busyRef.current = busy;
  const torchWeights = useMemo(() => (sources ?? []).filter((file) => TORCH_WEIGHT.test(file.name)), [sources]);

  useEffect(() => {
    if (props.open) return;
    // 关闭时重置，下次打开是干净的一次导入
    setSources(null);
    setSourceLabel("");
    setScanning(false);
    setCandidates([]);
    setSelected(new Set());
    setNewModels([]);
    setMoveSource(false);
    setProgress(null);
    setError("");
    jobId.current = "";
  }, [props.open]);

  function applySources(files: SourceFile[], label: string) {
    setSources(files);
    setSourceLabel(label);
    const found = matchModelPackages(files, props.modelsRoot, families).sort((a, b) => {
      if (!props.preferredPackageId) return 0;
      if (a.pkg.id === props.preferredPackageId) return -1;
      if (b.pkg.id === props.preferredPackageId) return 1;
      return 0;
    });
    setCandidates(found);
    const preferred = props.preferredPackageId
      ? found.find((item) => item.pkg.id === props.preferredPackageId && item.complete)
      : undefined;
    setSelected(preferred ? new Set([preferred.pkg.id]) : defaultSelection(found, installedRef.current));

    // 没被任何包认领的 GGUF：登记成新的本地模型（微调 / 第三方转换的模型都走这里）
    const claimed = new Set(found.flatMap((item) => item.files.map((file) => file.from.toLowerCase())));
    const leftover = files.filter((file) => /\.gguf$/i.test(file.name) && !claimed.has(file.path.toLowerCase()));
    const drafts: NewModelDraft[] = leftover.map((file) => ({
      path: file.path,
      fileName: file.name,
      size: file.size,
      displayName: file.name.replace(/\.gguf$/i, ""),
      family: "",
      enabled: true,
      inspecting: true,
    }));
    setNewModels(drafts);
    if (drafts.length) void inspectDrafts(drafts);
  }

  /** 读 GGUF 头，认出家族 / 量化类型 / 张量数；读不出来就留给用户手选家族。 */
  async function inspectDrafts(drafts: NewModelDraft[]) {
    const results = await Promise.all(
      drafts.map(async (draft) => {
        try {
          const info = await native.inspectGguf(draft.path);
          return {
            ...draft,
            info,
            inspecting: false,
            family: info.family && familyById(info.family) ? info.family : "",
            error: info.family && !familyById(info.family) ? `模型声明的家族「${info.family}」不在模型目录里` : undefined,
          } satisfies NewModelDraft;
        } catch (err) {
          return { ...draft, inspecting: false, error: err instanceof Error ? err.message : String(err) } satisfies NewModelDraft;
        }
      }),
    );
    const byPath = new Map(results.map((item) => [item.path, item]));
    setNewModels((prev) => prev.map((item) => byPath.get(item.path) ?? item));
  }

  function patchDraft(path: string, patch: Partial<NewModelDraft>) {
    setNewModels((prev) => prev.map((item) => (item.path === path ? { ...item, ...patch } : item)));
  }

  const registerable = newModels.filter((item) => item.enabled && item.family && !item.inspecting);

  /**
   * 拖放进来的路径：目录递归扫，文件直接量大小。
   * 文件夹名当相对路径前缀，方便多个来源里同名文件按层级挑对的那份。
   */
  async function acceptDrop(paths: string[]) {
    if (!paths.length) return;
    setScanning(true);
    setError("");
    try {
      const files: SourceFile[] = [];
      const seen = new Set<string>();
      const dirs: string[] = [];
      const unreadable: string[] = [];
      for (const path of paths) {
        const size = await native.fileSize(path);
        if (size === null) {
          dirs.push(path);
          continue;
        }
        const key = path.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const name = baseName(path);
        files.push({ path, name, rel: name, size });
      }
      for (const dir of dirs) {
        let entries: { path: string; rel: string; name: string; size: number }[];
        try {
          entries = await native.scanDirTree(dir, 4);
        } catch {
          unreadable.push(baseName(dir));
          continue;
        }
        const prefix = baseName(dir);
        for (const entry of entries) {
          const key = entry.path.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          files.push({
            path: entry.path,
            name: entry.name,
            rel: entry.rel ? `${prefix}\\${entry.rel}` : `${prefix}\\${entry.name}`,
            size: entry.size,
          });
        }
      }
      const single = paths.length === 1 && dirs.length === 1;
      applySources(files, files.length ? (single ? baseName(dirs[0]) : `${files.length} 个文件`) : "");
      if (unreadable.length) setError(`读不到：${unreadable.join("、")}`);
      else if (!files.length) setError("拖进来的内容里没有可读取的文件");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }

  // Tauri 会拦截系统的文件拖放（页面上的 HTML5 drop 收不到文件），
  // 只能听 webview 的拖放事件；顺带用它做拖入高亮。
  useEffect(() => {
    if (!props.open || !props.modelsRoot.trim()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!active) return;
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          if (!busyRef.current) setDragging(true);
          return;
        }
        if (payload.type === "leave") {
          setDragging(false);
          return;
        }
        if (payload.type === "drop") {
          setDragging(false);
          if (busyRef.current) return;
          void acceptDrop(payload.paths);
        }
      })
      .then((stop) => {
        if (active) unlisten = stop;
        else stop();
      })
      .catch((err) => {
        props.onNotice(`拖放暂不可用，请用「选择文件夹」：${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      active = false;
      unlisten?.();
      setDragging(false);
    };
  }, [props.open, props.modelsRoot]);

  async function pickFolder() {
    const dir = await native.pickFolder("选择包含模型文件的文件夹");
    if (!dir) return;
    setScanning(true);
    setError("");
    try {
      const entries = await native.scanDirTree(dir, 4);
      const files = entries.map((entry) => ({ path: entry.path, rel: entry.rel, name: entry.name, size: entry.size }));
      applySources(files, dir.split(/[\\/]/).filter(Boolean).pop() || dir);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }

  async function pickFiles() {
    const paths = await native.pickFiles("选择模型文件", FILE_FILTERS);
    if (!paths?.length) return;
    setScanning(true);
    setError("");
    try {
      const files = await Promise.all(
        paths.map(async (path) => {
          const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
          return { path, rel: name, name, size: (await native.fileSize(path)) ?? 0 };
        }),
      );
      applySources(files, `${files.length} 个文件`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function cancelImport() {
    if (!jobId.current) return;
    try {
      await native.cancelDownload(jobId.current);
    } catch {
      /* 任务可能刚结束 */
    }
  }

  /** 复制/登记共用一套进度：写盘进度是 tauri 后端的 `model-import` 事件。 */
  async function withProgress<T>(prefix: string, totalBytes: number, run: (id: string) => Promise<T>): Promise<T> {
    const id = `${prefix}-${Date.now().toString(36)}`;
    jobId.current = id;
    setError("");
    setProgress({ percent: 0, bytes: 0, total: totalBytes, file: "" });
    const unlisten = await onEvent<{ id: string; file: string; copied: number; total: number }>(
      "model-import",
      (event) => {
        if (event.id !== id) return;
        setProgress({
          percent: event.total > 0 ? (event.copied / event.total) * 100 : 0,
          bytes: event.copied,
          total: event.total,
          file: event.file,
        });
      },
    );
    try {
      return await run(id);
    } finally {
      unlisten();
      setProgress(null);
      jobId.current = "";
    }
  }

  function reportImportError(err: unknown, cancelledMessage: string) {
    if (isCancelled(err)) props.onNotice(cancelledMessage);
    else setError(err instanceof Error ? err.message : String(err));
  }

  async function runImport() {
    if (plan.length === 0) return;
    try {
      const outcome = await withProgress("model-import", planBytes, (id) =>
        native.importModelFiles(
          id,
          plan.map((file) => ({ src: file.from, dest: file.to })),
          moveSource,
        ),
      );
      props.onImported(chosen.length);
      props.onNotice(
        `已导入 ${chosen.length} 个模型（${formatBytes(outcome.bytes)}）${moveSource ? "，源文件已删除" : ""}`,
      );
      props.onOpenChange(false);
    } catch (err) {
      reportImportError(err, "已取消导入，未完成的文件没有写进模型目录");
    }
  }

  /** 把识别出来的 GGUF 收进模型目录并登记成该家族的新包。 */
  async function registerNew() {
    const picked = registerable;
    if (!picked.length) return;
    const total = picked.reduce((sum, item) => sum + item.size, 0);
    const items: RegisterItem[] = picked.map((item) => ({
      sourcePath: item.path,
      fileName: item.fileName,
      sizeBytes: item.size,
      family: item.family,
      displayName: item.displayName,
      precision: item.info?.precision || "",
      tensors: item.info?.tensors ?? 0,
    }));
    try {
      const outcome = await withProgress("model-register", total, (id) =>
        registerLocalModels({ modelsRoot: props.modelsRoot, items, jobId: id, moveSource }),
      );
      props.onImported(outcome.records.length);
      props.onNotice(
        `已登记 ${outcome.records.length} 个本地模型，任务里直接可选${moveSource ? "（源文件已删除）" : ""}`,
      );
      props.onOpenChange(false);
    } catch (err) {
      reportImportError(err, "已取消登记，模型目录没有写入未完成的文件");
    }
  }

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (progress) return;
        props.onOpenChange(next);
      }}
    >
      <DialogContent className="w-[min(680px,calc(100%-32px))]">
        <DialogTitle>
          {props.preferredPackageId
            ? `导入 ${packageById(props.preferredPackageId)?.pkg.display_name || props.preferredPackageId}`
            : "导入本地模型"}
        </DialogTitle>
        <DialogDescription>
          {props.preferredPackageId
            ? "选择外部下载完成的文件或所在文件夹，识别无误后导入模型目录。"
            : "把已经下载好的官方包文件接进来，或登记自己的微调 GGUF。拖入内容会自动识别。"}
        </DialogDescription>

        {!props.modelsRoot.trim() ? (
          <p className="flex items-start gap-2 text-[12px] text-warning">
            <TriangleAlert className="mt-[1px] size-3.5 shrink-0" />
            还没有设置模型目录，请先在设置里指定，否则不知道文件该放哪。
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" onClick={() => void pickFolder()} disabled={busy}>
                <FolderOpen className="size-3.5" />
                选择文件夹
              </Button>
              <Button variant="outline" onClick={() => void pickFiles()} disabled={busy}>
                <FilePlus2 className="size-3.5" />
                选择文件
              </Button>
              {sources && (
                <span className="text-[12px] text-muted-foreground">
                  {sourceLabel.endsWith("个文件")
                    ? `已选 ${sources.length} 个文件`
                    : `已选「${sourceLabel}」· ${sources.length} 个文件`}
                  {sourceBytes > 0 ? ` · ${formatBytes(sourceBytes)}` : ""}
                </span>
              )}
              {sources && !busy && (
                <button type="button" className="text-[12px] text-primary" onClick={() => applySources([], "")}>
                  清空
                </button>
              )}
              {scanning && (
                <span className="flex items-center gap-1 text-[12px] text-muted-foreground">
                  <Loader2 className="size-3 animate-spin" />
                  正在扫描
                </span>
              )}
            </div>

            <div
              className={`min-h-[132px] max-h-[46vh] overflow-y-auto rounded-[8px] border bg-muted/40 p-2 transition-colors ${
                dragging ? "border-primary border-dashed bg-primary/5" : "border-border"
              }`}
            >
              {dragging && (
                <div className="grid h-[116px] place-content-center gap-1 text-center">
                  <FolderOpen className="mx-auto size-5 text-primary" />
                  <p className="text-[12.5px] font-medium text-primary">松手就开始识别</p>
                  <p className="text-[11.5px] text-muted-foreground">文件夹会扫描子目录，多个文件也能一起拖</p>
                </div>
              )}
              {!sources && !dragging && (
                <div className="grid h-[116px] place-content-center gap-1 text-center">
                  <PackageSearch className="mx-auto size-5 text-muted-foreground" />
                  <p className="text-[12.5px]">把模型文件夹或文件拖到这里，也可以点上面两个按钮</p>
                  <p className="text-[11.5px] text-muted-foreground">
                    官方包按文件名自动对位；认不出的 GGUF 会当成微调模型，读文件头认出家族后登记
                  </p>
                </div>
              )}

              {sources && complete.length === 0 && newModels.length === 0 && !scanning && !dragging && (
                <div className="grid gap-1.5 p-1">
                  <p className="text-[12.5px] text-warning">
                    {sources.length === 0 ? "还没有选择文件" : "这些文件没有对上模型目录里的任何包"}
                  </p>
                  {torchWeights.length > 0 && (
                    <p className="text-[11.5px] text-muted-foreground">
                      其中 {torchWeights.map((file) => file.name).join("、")} 是训练框架的原始权重
                      （.ckpt / .pth / .safetensors），AudioDesk 直接加载 GGUF。先用引擎目录里的 audiocpp_gguf
                      转成 .gguf（加 --family 指定模型族），再把转好的 .gguf 拖进来——它会被登记成新的本地模型。
                    </p>
                  )}
                  {partial.length > 0 && (
                    <p className="text-[11.5px] text-muted-foreground">
                      最接近的是「{partial[0].family.display_name} · {partial[0].pkg.id}」，
                      还差 {partial[0].missing.length} 个文件：
                      {partial[0].missing.map((name) => name.split(/[\\/]/).pop()).join("、")}
                    </p>
                  )}
                  {partial.length === 0 && sources.length > 0 && torchWeights.length === 0 && (
                    <p className="text-[11.5px] text-muted-foreground">
                      这条链路只认模型目录里已有的包（比如 .gguf 的量化版本），规则外的模型不会被加进来。
                    </p>
                  )}
                </div>
              )}

              {complete.length > 0 && !dragging && (
                <div className="grid gap-1.5">
                  {complete.map((item) => {
                    const on = selected.has(item.pkg.id);
                    const installed = props.installed.has(item.pkg.id);
                    return (
                      <label
                        key={item.pkg.id}
                        className={`flex cursor-pointer items-start gap-2 rounded-[7px] border px-2.5 py-2 ${
                          on ? "border-primary/45 bg-card" : "border-transparent bg-card/70 hover:border-border"
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="mt-[3px] size-3.5 accent-[var(--color-primary)]"
                          checked={on}
                          onChange={() => toggle(item.pkg.id)}
                          disabled={Boolean(progress)}
                        />
                        <span className="grid min-w-0 flex-1 gap-[2px]">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <strong className="truncate text-[13px] font-medium">
                              {item.family.display_name}
                            </strong>
                            <span className="ad-chip shrink-0">{item.pkg.precision || item.pkg.id}</span>
                            {installed && <span className="ad-chip ad-chip-success shrink-0">已安装</span>}
                          </span>
                          <span className="truncate text-[11.5px] text-muted-foreground">
                            {item.pkg.id} · {formatBytes(item.sizeBytes)} · {item.files.length} 个文件
                          </span>
                          <span className="truncate text-[11px] text-muted-foreground" title={item.dir}>
                            → {item.dir}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}

              {newModels.length > 0 && !dragging && (
                <div className={`grid gap-1.5 ${complete.length > 0 ? "mt-2 border-t border-border pt-2" : ""}`}>
                  <div className="px-0.5">
                    <p className="flex items-center gap-1.5 text-[12.5px] font-medium">
                      <PackagePlus className="size-3.5 text-primary" />
                      登记成新的本地模型（{newModels.length}）
                    </p>
                    <p className="mt-0.5 text-[11.5px] text-muted-foreground">
                      这些 GGUF 不在模型目录里，读文件头认出家族后就能当微调模型用：出现在该家族下，任务里直接可选。
                    </p>
                  </div>
                  {newModels.map((item) => {
                    const family = item.family ? familyById(item.family) : undefined;
                    return (
                      <div
                        key={item.path}
                        className={`grid gap-1.5 rounded-[7px] border px-2.5 py-2 ${
                          item.enabled && item.family ? "border-primary/45 bg-card" : "border-transparent bg-card/70"
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          <input
                            type="checkbox"
                            className="mt-[3px] size-3.5 shrink-0 accent-[var(--color-primary)]"
                            checked={item.enabled}
                            onChange={(event) => patchDraft(item.path, { enabled: event.target.checked })}
                            disabled={Boolean(progress)}
                          />
                          <div className="grid min-w-0 flex-1 gap-[2px]">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <strong className="min-w-0 truncate text-[13px] font-medium">
                                {item.inspecting ? "识别中…" : family?.display_name || "未识别家族"}
                              </strong>
                              {item.info?.precision && <span className="ad-chip shrink-0">{item.info.precision}</span>}
                              {item.info?.tensors ? (
                                <span className="shrink-0 text-[11px] text-muted-foreground">{item.info.tensors} 张量</span>
                              ) : null}
                              {item.inspecting && (
                                <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
                                  <Loader2 className="size-3 animate-spin" />
                                  读取中
                                </span>
                              )}
                            </div>
                            <span className="truncate text-[11.5px] text-muted-foreground" title={item.path}>
                              {item.fileName}
                              {item.size > 0 ? ` · ${formatBytes(item.size)}` : ""}
                              {item.info?.sourceFormat ? ` · 由 ${item.info.sourceFormat} 转换` : ""}
                            </span>
                            {item.error && <span className="text-[11px] text-warning">{item.error}</span>}
                          </div>
                        </div>
                        {!item.inspecting && (
                          <div className="grid grid-cols-[minmax(0,1fr)_150px] gap-2 pl-[22px]">
                            <Input
                              className="min-h-[30px] py-[4px] text-[12px]"
                              value={item.displayName}
                              placeholder="模型显示名"
                              onChange={(event) => patchDraft(item.path, { displayName: event.target.value })}
                              disabled={Boolean(progress) || !item.enabled}
                            />
                            <AppSelect
                              value={item.family}
                              onValueChange={(familyId) => patchDraft(item.path, { family: familyId })}
                              items={familyOptions}
                              placeholder="选择家族"
                              allowEmpty
                              emptyLabel="选择家族"
                              disabled={Boolean(progress) || !item.enabled}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {partial.length > 0 && complete.length > 0 && !dragging && (
                <details className="mt-1 px-1">
                  <summary className="cursor-pointer text-[11.5px] text-muted-foreground">
                    另有 {partial.length} 个包只对上一部分文件（缺料，暂不能导入）
                  </summary>
                  <ul className="mt-1 grid gap-[3px] pl-1">
                    {partial.slice(0, 8).map((item) => (
                      <li key={item.pkg.id} className="text-[11px] text-muted-foreground">
                        {item.family.display_name} · {item.pkg.id} — 缺{" "}
                        {item.missing.map((name) => name.split(/[\\/]/).pop()).join("、")}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>

            {importedInstalled.length > 0 && (
              <p className="text-[11.5px] text-warning">
                有 {importedInstalled.length} 个已安装的包被勾选，导入会覆盖同名文件。
              </p>
            )}

            {progress ? (
              <div className="grid gap-1.5 rounded-[8px] border border-border bg-card p-2.5">
                <div className="flex items-center justify-between gap-2 text-[12px]">
                  <span className="truncate" title={progress.file}>
                    {progress.file
                      ? `正在写入 ${progress.file.split(/[\\/]/).filter(Boolean).pop()}`
                      : "正在收尾"}
                  </span>
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {formatBytes(progress.bytes)} / {formatBytes(progress.total)}
                  </span>
                </div>
                <progress
                  aria-label="模型导入进度"
                  className="h-1 w-full accent-primary"
                  max={100}
                  value={progress.percent}
                />
              </div>
            ) : (
              <label className="flex items-center gap-1.5 text-[12px] text-secondary">
                <input
                  type="checkbox"
                  className="size-3.5 accent-[var(--color-primary)]"
                  checked={moveSource}
                  onChange={(event) => setMoveSource(event.target.checked)}
                />
                导入后删除源文件（相当于移动，省一份磁盘空间）
              </label>
            )}

            {error && (
              <p role="alert" className="break-words text-[12px] text-destructive">
                {error}
              </p>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] text-muted-foreground">
                {chosen.length === 0 && registerable.length === 0
                  ? "勾选要导入的模型"
                  : [
                      chosen.length > 0
                        ? planBytes > 0
                          ? `导入 ${chosen.length} 项 · ${formatBytes(planBytes)}`
                          : `导入 ${plan.length} 个文件`
                        : "",
                      registerable.length > 0 ? `登记 ${registerable.length} 个微调模型` : "",
                    ]
                      .filter(Boolean)
                      .join("，")}
              </span>
              <div className="flex gap-2">
                {progress ? (
                  <Button variant="outline" onClick={() => void cancelImport()}>
                    取消导入
                  </Button>
                ) : (
                  <Button variant="outline" onClick={() => props.onOpenChange(false)}>
                    关闭
                  </Button>
                )}
                {registerable.length > 0 && (
                  <Button variant="outline" onClick={() => void registerNew()} disabled={Boolean(progress)}>
                    {progress ? "处理中…" : `登记为模型`}
                  </Button>
                )}
                <Button onClick={() => void runImport()} disabled={chosen.length === 0 || Boolean(progress)}>
                  {progress ? "导入中…" : `导入 ${chosen.length} 项`}
                </Button>
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
