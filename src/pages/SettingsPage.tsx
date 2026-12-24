import { Loader2 } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { ModelCredit } from "@/components/ModelCredit";
import { Button } from "@/components/ui/button";
import { AppearanceSettings } from "@/components/AppearanceSettings";
import { AiSettingsSection } from "@/components/AiSettingsSection";
import { DefaultModelsSettings } from "@/components/DefaultModelsSettings";
import { McpSettingsSection } from "@/components/McpSettingsSection";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { formatBytes } from "@/lib/utils";
import { appUpdate, useAppUpdate } from "@/lib/appUpdate";
import { native } from "@/lib/native";
import { unloadAll } from "@/lib/engineApi";
import { engineVersionKey, pickEngineUpdateDest } from "@/lib/engineUpdate";
import { beginOperation, formatFaultCopy, subscribeFaults, type FaultRecord } from "@/lib/faults";
import type { SettingsSectionId } from "@/lib/settingsSections";
import type { EngineProbe, EngineRelease, HardwareInfo, ResourceSample, ServiceStatus, Settings } from "@/lib/types";

export function SettingsPage(props: {
  section: SettingsSectionId;
  settings: Settings;
  onSettings: (s: Settings) => void;
  status: ServiceStatus;
  probe: EngineProbe | null;
  hardware: HardwareInfo | null;
  sample: ResourceSample | null;
  logs: string[];
  progress: string;
  engineDownloading: boolean;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  onCheckUpdate: () => void;
  onOpenAppUpdate: () => void;
  onDownloadEngine: (url: string, dest: string) => void;
  onDeleteEngine: (dir: string) => Promise<void>;
  onAttach: () => void;
  onSwitchEngine?: (dir: string) => void;
  onRefreshSample: () => void;
  notice?: string;
  diagnostics?: boolean;
}) {
  const s = props.settings;
  const [release, setRelease] = useState<EngineRelease | null>(null);
  const [assetUrl, setAssetUrl] = useState("");
  const [autoStartReg, setAutoStartReg] = useState("");
  const [locals, setLocals] = useState<EngineProbe[]>([]);
  const [runMsg, setRunMsg] = useState("");
  const [faults, setFaults] = useState<FaultRecord[]>([]);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [appVersion, setAppVersion] = useState("");
  const update = useAppUpdate();

  useEffect(() => {
    void native.getAppInfo().then((info) => setAppVersion(info.version || "")).catch(() => undefined);
  }, []);

  useEffect(() => {
    void native.autostartStatus().then((st) => setAutoStartReg(st.command ?? (st.enabled ? "已启用" : "未启用")));
  }, [s.autoStart, s.silentStart]);

  useEffect(() => {
    void native.listLocalEngines().then(setLocals).catch(() => setLocals([]));
  }, [s.engine.activeVersionDir, s.engine.installRoot, props.probe?.path, props.probe?.version]);

  useEffect(() => subscribeFaults((_open, _current, all) => setFaults(all)), []);

  function patch(p: Partial<Settings> | ((prev: Settings) => Settings)) {
    const next = typeof p === "function" ? p(s) : { ...s, ...p };
    props.onSettings(next);
  }

  const currentVersion = props.probe?.version ?? "";
  const upToDate =
    !!release && !!engineVersionKey(currentVersion) && engineVersionKey(currentVersion) === engineVersionKey(release.tag);
  const canUpdate = !!assetUrl && !upToDate;

  return (
    <div className="tool-scroll min-h-0 flex-1 pr-2">
      <div className="max-w-[820px]">
      {s.configWarning && (
        <p className="mb-3 rounded-[6px] bg-warning-soft px-3 py-2 text-[12px] text-warning">{s.configWarning}</p>
      )}
      {props.section === "general" && (
      <section className="ad-panel ad-setting-block">
        <Row
          label={`AudioDesk ${appVersion}`}
          desc={update.error || (update.phase === "checking" ? "正在检查更新…"
            : update.info ? `有新版 ${update.info.version}`
            : update.upToDate ? "已是最新版" : "从 GitHub 发布页获取新版")}
        >
          {update.info && update.phase !== "checking" ? (
            <Button size="sm" onClick={props.onOpenAppUpdate}>查看更新</Button>
          ) : (
            <Button variant="outline" size="sm" disabled={update.phase === "checking"} onClick={() => void appUpdate.check()}>检查更新</Button>
          )}
        </Row>
        <Row label="自动检查更新" desc="启动后和使用期间在后台检查，有新版时在侧栏提示，不会自动安装">
          <Switch checked={s.autoCheckUpdate !== false} onCheckedChange={(v) => patch({ ...s, autoCheckUpdate: v })} />
        </Row>
        <Row label="开机自启动" desc="登录 Windows 后启动当前用户的 AudioDesk">
          <Switch checked={s.autoStart} onCheckedChange={(v) => patch({ ...s, autoStart: v })} />
        </Row>
        <Row label="静默启动" desc="启动后进入托盘，不展示主窗口。可与开机自启动独立组合">
          <Switch checked={s.silentStart} onCheckedChange={(v) => patch({ ...s, silentStart: v })} />
        </Row>
        <Row label="关闭窗口隐藏到托盘" desc="标题栏关闭和 Alt+F4 隐藏窗口，任务继续">
          <Switch checked={s.closeToTray} onCheckedChange={(v) => patch({ ...s, closeToTray: v })} />
        </Row>
        <Row label="完成后通知" desc="窗口隐藏或非前台时通知任务完成">
          <Switch checked={s.notifyOnComplete} onCheckedChange={(v) => patch({ ...s, notifyOnComplete: v })} />
        </Row>
        <Row label="优先使用国内镜像下载" desc="下载模型（hf-mirror.com）与引擎/更新（GitHub 加速）时优先走国内镜像，失败自动回退官方源">
          <Switch checked={s.preferChinaMirror !== false} onCheckedChange={(v) => patch({ ...s, preferChinaMirror: v })} />
        </Row>
        <p className="break-all pt-2 text-[12px] text-muted-foreground">注册表命令：{autoStartReg || "未写入"}</p>
      </section>
      )}

      {props.section === "appearance" && <AppearanceSettings />}

      {props.section === "engine" && (
      <>
      <section className="ad-panel ad-setting-block">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-[14px] font-medium">audio.cpp</h3>
          <span className="ad-chip">
            {props.probe ? props.probe.version || "已接入" : "待连接"}
          </span>
        </div>
        <label className="ad-field">
          <span>活动安装目录</span>
          <div className="flex gap-2">
            <Input readOnly value={s.engine.activeVersionDir} placeholder="尚未安装或接入" />
            <Button variant="outline" onClick={props.onAttach}>
              接入
            </Button>
          </div>
        </label>
        <p className="mt-2 text-[12px] text-muted-foreground">
          客户端 {appVersion || "0.1.2"} · 推荐后端 {props.hardware?.recommendedBackend ?? "检测中"} · {props.hardware?.gpus[0]?.name ?? "未检测到 GPU"}
          {props.hardware?.cudaDriver ? ` · 驱动 ${props.hardware.cudaDriver}` : ""}
        </p>
        {props.probe && (
          <p className="mt-1 text-[12px] text-muted-foreground">
            UI 管理：{props.probe.hasUiManagement ? "可用（含 /v1/models/load）" : "此包未包含 --ui-management，模型下载将走 Hugging Face 文件回退"}
            {props.probe.hasModelManagerCli ? " · 含 audiocpp_model_manager" : " · 发行包未带独立 model manager，安装后走服务 API 或文件回退"}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            disabled={checking || props.engineDownloading}
            onClick={() => {
              if (canUpdate && assetUrl) {
                const asset = release?.assets.find((a) => a.url === assetUrl);
                const dest = pickEngineUpdateDest(s.engine.installRoot, release?.tag, asset?.variant);
                props.onDownloadEngine(assetUrl, dest);
                return;
              }
              void (async () => {
                setChecking(true);
                try {
                  const rel = await native.checkUpdate();
                  setRelease(rel);
                  const backend = s.engine.backend === "auto" ? props.hardware?.recommendedBackend ?? "cuda" : s.engine.backend;
                  const asset = await native.recommendAsset(rel, backend);
                  if (asset) setAssetUrl(asset.url);
                  props.onCheckUpdate();
                } catch {
                  // 检查失败原因由 s.engine.lastCheckError 呈现
                } finally {
                  setChecking(false);
                }
              })();
            }}
          >
            {props.engineDownloading
              ? "更新中…"
              : checking
                ? "检查中…"
                : canUpdate
                  ? currentVersion
                    ? "更新"
                    : "下载引擎"
                  : "检查更新"}
          </Button>
          {props.engineDownloading && (
            <Button variant="outline" onClick={() => void native.cancelEngineDownload()}>
              取消下载
            </Button>
          )}
        </div>
        {release && (
          <p className="mt-2 text-[12px] text-muted-foreground">
            {upToDate
              ? `已是最新版本 ${release.tag}`
              : `GitHub 最新 ${release.tag} · ${formatBytes(release.assets.find((a) => a.url === assetUrl)?.size)}${currentVersion ? ` · 当前 ${currentVersion}` : ""}`}
          </p>
        )}
        {s.engine.lastCheckError && <p className="mt-1 text-[12px] text-destructive">上次检查失败：{s.engine.lastCheckError}</p>}
        {props.progress && <p className="mt-2 text-[12px] text-primary">{props.progress}</p>}
        {locals.length > 0 && (
          <div className="mt-3 grid gap-2">
            <span className="text-[12px] text-secondary">本机已安装版本</span>
            {locals.map((eng) => (
              <div key={eng.path} className="flex items-center justify-between gap-3 rounded-[6px] border border-border px-2.5 py-2">
                <div className="grid min-w-0 flex-1 gap-[3px]">
                  <span className="truncate text-[12px] font-medium">{eng.version || "未知版本"}</span>
                  <span className="truncate text-[12px] text-muted-foreground" title={eng.path}>
                    {eng.path}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {eng.path === s.engine.activeVersionDir ? (
                    <span className="text-[12px] text-success">当前</span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!!deleting}
                      onClick={() => void props.onSwitchEngine?.(eng.path)}
                    >
                      切换
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    className="text-destructive hover:text-destructive [&_svg]:size-3.5"
                    disabled={!!deleting && deleting !== eng.path}
                    onClick={() => {
                      if (deleting) return;
                      if (pendingDelete === eng.path) {
                        setPendingDelete(null);
                        setDeleting(eng.path);
                        void props
                          .onDeleteEngine(eng.path)
                          .catch(() => {})
                          .finally(() => {
                            setDeleting(null);
                            void native.listLocalEngines().then(setLocals).catch(() => setLocals([]));
                          });
                      } else {
                        setPendingDelete(eng.path);
                      }
                    }}
                  >
                    {deleting === eng.path ? (
                      <>
                        <Loader2 className="animate-spin" aria-hidden="true" />
                        删除中…
                      </>
                    ) : pendingDelete === eng.path ? (
                      "确认删除"
                    ) : (
                      "删除"
                    )}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      </>
      )}

      {props.section === "storage" && (
      <section className="ad-panel ad-setting-block">
        <PathRow
          label="推理引擎目录"
          desc="更新引擎时在此目录下创建对应的版本目录，旧版本在更新成功后自动删除"
          value={s.engine.installRoot}
          onPick={async () => {
            const p = await native.pickFolder("选择推理引擎存放目录");
            if (p) patch({ ...s, engine: { ...s.engine, installRoot: p } });
          }}
          onOpen={() => void native.openPath(s.engine.installRoot)}
        />
        <PathRow
          label="模型目录"
          value={s.paths.modelsRoot}
          onPick={async () => {
            const p = await native.pickFolder("选择模型目录");
            if (p) patch({ ...s, paths: { ...s.paths, modelsRoot: p } });
          }}
          onOpen={() => void native.openPath(s.paths.modelsRoot)}
        />
        <PathRow
          label="结果目录"
          value={s.paths.resultsDir}
          onPick={async () => {
            const p = await native.pickFolder("选择结果目录");
            if (p) patch({ ...s, paths: { ...s.paths, resultsDir: p } });
          }}
          onOpen={() => void native.openPath(s.paths.resultsDir)}
        />
        <p className="mt-2 text-[12px] text-muted-foreground">共享音色自动使用 {s.paths.voiceDir}，不把临时演示目录当作音色库。</p>
      </section>
      )}

      {props.section === "models" && (
      <DefaultModelsSettings settings={s} onChange={modelDefaults => patch({ modelDefaults })} />
      )}

      {props.section === "ai" && (
      <AiSettingsSection value={s.ai} onChange={(ai) => patch({ ...s, ai })} />
      )}

      {props.section === "mcp" && (
      <McpSettingsSection value={s.mcp} onChange={(mcp) => patch({ ...s, mcp })} />
      )}

      {props.section === "engine" && (
      <section className="ad-panel ad-setting-block">
        <h3 className="mb-3 text-[14px] font-medium">服务与资源</h3>
        <div className="grid grid-cols-2 gap-3">
          <label className="ad-field">
            <span>服务启动</span>
            <AppSelect
              value={s.runtime.autoStartService ? "auto" : "manual"}
              onValueChange={(v) => patch({ ...s, runtime: { ...s.runtime, autoStartService: v === "auto" } })}
              items={[
                { value: "auto", label: "随软件启动 · 模型按需加载" },
                { value: "manual", label: "手动启动" },
              ]}
            />
          </label>
          <label className="ad-field">
            <span>模型释放</span>
            <div className="flex min-h-9 items-center text-[13px]">任务结束后自动卸载</div>
          </label>
        </div>
        <p className="mt-2 text-[12px] text-muted-foreground">
          生成、试听及识别结束后释放模型内存和显存，下次使用时重新加载。
        </p>
        <p className="mt-2 text-[12px] text-muted-foreground">
          状态：{lifecycleLabel(props.status.lifecycle)} {props.status.healthy ? "· 健康" : ""} {props.status.pid ? `· PID ${props.status.pid}` : ""} {props.status.backend}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button onClick={props.onStart} disabled={props.status.lifecycle === "starting" || props.status.lifecycle === "ready"}>
            启动服务
          </Button>
          <Button variant="outline" onClick={props.onStop} disabled={!props.status.pid}>
            停止
          </Button>
          <Button variant="outline" onClick={props.onRestart}>
            重启
          </Button>
          <Button
            variant="outline"
            onClick={() =>
              void unloadAll()
                .then(() => {
                  setRunMsg("已释放已加载模型。正在测量卸载后整卡占用（含其他程序）。");
                  props.onRefreshSample();
                })
                .catch((e) => setRunMsg(e instanceof Error ? e.message : String(e)))
            }
          >
            释放模型
          </Button>
          <Button variant="outline" onClick={props.onRefreshSample}>
            测量资源
          </Button>
        </div>
        {runMsg && <p className="mt-2 text-[12px] text-secondary">{runMsg}</p>}
        {props.sample && (
          <div className="mt-2 grid gap-1 text-[12px] text-muted-foreground">
            <p>
              应用 RSS {formatBytes(props.sample.appRssBytes)} · 引擎进程{" "}
              {props.sample.engineRssBytes != null ? formatBytes(props.sample.engineRssBytes) : "未运行"}
              {props.sample.enginePid ? ` · PID ${props.sample.enginePid}` : ""}
            </p>
            <p>
              整卡 GPU {props.sample.gpuMemoryUsedBytes != null ? formatBytes(props.sample.gpuMemoryUsedBytes) : "不可用"}
              {props.sample.gpuName ? ` · ${props.sample.gpuName}` : ""}
              {props.sample.gpuMemoryScope ? ` · 口径 ${props.sample.gpuMemoryScope}` : ""} （含本机其他程序）
            </p>
            <p>
              引擎进程显存{" "}
              {props.sample.gpuProcessBytes != null ? formatBytes(props.sample.gpuProcessBytes) : "WDDM 未提供进程归因"}
            </p>
            {props.sample.gpuNote && <p>{props.sample.gpuNote}</p>}
          </div>
        )}
        <details className="mt-3">
          <summary className="cursor-pointer text-[12px] text-muted-foreground">高级运行设置</summary>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="ad-field">
              <span>计算后端</span>
              <AppSelect
                value={s.engine.backend}
                onValueChange={(v) => patch({ ...s, engine: { ...s.engine, backend: v } })}
                items={[
                  { value: "auto", label: "自动推荐" },
                  { value: "cuda", label: "CUDA" },
                  { value: "vulkan", label: "Vulkan" },
                  { value: "cpu", label: "CPU" },
                ]}
              />
            </label>
            <label className="ad-field">
              <span>端口</span>
              <Input
                value={String(s.runtime.port)}
                onChange={(e) => patch({ ...s, runtime: { ...s.runtime, port: Number(e.target.value) || 18080 } })}
              />
            </label>
          </div>
        </details>
      </section>
      )}

      {props.section === "logs" && (
      <section className="ad-panel ad-setting-block">
        <h3 className="mb-3 text-[14px] font-medium">日志与关于</h3>
        <div className="mb-3"><ModelCredit family="ace_music" /></div>
        <pre className="tool-scroll max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-[6px] bg-muted p-2 text-[12px] text-secondary">
          {props.logs.slice(-80).join("\n") || "暂无引擎日志"}
        </pre>
        <div className="mt-2 flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void navigator.clipboard.writeText(props.logs.join("\n"))}>
            复制日志
          </Button>
          {props.status.logPath && (
            <Button variant="outline" size="sm" onClick={() => void native.openPath(props.status.logPath)}>
              打开日志文件
            </Button>
          )}
        </div>
        {faults.length > 0 && (
          <div className="mt-3 border-t border-border pt-3">
            <h4 className="text-[12px] text-secondary">软件故障记录</h4>
            <div className="tool-scroll mt-2 max-h-32">
              {faults.slice(0, 12).map((f) => (
                <p key={f.id} className="text-[12px] text-muted-foreground">
                  {new Date(f.lastSeenAt).toLocaleString()} · {f.message}
                  {f.count > 1 ? ` · ${f.count} 次` : ""}
                </p>
              ))}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => void navigator.clipboard.writeText(faults.map((f) => formatFaultCopy(f)).join("\n\n"))}
            >
              复制故障记录
            </Button>
          </div>
        )}
        {props.diagnostics && (
          <div className="mt-3 border-t border-border pt-3">
            <h4 className="text-[12px] text-secondary">验收注入</h4>
            <p className="text-[12px] text-muted-foreground">仅在 AUDIODESK_DIAGNOSTICS=1 时出现，不写入业务数据库。</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  beginOperation();
                  sessionStorage.setItem("audiodesk.injectRenderError", "1");
                  window.dispatchEvent(new Event("audiodesk-inject-render"));
                }}
              >
                测试渲染故障
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  beginOperation();
                  void Promise.reject(new Error("受控异步程序错误"));
                }}
              >
                测试异步故障
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  beginOperation();
                  void native.reportNativeFault("受控原生内部故障", "inject_native_fault");
                }}
              >
                测试原生故障
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  beginOperation();
                  sessionStorage.setItem("audiodesk.injectStorageError", "1");
                  window.dispatchEvent(new Event("audiodesk-inject-storage"));
                }}
              >
                测试储存失效
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  sessionStorage.removeItem("audiodesk.injectRenderError");
                  sessionStorage.removeItem("audiodesk.injectStorageError");
                }}
              >
                关闭诊断注入
              </Button>
            </div>
          </div>
        )}
      </section>
      )}
      </div>
    </div>
  );
}

