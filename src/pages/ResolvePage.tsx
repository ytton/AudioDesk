import {
  AudioLines,
  AudioWaveform,
  Clapperboard,
  Clock3,
  FileAudio,
  Info,
  ListChecks,
  Loader2,
  Music4,
  PlugZap,
  RefreshCw,
  Subtitles,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ModelPickerSelect, type ModelPickerOption } from "@/components/ModelPickerSelect";
import { Player } from "@/components/Player";
import { TaskResultsPanel } from "@/components/TaskResultsPanel";
import { Button } from "@/components/ui/button";
import { usePersistedDraft } from "@/lib/drafts";
import { bundledPackageSize, recommendedPackage } from "@/lib/catalog";
import { modelsForOperation } from "@/lib/modelDefaults";
import { modelRatings } from "@/lib/modelRating";
import LOGOS_RAW from "@/data/model-logos.json";
const LOGOS = LOGOS_RAW as Record<string, string>;
import { aiChatReady } from "@/lib/llm";
import { native } from "@/lib/native";
import { queue } from "@/lib/queue";
import {
  resolveTimelineInfo,
  runResolveMusicMap,
  runResolveSeparate,
  runResolveSubtitle,
  type ResolveClipInfo,
  type ResolveTimelineInfo,
} from "@/lib/resolveApi";
import type { AppTask, ModelFamily, Settings } from "@/lib/types";
import { useInstalledModels } from "@/lib/useInstalledModels";
import { useModelSelection } from "@/lib/useModelSelection";
import { formatBytes } from "@/lib/utils";

interface PingResult {
  ok: boolean;
  version?: string;
  scriptVersion?: number;
  scriptCurrent?: number;
}

/** 模型家族 + 量化包 → 模型卡选项：已安装优先，再按家族推荐包在前；友好名做主标题，家族/量化/大小做副标题，附速度/质量参考评级与厂商 logo */
function modelPickerOptions(families: ModelFamily[], installed: ReadonlySet<string>): ModelPickerOption[] {
  return families
    .flatMap((family) => {
      const recommendedId = recommendedPackage(family)?.id;
      return [...family.packages]
        .sort((a, b) => {
          const ia = installed.has(a.id) ? 0 : 1;
          const ib = installed.has(b.id) ? 0 : 1;
          if (ia !== ib) return ia - ib;
          if (a.id === recommendedId) return -1;
          if (b.id === recommendedId) return 1;
          return 0;
        })
        .map((pkg) => {
          const installedFlag = installed.has(pkg.id);
          const size = bundledPackageSize(pkg);
          const meta = [family.display_name, pkg.precision || pkg.format || "", size ? formatBytes(size) : ""]
            .filter(Boolean)
            .join(" · ");
          return {
            value: pkg.id,
            title: pkg.display_name || pkg.id,
            subtitle: meta,
            installed: installedFlag,
            logo: LOGOS[family.family] ? `/${LOGOS[family.family]}` : undefined,
            ...modelRatings({ ...pkg, sizeBytes: size ?? undefined }),
          };
        });
    })
    .sort((a, b) => {
      const ia = a.installed ? 0 : 1;
      const ib = b.installed ? 0 : 1;
      return ia - ib;
    });
}

/** 帧号 → mm:ss.cc，比裸秒数更接近时间线读数习惯 */
function timecode(frame: number, fps: number): string {
  const total = Math.max(0, frame) / fps;
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
}

/** 时间线元信息胶囊：图标 + 单行截断文本，用于顶部状态条 */
function Meta(props: { icon: LucideIcon; children: string; title?: string }) {
  const Icon = props.icon;
  return (
    <span
      className="inline-flex min-w-0 max-w-[220px] items-center gap-1.5 rounded-[6px] bg-muted px-1.5 py-[3px] text-[11px] leading-none text-secondary"
      title={props.title ?? props.children}
    >
      <Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="truncate">{props.children}</span>
    </span>
  );
}

