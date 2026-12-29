import {
  Box,
  ChevronDown,
  Copy,
  Download,
  FolderOpen,
  Link2,
  PackageCheck,
  Pause,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ModelImportDialog } from "@/components/ModelImportDialog";
import { ModelAvatar, RatingGroup } from "@/components/ModelPickerSelect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { bundledPackageSize, categoryLabel, families, packageById, packageLocalDir, recommendedPackage, smallVerifyPackages, taskLabel } from "@/lib/catalog";
import { usePersistedDraft } from "@/lib/drafts";
import { collectInstalledIds, deletePackage, packageSizes, unloadAll } from "@/lib/engineApi";
import { isLocalModelId, localModelSizeFor, unregisterLocalModel } from "@/lib/localModels";
import { modelDownloadIdmCommandText, modelDownloadLinks, modelDownloadLinkText } from "@/lib/modelDownloadLinks";
import { modelRatings } from "@/lib/modelRating";
import LOGOS_RAW from "@/data/model-logos.json";

const LOGOS = LOGOS_RAW as Record<string, string>;
import { enqueueModelDownload, isActiveModelDownload, modelDownloadKey } from "@/lib/modelDownloads";
import { companionNotice, ensureCompanionsForModel } from "@/lib/musicCompanions";
import { openContextMenu } from "@/lib/contextMenu";
import { copyText, reportError } from "@/lib/fileActions";
import { native } from "@/lib/native";
import { removeExclusivePackageFiles } from "@/lib/packages";
import { queue } from "@/lib/queue";
import type { AppTask, ModelFamily, ModelPackage, ServiceStatus, Settings } from "@/lib/types";
import { formatBytes } from "@/lib/utils";