function Row({ label, desc, children }: { label: string; desc: string; children: ReactNode }) {
  return (
    <div className="ad-setting-row">
      <div className="grid min-w-0 gap-[3px]">
        <span>{label}</span>
        <span className="text-[12px] text-muted-foreground">{desc}</span>
      </div>
      {children}
    </div>
  );
}

function PathRow({
  label,
  desc,
  value,
  onPick,
  onOpen,
}: {
  label: string;
  desc?: string;
  value: string;
  onPick: () => void;
  onOpen: () => void;
}) {
  return (
    <label className="ad-field mt-3">
      <span>{label}</span>
      {desc && <span className="text-[12px] leading-snug text-muted-foreground">{desc}</span>}
      <div className="flex gap-2">
        <Input readOnly value={value} />
        <Button variant="outline" onClick={onPick}>
          选择
        </Button>
        <Button variant="outline" onClick={onOpen}>
          打开
        </Button>
      </div>
    </label>
  );
}

function lifecycleLabel(v: string) {
  const map: Record<string, string> = {
    notInstalled: "未安装",
    stopped: "未启动",
    starting: "启动中",
    ready: "服务就绪",
    loading: "加载模型",
    running: "执行中",
    stopping: "正在停止",
    crashed: "异常退出",
  };
  return map[v] || v;
}