export function ResolvePage(props: { settings: Settings; onNotice: (m: string) => void; onNeedModel: (packageId: string) => void }) {
  const asrModels = useMemo(() => modelsForOperation("asr"), []);
  const sepModels = useMemo(() => modelsForOperation("separate"), []);
  const { installed: asrInstalled, ready: asrReady } = useInstalledModels(props.settings.paths.modelsRoot, asrModels);
  const { installed: sepInstalled, ready: sepReady } = useInstalledModels(props.settings.paths.modelsRoot, sepModels);
  const draft = usePersistedDraft("davinci", undefined, {
    asr: { familyId: "", packageId: "", modelDefault: "" },
    sep: { familyId: "", packageId: "", modelDefault: "" },
  });
  const asrSel = useModelSelection(
    asrModels, asrInstalled, draft.data.asr, props.settings.modelDefaults?.asr || "", draft.ready && asrReady,
    (sel) => draft.patch({ asr: sel }),
  );
  const sepSel = useModelSelection(
    sepModels, sepInstalled, draft.data.sep, props.settings.modelDefaults?.separate || "", draft.ready && sepReady,
    (sel) => draft.patch({ sep: sel }),
  );

  // 连接状态机：checking 初始检测中；连续失败 2 次才降级 offline，避免单次超时造成状态跳变
  const [conn, setConn] = useState<"checking" | "online" | "offline">("checking");
  const [everConnected, setEverConnected] = useState(false);
  const [ping, setPing] = useState<PingResult | null>(null);
  const failCount = useRef(0);

  const [info, setInfo] = useState<ResolveTimelineInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [localLlmReady, setLocalLlmReady] = useState(false);

  useEffect(() => {
    void native.localLlmStatus().then((st) => setLocalLlmReady(st.ready)).catch(() => setLocalLlmReady(false));
  }, [props.settings]);

  const aiReady = aiChatReady(props.settings.ai, localLlmReady);

  const outdated = conn === "online" && ping?.scriptVersion !== ping?.scriptCurrent;

  const refreshConn = useCallback(async () => {
    try {
      const r = await native.resolvePing();
      failCount.current = 0;
      setPing(r);
      setConn("online");
      setEverConnected(true);
    } catch {
      failCount.current += 1;
      if (failCount.current >= 2) setConn("offline");
    }
  }, []);

  useEffect(() => {
    void refreshConn();
    const timer = setInterval(() => void refreshConn(), 5000);
    return () => clearInterval(timer);
  }, [refreshConn]);

  const refreshInfo = useCallback(async () => {
    setLoadingInfo(true);
    try {
      setInfo(await resolveTimelineInfo());
    } catch (err) {
      setInfo({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoadingInfo(false);
    }
  }, []);

  useEffect(() => {
    if (conn === "online" && !info) void refreshInfo();
  }, [conn, info, refreshInfo]);

  async function installScript() {
    setInstalling(true);
    try {
      const path = await native.resolveInstallScript();
      await native.openPath(path);
      props.onNotice("脚本已安装并打开所在目录。请在达芬奇 Workspace → Scripts → Comp 中运行 AudioDesk Bridge。");
    } catch (err) {
      props.onNotice(`安装脚本失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setInstalling(false);
    }
  }

  function makeSubtitle(clip: ResolveClipInfo) {
    if (!asrSel.pkg) {
      props.onNotice("请先在上方选择字幕（转录）模型");
      return;
    }
    if (!asrInstalled.has(asrSel.pkg.id)) {
      props.onNeedModel(asrSel.pkg.id);
      return;
    }
    const fps = info?.fps || 25;
    queue.enqueue(
      "davinci",
      `字幕 · ${clip.name}`,
      {
        kind: "subtitle",
        file: clip.path,
        clipName: clip.name,
        fps,
        start: clip.start,
        clipEnd: clip.clipEnd,
        leftOffset: clip.leftOffset,
        packageId: asrSel.pkg.id,
        asrPackageId: asrSel.pkg.id,
      },
      (task, signal) => runResolveSubtitle(task, signal, props.settings),
    );
  }

  function separateVocals(clip: ResolveClipInfo, trackIndex: number) {
    if (!sepSel.pkg) {
      props.onNotice("请先在上方选择人声分离模型");
      return;
    }
    if (!sepInstalled.has(sepSel.pkg.id)) {
      props.onNeedModel(sepSel.pkg.id);
      return;
    }
    const fps = info?.fps || 25;
    queue.enqueue(
      "davinci",
      `分离人声 · ${clip.name}`,
      {
        kind: "separate",
        file: clip.path,
        clipName: clip.name,
        fps,
        start: clip.start,
        clipEnd: clip.clipEnd,
        leftOffset: clip.leftOffset,
        trackIndex,
        packageId: sepSel.pkg.id,
        sepPackageId: sepSel.pkg.id,
      },
      (task, signal) => runResolveSeparate(task, signal, props.settings),
    );
  }

  function analyzeMusic(clip: ResolveClipInfo) {
    if (!aiReady) {
      props.onNotice("音乐分析需要大模型：请到 设置 → AI 助手 一键安装内置本地模型，或填写外部/本机接口");
      return;
    }
    if (!sepSel.pkg || !sepInstalled.has(sepSel.pkg.id)) {
      props.onNotice("请先在上方选择并安装人声分离模型（用来判断有没有人在唱）");
      if (sepSel.pkg) props.onNeedModel(sepSel.pkg.id);
      return;
    }
    if (!asrSel.pkg || !asrInstalled.has(asrSel.pkg.id)) {
      props.onNotice("请先在上方选择并安装字幕（转录）模型（用来提取歌词）");
      if (asrSel.pkg) props.onNeedModel(asrSel.pkg.id);
      return;
    }
    const fps = info?.fps || 25;
    queue.enqueue(
      "davinci",
      `音乐分析 · ${clip.name}`,
      {
        kind: "musicmap",
        file: clip.path,
        clipName: clip.name,
        fps,
        start: clip.start,
        clipEnd: clip.clipEnd,
        leftOffset: clip.leftOffset,
        timelineStart: info?.startFrame ?? 0,
        sepPackageId: sepSel.pkg.id,
        asrPackageId: asrSel.pkg.id,
      },
      (task, signal) => runResolveMusicMap(task, signal, props.settings),
    );
  }

  const asrReady_ = !!asrSel.pkg && asrInstalled.has(asrSel.pkg.id);
  const sepReady_ = !!sepSel.pkg && sepInstalled.has(sepSel.pkg.id);
  const missingModels = [!asrReady_ ? "字幕" : "", !sepReady_ ? "分离" : ""].filter(Boolean);

  const fps = info?.fps || 25;
  const tracks = (info?.audioTracks ?? []).filter((track) => track.clips.length > 0);
  const clipCount = tracks.reduce((count, track) => count + track.clips.length, 0);
  const totalSeconds = tracks.reduce(
    (sum, track) => sum + track.clips.reduce((acc, clip) => acc + Math.max(0, clip.clipEnd - clip.start) / fps, 0),
    0,
  );

  /* ────────────── 首次使用：安装引导（仅从未连接过时显示） ────────────── */
  if (conn === "offline" && !everConnected) {
    return (
      <div className="grid min-h-0 flex-1 place-items-center">
        <div className="grid w-full max-w-[460px] gap-5 rounded-[16px] border border-border bg-card px-8 py-7 shadow-[0_1px_2px_rgba(16,24,40,0.04),0_12px_32px_rgba(16,24,40,0.06)]">
          <div className="flex items-center gap-3">
            <span className="grid size-11 shrink-0 place-items-center rounded-[12px] bg-gradient-to-br from-[#2f74f0] to-[#1b5ed4] text-white shadow-[0_4px_12px_rgba(36,107,233,0.28)]">
              <Clapperboard className="size-5" aria-hidden="true" />
            </span>
            <div className="grid gap-1">
              <h3 className="text-[15px] font-semibold leading-tight">连接 DaVinci Resolve</h3>
              <p className="text-[12px] leading-tight text-muted-foreground">两步完成联动，之后本页会自动连接</p>
            </div>
          </div>
          <ol className="grid gap-2.5">
            <li className="flex gap-2.5">
              <span className="grid size-5 shrink-0 place-items-center rounded-full bg-accent text-[11px] font-semibold text-accent-foreground">1</span>
              <p className="text-[12px] leading-relaxed text-secondary">
                点击下方按钮安装桥接脚本，脚本会复制到达芬奇的脚本目录并打开所在文件夹。
              </p>
            </li>
            <li className="flex gap-2.5">
              <span className="grid size-5 shrink-0 place-items-center rounded-full bg-accent text-[11px] font-semibold text-accent-foreground">2</span>
              <p className="text-[12px] leading-relaxed text-secondary">
                在达芬奇菜单 Workspace → Scripts → Comp 中运行一次 AudioDesk Bridge（每次启动达芬奇后运行一次，脚本常驻后台）。
              </p>
            </li>
          </ol>
          <div className="flex items-center justify-between gap-3 border-t border-border pt-4">
            <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <PlugZap className="size-3.5 shrink-0" aria-hidden="true" />
              正在等待达芬奇连接…
            </span>
            <Button disabled={installing} onClick={() => void installScript()}>
              {installing ? "安装中…" : "安装达芬奇脚本"}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="ad-work">
      <section className="ad-panel ad-input-panel">
        {/* ── 连接状态条 ── */}
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1.5">
            <span className="flex min-w-0 items-center gap-2">
              <span
                className={`size-2 shrink-0 rounded-full ${
                  conn === "online"
                    ? "bg-success shadow-[0_0_0_3px_rgba(23,163,110,0.15)]"
                    : conn === "checking"
                      ? "animate-pulse bg-[#8a94a2]"
                      : "bg-warning shadow-[0_0_0_3px_rgba(237,153,45,0.15)]"
                }`}
                aria-hidden="true"
              />
              <span className="truncate text-[13px] font-medium">
                {conn === "online"
                  ? `已连接 DaVinci Resolve${ping?.version ? ` ${ping.version}` : ""}`
                  : conn === "checking"
                    ? "正在检测达芬奇连接…"
                    : everConnected
                      ? "连接中断，正在重试…"
                      : "未连接"}
              </span>
            </span>
            {conn === "online" && info?.ok && (
              <>
                {info.projectName && <Meta icon={Clapperboard}>{info.projectName}</Meta>}
                <Meta icon={AudioLines}>{info.name ?? "当前时间线"}</Meta>
                <Meta icon={Clock3}>{`${fps} fps`}</Meta>
                <Meta icon={ListChecks}>{`${clipCount} 个片段`}</Meta>
              </>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {outdated && (
              <Button size="sm" disabled={installing} onClick={() => void installScript()}>
                {installing ? "更新中…" : "更新脚本"}
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={conn !== "online" || loadingInfo} onClick={() => void refreshInfo()}>
              {loadingInfo ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              刷新时间线
            </Button>
          </div>
        </div>

        {/* ── 模型工具行：容器够宽时左右并排，窄时上下两行 ── */}
        <div className="@container shrink-0 border-b border-border bg-result px-4 py-3">
          <div className="grid gap-x-3 gap-y-2.5 @[560px]:grid-cols-2">
            <label className="grid min-w-0 gap-1.5">
              <span className="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-muted-foreground">
                <Subtitles className="size-3.5 shrink-0" aria-hidden="true" />
                字幕模型
              </span>
              <ModelPickerSelect
                value={draft.data.asr.packageId}
                options={modelPickerOptions(asrModels, asrInstalled)}
                onChange={(id) => draft.patch({ asr: { familyId: asrModels.find(f => f.packages.some(p => p.id === id))?.family || "", packageId: id, modelDefault: draft.data.asr.modelDefault } })}
                placeholder="选择转录模型"
              />
            </label>
            <label className="grid min-w-0 gap-1.5">
              <span className="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-muted-foreground">
                <AudioWaveform className="size-3.5 shrink-0" aria-hidden="true" />
                分离模型
              </span>
              <ModelPickerSelect
                value={draft.data.sep.packageId}
                options={modelPickerOptions(sepModels, sepInstalled)}
                onChange={(id) => draft.patch({ sep: { familyId: sepModels.find(f => f.packages.some(p => p.id === id))?.family || "", packageId: id, modelDefault: draft.data.sep.modelDefault } })}
                placeholder="选择人声分离模型"
              />
            </label>
            {missingModels.length > 0 && (
              <p className="flex items-start gap-1.5 rounded-[8px] border border-warning/25 bg-warning/[0.06] px-2.5 py-1.5 text-[11px] leading-relaxed text-warning @[560px]:col-span-2">
                <PlugZap className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                <span>{missingModels.join(" / ")}模型尚未选择或未安装，点击对应操作按钮时会提示下载。</span>
              </p>
            )}
            {!aiReady && (
              <p className="flex items-start gap-1.5 rounded-[8px] border border-warning/25 bg-warning/[0.06] px-2.5 py-1.5 text-[11px] leading-relaxed text-warning @[560px]:col-span-2">
                <PlugZap className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                <span>「音乐分析」需要大模型：可在 设置 → AI 助手 一键下载免费内置本地模型，或填写外部 API。</span>
              </p>
            )}
          </div>
        </div>

        {/* ── 时间线片段 ── */}
        <div className="ad-form tool-scroll">
          {conn !== "online" ? (
            <p className="py-10 text-center text-[12px] text-muted-foreground">
              {everConnected ? "连接中断，正在重试…（时间线内容暂不可用）" : "正在检测达芬奇连接…"}
            </p>
          ) : !info || !info.ok ? (
            <p className="py-10 text-center text-[12px] text-muted-foreground">{info?.error || "正在读取时间线…"}</p>
          ) : tracks.length === 0 ? (
            <div className="ad-empty h-full">
              <FileAudio className="ad-empty-icon" aria-hidden="true" />
              <p>时间线上没有带片段的音频轨</p>
              <p className="text-[12px]">在达芬奇里添加音频片段后点「刷新时间线」</p>
            </div>
          ) : (
            <>
              {tracks.map((track) => (
                <section key={track.index} className="grid gap-2">
                  <div className="flex items-center gap-2 px-0.5">
                    <AudioLines className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="text-[12px] font-semibold tracking-wide text-secondary">{track.name}</span>
                    <span className="rounded-full bg-muted px-1.5 py-px text-[11px] tabular-nums leading-[15px] text-muted-foreground">
                      {track.clips.length}
                    </span>
                  </div>
                  <div className="grid gap-2">
                    {track.clips.map((clip, index) => {
                      const hasFile = !!clip.path;
                      const duration = Math.max(0, clip.clipEnd - clip.start) / fps;
                      return (
                        <article
                          key={`${clip.name}-${index}`}
                          className="flex items-center gap-3 rounded-[10px] border border-border/80 bg-card py-2.5 pl-3 pr-2.5 shadow-[0_1px_2px_rgba(16,24,40,0.04)] transition-[border-color,box-shadow] hover:border-[#d3dbe6] hover:shadow-[0_4px_14px_rgba(16,24,40,0.07)]"
                        >
                          <span className="grid size-9 shrink-0 place-items-center rounded-[9px] bg-accent text-primary">
                            <FileAudio className="size-4" aria-hidden="true" />
                          </span>
                          <div className="grid min-w-0 flex-1 gap-[3px]">
                            <p className="truncate text-[13px] font-medium leading-snug" title={clip.name}>
                              {clip.name}
                            </p>
                            <p
                              className={`truncate text-[11px] leading-snug ${hasFile ? "text-muted-foreground" : "text-warning"}`}
                              title={clip.path}
                            >
                              {hasFile ? clip.path : "无源文件（生成的音频）"}
                            </p>
                            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-snug tabular-nums text-muted-foreground/80">
                              <Clock3 className="size-3 shrink-0" aria-hidden="true" />
                              <span className="whitespace-nowrap">
                                {timecode(clip.start, fps)} – {timecode(clip.clipEnd, fps)}
                              </span>
                              <span className="whitespace-nowrap">时长 {duration.toFixed(2)}s</span>
                            </p>
                          </div>
                          {/* 按钮竖排：文字区留足宽度，窄窗口也不会把标题挤成两行 */}
                          <div className="flex w-[104px] shrink-0 flex-col gap-1.5">
                            <Button size="sm" className="w-full justify-center" disabled={!hasFile} onClick={() => makeSubtitle(clip)}>
                              <Subtitles aria-hidden="true" />
                              生成字幕
                            </Button>
                            <Button size="sm" variant="outline" className="w-full justify-center" disabled={!hasFile} onClick={() => separateVocals(clip, track.index)}>
                              <AudioWaveform aria-hidden="true" />
                              分离人声
                            </Button>
                            <Button size="sm" variant="ghost" className="w-full justify-center" disabled={!hasFile} onClick={() => analyzeMusic(clip)}>
                              <Music4 aria-hidden="true" />
                              音乐分析
                            </Button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </section>
              ))}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border pt-2.5 text-[11px] leading-relaxed text-muted-foreground/80">
                <span className="flex items-center gap-1.5">
                  <Info className="size-3 shrink-0" aria-hidden="true" />
                  字幕按片段在时间线上的位置自动对位并导入字幕轨；分离后人声留在原片段位置，伴奏落到下方新建的音频轨；音乐分析先用本地分离/转写模型提取人声与歌词，再由大模型判断前奏/主歌/副歌/间奏/桥段/尾奏，并把 loop 段打成紫色标记。
                </span>
                {clipCount > 0 && (
                  <span className="tabular-nums">
                    共 {clipCount} 个片段 · 总时长 {totalSeconds.toFixed(1)}s
                  </span>
                )}
              </div>
            </>
          )}
        </div>
      </section>
      <TaskResultsPanel scope="davinci" title="达芬奇任务" footer="字幕导入字幕轨 · 人声原位替换 · 音乐结构写字幕轨与标记" onRetry={retryUnavailable} onNotice={props.onNotice}>
        {(task) => <DavinciResult task={task} />}
      </TaskResultsPanel>
    </div>
  );
}

function retryUnavailable() {
  /* 达芬奇任务暂不支持一键重试，失败后可在片段上重新发起 */
}

function DavinciResult({ task }: { task: AppTask }) {
  // 标题、状态、错误、时间等信息由任务卡片外壳统一呈现，这里只补充结果内容
  return (
    <div className="grid gap-1.5 border-t border-border pt-2">
      {task.textResult && (
        <p className="min-w-0 break-words text-[12px] leading-snug text-secondary">{task.textResult}</p>
      )}
      {task.detail && task.detail.length > 0 && (
        <ul className="grid gap-0.5 border-t border-border/70 pt-1.5 text-[11.5px] leading-snug tabular-nums text-muted-foreground">
          {task.detail.map((line, index) => (
            <li key={index} className="truncate" title={line}>{line}</li>
          ))}
        </ul>
      )}
      {(task.audioUrl || task.resultDir) && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {task.audioUrl && <Player src={task.audioUrl} compact />}
          {task.resultDir && (
            <button
              type="button"
              className="shrink-0 px-0 text-[12px] text-primary hover:underline"
              onClick={() => void native.openPath(task.resultDir!)}
            >
              打开结果目录
            </button>
          )}
        </div>
      )}
    </div>
  );
}