export function ModelsPage(props: {
  settings: Settings;
  status: ServiceStatus;
  onNotice: (m: string) => void;
  onGoSettings: () => void;
  focusPackageId: string;
  onFocusConsumed: () => void;
}) {
  const draft = usePersistedDraft("models", undefined, { tab: "catalog", q: "", cat: "全部", scroll: 0 });
  const [installed, setInstalled] = useState<Set<string>>(new Set());
  const [sizeBytes, setSizeBytes] = useState<Record<string, number | undefined>>(() =>
    Object.fromEntries(families.flatMap(f => f.packages.map(pkg => [pkg.id, bundledPackageSize(pkg)]))),
  );
  const [tasks, setTasks] = useState<AppTask[]>(() => queue.list());
  const [deletePkg, setDeletePkg] = useState<{ family: ModelFamily; pkg: ModelPackage } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importPackageId, setImportPackageId] = useState("");
  const [linksPkg, setLinksPkg] = useState<ModelPackage | null>(null);
  const [expanded, setExpanded] = useState<string>("");
  const listRef = useRef<HTMLDivElement>(null);
  const packageRefs = useRef(new Map<string, HTMLDivElement>());
  const refreshGeneration = useRef(0);
  const completedDownloads = tasks.filter(task => task.kind === "download" && task.status === "completed").map(task => task.id).join(",");

  const cats = useMemo(() => {
    const s = new Set<string>(["全部"]);
    for (const f of families) if (f.category) s.add(f.category);
    return [...s];
  }, []);

  useEffect(() => queue.subscribe(setTasks), []);

  useEffect(() => {
    void refreshInstalled();
  }, [props.status.healthy, props.settings.paths.modelsRoot, completedDownloads]);

  useEffect(() => {
    const el = listRef.current;
    if (!el || !draft.ready) return;
    el.scrollTop = Number(draft.data.scroll || 0);
  }, [draft.ready]);

  useEffect(() => {
    if (!draft.ready || !props.focusPackageId) return;
    const target = packageById(props.focusPackageId);
    if (!target) return;
    draft.patch({ tab: "catalog", q: "", cat: "全部" });
    setExpanded(target.family.family);
  }, [draft.ready, props.focusPackageId]);

  useEffect(() => {
    if (!draft.ready || !props.focusPackageId || draft.data.tab !== "catalog" || draft.data.q || draft.data.cat !== "全部") return;
    const target = packageRefs.current.get(props.focusPackageId);
    if (!target) return;
    target.scrollIntoView({ block: "center" });
    props.onFocusConsumed();
  }, [draft.ready, props.focusPackageId, expanded, draft.data.tab, draft.data.q, draft.data.cat, props.onFocusConsumed]);

  async function refreshInstalled() {
    const generation = ++refreshGeneration.current;
    const found = await collectInstalledIds(
      props.settings.paths.modelsRoot,
      families.flatMap((f) => f.packages),
    );
    if (generation !== refreshGeneration.current) return;
    setInstalled(found);
    if (props.status.healthy) {
      try {
        const sizes = await packageSizes();
        if (generation !== refreshGeneration.current) return;
        setSizeBytes(previous => ({ ...previous, ...Object.fromEntries((sizes.data ?? [])
          .filter(row => row.size_bytes != null && Number.isFinite(row.size_bytes) && row.size_bytes > 0)
          .map(row => [row.id, row.size_bytes!])) }));
      } catch {
        /* ui management optional */
      }
    }
  }

  const shown = families.filter((f) => {
    if (draft.data.tab === "installed" && !f.packages.some((p) => installed.has(p.id))) return false;
    if (draft.data.cat !== "全部" && f.category !== draft.data.cat) return false;
    if (draft.data.q && !`${f.display_name} ${f.family} ${f.tasks.join(" ")}`.toLowerCase().includes(String(draft.data.q).toLowerCase())) return false;
    return f.packages.length > 0;
  });

  function install(pkg: ModelPackage, resume = false) {
    enqueueModelDownload(pkg, props.settings, props.status, { resume });
    void ensureCompanionsForModel(pkg, props.settings)
      .then(packages => { if (packages.length) props.onNotice(companionNotice(packages)); })
      .catch(() => undefined);
  }

  function openImport(pkg?: ModelPackage) {
    setImportPackageId(pkg?.id || "");
    setImportOpen(true);
  }

  async function copyLinks(pkg: ModelPackage) {
    const text = modelDownloadLinkText(pkg);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      props.onNotice(`已复制 ${modelDownloadLinks(pkg).length} 个下载链接`);
    } catch (err) {
      props.onNotice(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function removePackage(_family: ModelFamily, pkg: ModelPackage) {
    // 本地模型不在引擎的包管理器里，而且可能正被加载着（文件被占用就删不掉），先卸干净
    if (isLocalModelId(pkg.id) && props.status.healthy) {
      try {
        await unloadAll();
      } catch {
        /* 没有加载过也无所谓 */
      }
    }
    let apiOk = false;
    if (props.status.uiManagement) {
      try {
        await deletePackage(pkg.id);
        apiOk = true;
      } catch (err) {
        props.onNotice(`包管理器删除失败，仅移除该包独占文件：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!apiOk) {
      await removeExclusivePackageFiles(families, pkg, props.settings.paths.modelsRoot, {
        removePath: (path) => native.removePath(path),
        listDir: (path) => native.listDir(path),
      });
    }
    if (isLocalModelId(pkg.id)) await unregisterLocalModel(pkg.id);
    await refreshInstalled();
    props.onNotice(`已删除 ${pkg.display_name || pkg.id}`);
  }

  const verify = smallVerifyPackages();
  const activeDownloadCount = tasks.filter(isActiveModelDownload).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-3 flex items-center gap-3 border-b border-border pb-3">
        <div className="inline-flex rounded-[8px] border border-border bg-muted/60 p-1" aria-label="模型范围">
          <button type="button" className={`min-h-[30px] rounded-[6px] px-3 text-[13px] transition-colors ${draft.data.tab === "installed" ? "bg-card font-medium text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"}`} aria-pressed={draft.data.tab === "installed"} onClick={() => draft.patch({ tab: "installed" })}>
            已安装
          </button>
          <button type="button" className={`min-h-[30px] rounded-[6px] px-3 text-[13px] transition-colors ${draft.data.tab === "catalog" ? "bg-card font-medium text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"}`} aria-pressed={draft.data.tab === "catalog"} onClick={() => draft.patch({ tab: "catalog" })}>
            模型目录
          </button>
        </div>
        <div className="flex min-w-0 items-center gap-3 text-[12px] text-muted-foreground">
          <span>{shown.length} 个模型族</span>
          <span className="flex items-center gap-1">
            <PackageCheck className="size-3.5 text-success" />
            {installed.size} 个已安装版本
          </span>
          {activeDownloadCount > 0 && (
            <span className="flex items-center gap-1 text-primary">
              <Download className="size-3.5" />
              {activeDownloadCount} 个下载中
            </span>
          )}
        </div>
        <Button variant="outline" className="ml-auto" onClick={() => openImport()}>
          <Upload className="size-3.5" />
          导入本地模型
        </Button>
      </div>
      <div className="mb-[14px] grid grid-cols-[minmax(0,1fr)_140px] gap-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input className="pl-9" value={String(draft.data.q)} onChange={(e) => draft.patch({ q: e.target.value })} placeholder="搜索名称、模型族或任务" />
        </div>
        <AppSelect value={String(draft.data.cat)} onValueChange={(cat) => draft.patch({ cat })} items={cats.map((c) => ({ value: c, label: categoryLabel(c) }))} />
      </div>
      {verify.length > 0 && (
        <p className="mb-2 text-[12px] text-muted-foreground">
          第一次使用？先装一个小模型试试：{verify.map((v) => v.family.display_name || v.pkg.display_name || v.pkg.id).join("、")}
        </p>
      )}
      {draft.error && <p role="status" className="mb-2 text-[12px] text-warning">{draft.error}</p>}
      <div
        ref={listRef}
        className="tool-scroll min-h-0 flex-1"
        onScroll={(e) => draft.patch({ scroll: (e.target as HTMLDivElement).scrollTop })}
      >
        <div className="grid gap-2.5">
          {shown.length === 0 && (
            <div className="ad-empty">
              <Box className="ad-empty-icon" />
              <p>{draft.data.tab === "installed" ? "还没有检测到已安装的模型" : "没有匹配的模型"}</p>
              <p className="text-[12px]">
                {draft.data.tab === "installed"
                  ? "也可以在右上角「导入本地模型」接进已下载好的文件，或登记你自己的微调 GGUF"
                  : "安装状态按模型目录中的完整文件判定"}
              </p>
            </div>
          )}
          {shown.map((f) => {
            const rec = recommendedPackage(f);
            const anyInstalled = f.packages.filter((p) => installed.has(p.id));
            const open = expanded === f.family;
            return (
              <article
                key={f.family}
                className={`grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 overflow-hidden rounded-[8px] border bg-card transition-colors ${
                  open ? "border-primary/35 shadow-md" : "border-border hover:border-border-strong"
                }`}
              >
                <div className="pl-3.5">
                  <ModelAvatar
                    option={{
                      title: f.display_name || f.family,
                      logo: LOGOS[f.family] ? `/${LOGOS[f.family]}` : undefined,
                    }}
                  />
                </div>
                <button
                  type="button"
                  className="ad-model-family-heading grid min-w-0 gap-1 py-3 text-left"
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? "" : f.family)}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <strong className="truncate text-[14px] font-semibold">{f.display_name}</strong>
                    {anyInstalled.length > 0 && (
                      <span className="shrink-0 text-[12px] text-success">
                        已安装 {anyInstalled.length}
                      </span>
                    )}
                  </span>
                  <span className="truncate text-[12px] text-muted-foreground" title={f.description}>
                    {f.description || `${f.packages.length} 个可用版本`}
                  </span>
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {(f.tasks.length ? f.tasks : [f.category]).slice(0, 3).map((t) => (
                      <span key={t} className="ad-chip">{f.tasks.length ? taskLabel(t) : categoryLabel(t)}</span>
                    ))}
                    {(f.tasks.length ? f.tasks : [f.category]).length > 3 && (
                      <span className="ad-chip">+{(f.tasks.length ? f.tasks : [f.category]).length - 3}</span>
                    )}
                    <span className="text-[12px] text-muted-foreground">{f.packages.length} 个版本</span>
                  </span>
                </button>
                <div className="flex items-center gap-2.5 pr-3.5">
                  {rec && <RatingGroup option={modelRatings({ ...rec, sizeBytes: bundledPackageSize(rec) ?? undefined })} />}
                  <Button
                    variant="ghost"
                    size="icon"
                    title={open ? "收起版本" : "展开版本"}
                    aria-label={open ? `收起 ${f.display_name} 版本` : `展开 ${f.display_name} 版本`}
                    onClick={() => setExpanded(open ? "" : f.family)}
                  >
                    <ChevronDown className={`transition-transform ${open ? "rotate-180" : ""}`} />
                  </Button>
                </div>
                {open && (
                  <div className="col-span-full border-t border-border bg-muted/25 px-3.5">
                    {f.packages.map((pkg, index) => {
                      const ready = installed.has(pkg.id);
                      const pkgSize = sizeBytes[pkg.id] ?? bundledPackageSize(pkg) ?? localModelSizeFor(pkg.id);
                      const task = tasks.find(task => task.kind === "download" && task.snapshot.packageId === pkg.id &&
                        task.snapshot.downloadKey === modelDownloadKey(props.settings.paths.modelsRoot, pkg));
                      const active = task && isActiveModelDownload(task);
                      const resumable = task && ["failed", "cancelled", "interrupted", "paused"].includes(task.status);
                      return (
                        <div key={pkg.id} ref={node => { if (node) packageRefs.current.set(pkg.id, node); else packageRefs.current.delete(pkg.id); }}
                          onContextMenu={(event) => openContextMenu(event, { label: `${pkg.display_name || pkg.id} 的操作`, entries: [
                            active && { id: "pause", label: "暂停下载", icon: Pause, disabled: task.status === "pausing" || task.status === "cancelling", run: () => queue.requestPause(task.id) },
                            !active && !ready && pkg.download?.kind !== "unsupported" && { id: "install", label: resumable ? "继续下载" : "下载", icon: Download, disabled: !props.settings.paths.modelsRoot, run: () => install(pkg, Boolean(resumable)) },
                            !active && !ready && { id: "import", label: "导入本地文件…", icon: Upload, run: () => openImport(pkg) },
                            ready && { id: "folder", label: "打开模型目录", icon: FolderOpen, run: () => void native.openPath(packageLocalDir(props.settings.paths.modelsRoot, pkg)).catch(reportError) },
                            "separator",
                            pkg.download?.kind !== "unsupported" && { id: "links", label: "查看下载链接…", icon: Link2, run: () => setLinksPkg(pkg) },
                            { id: "copy-id", label: "复制模型 ID", icon: Copy, run: () => copyText(pkg.id, "已复制模型 ID") },
                            "separator",
                            ready && { id: "remove", label: "删除模型…", icon: Trash2, danger: true, run: () => setDeletePkg({ family: f, pkg }) },
                          ] })}
                          className={`grid grid-cols-[minmax(240px,1fr)_auto_auto] items-center gap-3 py-2.5 ${index > 0 ? "border-t border-border/80" : ""}`}>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="min-w-0 truncate text-[13px] font-medium">{pkg.display_name || pkg.id}</span>
                              {isLocalModelId(pkg.id) && <span className="ad-chip shrink-0" title="本地导入的微调模型">本地</span>}
                              {pkg.id === rec?.id && <span className="ad-chip ad-chip-primary shrink-0">推荐</span>}
                            </div>
                            <p className="mt-0.5 truncate text-[12px] text-muted-foreground" title={pkg.id}>
                              {pkg.precision || pkg.format || "默认精度"} · {pkg.id}
                            </p>
                            {task && !ready && task.status !== "completed" && (
                              <div role="status" className={`mt-1 text-[12px] ${task.status === "failed" ? "text-destructive" : "text-primary"}`}>
                                <p className="break-all">
                                  {task.status === "queued" ? "等待下载" : task.status === "pausing" ? "正在暂停" : task.status === "paused" ? "下载已暂停" : task.status === "cancelling" ? "正在取消" :
                                    task.status === "failed" ? `下载失败：${task.error || "请重试"}` :
                                    task.status === "cancelled" ? "已取消下载" : task.status === "interrupted" ? "下载已中断" :
                                    task.downloadMessage || "正在准备下载"}
                                  {task.status === "running" && task.downloadPercent != null ? ` · ${task.downloadPercent.toFixed(1)}%` : ""}
                                </p>
                                {task.status === "running" && (
                                  <progress aria-label={`${pkg.display_name || pkg.id} 下载进度`} className="mt-1 h-1 w-full accent-primary" max={100} value={task.downloadPercent} />
                                )}
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-3">
                            <RatingGroup option={modelRatings({ ...pkg, sizeBytes: pkgSize ?? undefined })} />
                            <span
                              className="w-[92px] shrink-0 text-right text-[12px] tabular-nums text-secondary"
                              title="模型包大小包含共享文件；已下载的文件可复用。"
                            >
                              {pkgSize ? formatBytes(pkgSize) : "大小未知"}
                            </span>
                          </div>
                          <div className="flex min-w-[156px] justify-end gap-1.5">
                            {active ? (
                              <Button variant="outline" disabled={task.status === "pausing" || task.status === "cancelling"} onClick={() => queue.requestPause(task.id)}>
                                <Pause />
                                {task.status === "pausing" ? "正在暂停" : task.status === "cancelling" ? "正在取消" : "暂停"}
                              </Button>
                            ) : ready ? (
                              <>
                                <span className="ad-chip ad-chip-success self-center">已安装</span>
                                <Button variant="outline" size="icon" title="打开模型目录" aria-label="打开模型目录" onClick={() => void native.openPath(packageLocalDir(props.settings.paths.modelsRoot, pkg))}>
                                  <FolderOpen />
                                </Button>
                                <Button variant="outline" size="icon" title="删除模型" aria-label="删除模型" onClick={() => setDeletePkg({ family: f, pkg })}>
                                  <Trash2 />
                                </Button>
                              </>
                            ) : pkg.download?.kind === "unsupported" ? (
                              <>
                                <span className="ad-chip shrink-0 self-center" title={pkg.download.reason || "没有公开下载地址"}>仅本地</span>
                                <Button variant="outline" onClick={() => openImport(pkg)}>
                                  <Upload />
                                  导入
                                </Button>
                              </>
                            ) : (
                              <>
                                <Button variant="outline" size="icon" title="查看并复制下载链接" aria-label="查看并复制下载链接" onClick={() => setLinksPkg(pkg)}>
                                  <Link2 />
                                </Button>
                                <Button variant="outline" size="icon" title="导入外部下载文件" aria-label="导入外部下载文件" onClick={() => openImport(pkg)}>
                                  <Upload />
                                </Button>
                                <Button onClick={() => install(pkg, Boolean(resumable))} disabled={!props.settings.paths.modelsRoot}>
                                  <Download />
                                  {resumable ? "继续" : "下载"}
                                </Button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
            );
          })}
        </div>
        <p className="mt-3 text-[12px] text-muted-foreground">
          模型目录在设置中修改。
          <button type="button" className="ml-2 text-primary" onClick={props.onGoSettings}>
            打开设置
          </button>
        </p>
      </div>
      <ModelImportDialog
        open={importOpen}
        modelsRoot={props.settings.paths.modelsRoot}
        installed={installed}
        preferredPackageId={importPackageId || undefined}
        onOpenChange={(open) => {
          setImportOpen(open);
          if (!open) setImportPackageId("");
        }}
        onImported={() => void refreshInstalled()}
        onNotice={props.onNotice}
      />
      <Dialog open={Boolean(linksPkg)} onOpenChange={(open) => { if (!open) setLinksPkg(null); }}>
        <DialogContent className="w-[min(720px,calc(100%-32px))]">
          <DialogTitle>{linksPkg?.display_name || linksPkg?.id} 下载链接</DialogTitle>
          <DialogDescription>
            {linksPkg?.download?.kind === "external_files"
              ? `${modelDownloadLinks(linksPkg).length} 个必需文件。可直接使用软件内置下载，也可交给 IDM 等外部下载器，完成后再导入。`
              : linksPkg ? `${modelDownloadLinks(linksPkg).length} 个必需文件，可交给任意支持 HTTP 的下载器。` : ""}
          </DialogDescription>
          <div className="tool-scroll grid max-h-[48vh] gap-2 overflow-y-auto pr-1">
            {(linksPkg ? modelDownloadLinks(linksPkg) : []).map((item) => (
              <div key={item.file} className="grid grid-cols-[minmax(0,1fr)_34px] gap-2">
                <div className="min-w-0 rounded-[8px] border border-border bg-muted/40 px-2.5 py-2">
                  <p className="truncate text-[13px] font-medium" title={item.file}>{item.name}</p>
                  <p className="truncate text-[12px] text-muted-foreground" title={item.url}>{item.url}</p>
                </div>
                <Button
                  variant="outline"
                  size="icon"
                  title={`复制 ${item.name} 的下载链接`}
                  aria-label={`复制 ${item.name} 的下载链接`}
                  onClick={() => void navigator.clipboard.writeText(item.url).then(
                    () => props.onNotice(`已复制 ${item.name} 的下载链接`),
                    (err) => props.onNotice(`复制失败：${err instanceof Error ? err.message : String(err)}`),
                  )}
                >
                  <Copy />
                </Button>
              </div>
            ))}
          </div>
          {linksPkg?.download?.kind === "external_files" && (
            <div className="grid gap-2 rounded-[8px] border border-border bg-muted/30 p-2.5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-[13px] font-medium">IDM 下载命令</p>
                  <p className="text-[12px] text-muted-foreground">可选方案：逐行运行，只添加当前文件，不启动其他排队任务。</p>
                </div>
                <Button
                  variant="outline"
                  onClick={() => {
                    if (!linksPkg) return;
                    const commands = modelDownloadIdmCommandText(linksPkg, packageLocalDir(props.settings.paths.modelsRoot, linksPkg));
                    void navigator.clipboard.writeText(commands).then(
                      () => props.onNotice("已复制 IDM 下载命令"),
                      err => props.onNotice(`复制失败：${err instanceof Error ? err.message : String(err)}`),
                    );
                  }}
                >
                  <Copy />
                  复制 IDM 命令
                </Button>
              </div>
              <pre className="tool-scroll max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-[6px] bg-card px-2 py-1.5 text-[11px] leading-4 text-muted-foreground">
                {modelDownloadIdmCommandText(linksPkg, packageLocalDir(props.settings.paths.modelsRoot, linksPkg))}
              </pre>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => {
              const pkg = linksPkg;
              setLinksPkg(null);
              if (pkg) openImport(pkg);
            }}>
              <Upload />
              导入已下载文件
            </Button>
            <Button onClick={() => { if (linksPkg) void copyLinks(linksPkg); }}>
              <Copy />
              复制全部
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(deletePkg)} onOpenChange={(open) => { if (!open) setDeletePkg(null); }}>
        <DialogContent>
          <DialogTitle>删除模型包</DialogTitle>
          <DialogDescription>
            只移除 {deletePkg?.pkg.id} 独占的文件。同一目录下的其他量化不会被删除。
          </DialogDescription>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDeletePkg(null)}>
              取消
            </Button>
            <Button
              variant="outline"
              onClick={async () => {
                if (!deletePkg) return;
                await removePackage(deletePkg.family, deletePkg.pkg);
                setDeletePkg(null);
              }}
            >
              删除该包
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
