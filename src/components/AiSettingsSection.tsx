import { ChevronDown, Cpu, Download, FolderOpen, Loader2, PlugZap, RefreshCw, Square, X } from "lucide-react";
import { useEffect, useState } from "react";
import { AppSelect, type SelectBadge } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { aiExternalReady, isLocalBaseUrl } from "@/lib/llm";
import { enqueueLocalLlmSetup, localLlmInstallView } from "@/lib/localLlmInstall";
import { native, onEvent } from "@/lib/native";
import { queue } from "@/lib/queue";
import type { AiSettings, LocalLlmStatus } from "@/lib/types";
import { formatBytes } from "@/lib/utils";

export function AiSettingsSection(props: { value: AiSettings; onChange: (ai: AiSettings) => void }) {
  const ai = props.value;
  const [models, setModels] = useState<string[]>(ai.model ? [ai.model] : []);
  const [fetching, setFetching] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [localStatus, setLocalStatus] = useState<LocalLlmStatus | null>(null);
  const [localMsg, setLocalMsg] = useState<string>("");
  const [localBusy, setLocalBusy] = useState(false);
  const [install, setInstall] = useState(() => localLlmInstallView(queue.list()));

  const ready = Boolean(ai.baseUrl.trim() && (ai.apiKey.trim() || isLocalBaseUrl(ai.baseUrl)));
  const providerMode = ai.providerMode ?? "auto";
  const [externalOpen, setExternalOpen] = useState(providerMode === "external" || Boolean(ai.baseUrl.trim()));
  const selectedPresetId = ai.localModelId || "qwen2_5_3b_q4_k_m";
  const selectedPreset = localStatus?.presets.find((p) => p.id === selectedPresetId) ?? localStatus?.presets[0];

  const refreshLocal = () => {
    void native.localLlmStatus().then(setLocalStatus).catch(() => undefined);
  };

  useEffect(() => {
    refreshLocal();
    let offStatus: (() => void) | null = null;
    void onEvent("local-llm-status", () => refreshLocal()).then((u) => { offStatus = u; });
    return () => {
      offStatus?.();
    };
  }, [ai.localModelId, ai.localCustomGguf, ai.localBackend]);

  useEffect(() => queue.subscribe((tasks) => setInstall(localLlmInstallView(tasks))), []);
  // 部署开始和结束时各刷新一次「已安装 / 未安装」
  useEffect(refreshLocal, [install.activeId]);

  async function pullModels() {
    setFetching(true);
    setResult(null);
    try {
      const list = await native.aiFetchModels(ai.baseUrl, ai.apiKey);
      setModels(list);
      if (!list.includes(ai.model) && list[0]) {
        props.onChange({ ...ai, model: list[0] });
      }
      setResult({ ok: true, text: `已获取 ${list.length} 个模型` });
    } catch (err) {
      setResult({ ok: false, text: `拉取失败：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setFetching(false);
    }
  }

  async function testConnection() {
    setTesting(true);
    setResult(null);
    try {
      const r = await native.aiTestConnection(ai.baseUrl, ai.apiKey, ai.model || undefined);
      setResult({ ok: r.ok, text: r.message });
    } catch (err) {
      setResult({ ok: false, text: `连接失败：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setTesting(false);
    }
  }

  function startLocalInstall() {
    setLocalMsg("");
    try {
      enqueueLocalLlmSetup({
        presetId: selectedPresetId,
        providerMode: providerMode === "external" ? "auto" : providerMode,
        onComplete: () => {
          setLocalMsg("本地文本/翻译模型已就绪");
          refreshLocal();
        },
      });
    } catch (err) {
      setLocalMsg(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section className="ad-panel ad-setting-block">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-[14px] font-medium">AI 助手与翻译引擎</h3>
        <span className="ad-chip">
          {localStatus?.running
            ? `本地运行中 :${localStatus.port}`
            : localStatus?.ready
              ? "本地模型就绪"
              : aiExternalReady(ai)
                ? "外部接口就绪"
                : "待配置"}
        </span>
      </div>

      <label className="ad-field">
        <span>助手和翻译用哪个模型</span>
        <AppSelect
          value={providerMode}
          onValueChange={(v) => {
            if (v === "external") setExternalOpen(true);
            props.onChange({ ...ai, providerMode: v as AiSettings["providerMode"] });
          }}
          items={[
            { value: "auto", label: "自动（填了外部接口就用外部，否则用本地模型）" },
            { value: "local", label: "只用本地模型" },
            { value: "external", label: "只用外部接口" },
          ]}
        />
      </label>

      {providerMode !== "external" && <div className="mt-4 border-t border-border pt-4">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Cpu className="size-4 text-primary" aria-hidden="true" />
            <span className="text-[13px] font-medium">本地模型</span>
          </div>
          <span className="text-[12px] text-muted-foreground">
            {localStatus?.runtimeInstalled
              ? `引擎 ${localStatus.runtimeVersion || "已安装"} · ${localStatus.backend}`
              : "引擎未安装（首次一键自动下载）"}
          </span>
        </div>
        <p className="mb-3 text-[12px] text-muted-foreground">
          免费，不用填密钥。部署好就能用，运行参数按本机显卡自动配置；用到时自动启动，闲置后释放显存。
        </p>

        <div className="grid gap-2.5">
          <label className="ad-field">
            <span>选择模型</span>
            <AppSelect
              value={selectedPresetId}
              onValueChange={(v) => props.onChange({ ...ai, localModelId: v })}
              items={(localStatus?.presets ?? []).map((p): { value: string; label: string; badge: SelectBadge } => ({
                value: p.id,
                label: `${p.name} · ${formatBytes(p.sizeBytes)}`,
                badge: p.installed ? { label: "已安装", tone: "success" } : { label: "未安装", tone: "muted" },
              }))}
              placeholder="选择内置文本/翻译模型"
            />
          </label>
          {selectedPreset && (
            <p className="text-[12px] text-muted-foreground">{selectedPreset.note}</p>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {(install.activeId || !(localStatus?.runtimeInstalled && selectedPreset?.installed)) && (
              <Button disabled={Boolean(install.activeId)} onClick={startLocalInstall}>
                {install.activeId ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Download className="size-4" aria-hidden="true" />}
                {install.activeId ? "正在部署" : localStatus?.runtimeInstalled
                    ? "下载所选模型"
                    : "一键安装引擎并下载模型"}
              </Button>
            )}
            {install.activeId && (
              <Button variant="outline" disabled={install.cancelling} onClick={() => queue.requestCancel(install.activeId!)}>
                <X className="size-4" aria-hidden="true" />
                {install.cancelling ? "正在取消" : "取消"}
              </Button>
            )}
            {localStatus?.ready && !localStatus.running && (
              <Button
                variant="outline"
                disabled={localBusy}
                onClick={() => {
                  setLocalBusy(true);
                  setLocalMsg("正在加载本地模型…");
                  void native.ensureLocalLlmRunning()
                    .then((ep) => {
                      setLocalMsg(`已就绪：${ep.baseUrl}（${ep.backend}）`);
                      refreshLocal();
                    })
                    .catch((err) => setLocalMsg(err instanceof Error ? err.message : String(err)))
                    .finally(() => setLocalBusy(false));
                }}
              >
                {localBusy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <PlugZap className="size-4" aria-hidden="true" />}
                启动预热
              </Button>
            )}
            {localStatus?.running && (
              <Button
                variant="outline"
                onClick={() => {
                  void native.stopLocalLlm().then(() => {
                    setLocalMsg("已停止本地模型并释放显存");
                    refreshLocal();
                  });
                }}
              >
                <Square className="size-3.5" aria-hidden="true" />
                释放显存
              </Button>
            )}
          </div>
          {install.activeId ? (
            <div role="status">
              <p className="text-[12px] text-muted-foreground">
                {install.message}{install.percent === null ? "" : ` ${Math.round(install.percent)}%`}
              </p>
              <span className={`sd-progress${install.percent === null ? " is-indeterminate" : ""}`}>
                <b style={install.percent === null ? undefined : { width: `${install.percent}%` }} />
              </span>
            </div>
          ) : (localMsg || install.error || localStatus?.lastError) && (
            <p className={`text-[12px] ${localMsg ? "text-secondary" : "text-destructive"}`}>
              {localMsg || install.error || localStatus?.lastError}
            </p>
          )}
          <details className="cp-more">
            <summary>高级<ChevronDown aria-hidden="true" /></summary>
            <div className="grid gap-2.5 pt-2">
          <div className="grid grid-cols-2 gap-3">
            <label className="ad-field">
              <span>本地推理后端</span>
              <AppSelect
                value={ai.localBackend ?? "auto"}
                onValueChange={(v) => props.onChange({ ...ai, localBackend: v })}
                items={[
                  { value: "auto", label: "自动检测 GPU/CPU" },
                  { value: "cuda", label: "CUDA" },
                  { value: "vulkan", label: "Vulkan" },
                  { value: "cpu", label: "纯 CPU（不占显存）" },
                ]}
              />
            </label>
            <label className="ad-field">
              <span>闲置自动释放显存</span>
              <AppSelect
                value={String(ai.localIdleUnloadSec ?? 45)}
                onValueChange={(v) => props.onChange({ ...ai, localIdleUnloadSec: Number(v) })}
                items={[
                  { value: "15", label: "15 秒后释放" },
                  { value: "45", label: "45 秒后释放（推荐）" },
                  { value: "180", label: "3 分钟后释放" },
                  { value: "0", label: "保持常驻不自动释放" },
                ]}
              />
            </label>
          </div>
          <label className="ad-field">
            <span>或指定已有本地 .gguf 文件（可选，覆盖上方预设）</span>
            <div className="flex gap-2">
              <Input
                value={ai.localCustomGguf ?? ""}
                placeholder="留空则使用上方选择的内置模型"
                onChange={(e) => props.onChange({ ...ai, localCustomGguf: e.target.value })}
              />
              <Button
                variant="outline"
                onClick={async () => {
                  const picked = await native.pickFile("选择本地 .gguf 模型", [["GGUF 模型", ["gguf"]]]);
                  if (picked) props.onChange({ ...ai, localCustomGguf: picked });
                }}
              >
                <FolderOpen className="size-4" aria-hidden="true" />
                浏览
              </Button>
            </div>
          </label>
              {selectedPreset && <p className="select-text break-all text-[12px] text-muted-foreground">模型位置：{selectedPreset.localPath}</p>}
            </div>
          </details>
        </div>
      </div>}

      <div className="ad-setting-row mt-3">
        <div className="grid min-w-0 gap-[3px]">
          <span>允许 AI 调用软件功能</span>
          <span className="text-[12px] text-muted-foreground">
            开启后对话面板中的 AI 可直接提交配音、克隆、音乐、转录、增强等任务并查询进度；关闭则只做纯文字问答
          </span>
        </div>
        <Switch checked={ai.toolsEnabled} onCheckedChange={(v) => props.onChange({ ...ai, toolsEnabled: v })} />
      </div>

      {providerMode !== "local" && (
        <details className="cp-more mt-3" open={externalOpen} onToggle={(e) => setExternalOpen(e.currentTarget.open)}>
          <summary>使用外部接口<ChevronDown aria-hidden="true" /></summary>
          <div className="pt-2">
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[12px] text-muted-foreground">支持 Ollama、LM Studio 和各类 OpenAI 兼容接口</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  props.onChange({
                    ...ai,
                    baseUrl: "http://127.0.0.1:11434/v1",
                    apiKey: "",
                  })
                }
              >
                填入 Ollama 默认地址
              </Button>
            </div>
            <label className="ad-field">
              <span>API 地址</span>
              <Input
                value={ai.baseUrl}
                placeholder="http://127.0.0.1:11434/v1（Ollama 免密钥）或 https://api.openai.com/v1"
                onChange={(e) => props.onChange({ ...ai, baseUrl: e.target.value })}
              />
            </label>
            <label className="ad-field mt-3">
              <span>API 密钥（本机 Ollama / LM Studio 可留空）</span>
              <Input
                type="password"
                value={ai.apiKey}
                placeholder="本机服务可留空；远程服务填 sk-…"
                onChange={(e) => props.onChange({ ...ai, apiKey: e.target.value })}
              />
            </label>
          </div>
          <label className="ad-field mt-3">
            <span>模型</span>
            <div className="flex gap-2">
              <AppSelect
                value={ai.model}
                onValueChange={(model) => props.onChange({ ...ai, model })}
                items={models.map((m) => ({ value: m, label: m }))}
                placeholder="点击拉取模型列表或手动选择"
                allowEmpty
                emptyLabel="未选择"
                className="min-w-0 flex-1"
              />
              <Button variant="outline" disabled={!ready || fetching} onClick={() => void pullModels()}>
                {fetching ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
                拉取模型
              </Button>
            </div>
          </label>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button variant="outline" disabled={!ready || testing} onClick={() => void testConnection()}>
              {testing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <PlugZap aria-hidden="true" />}
              测试连接
            </Button>
            {result && (
              <p className={`min-w-0 break-words text-[12px] ${result.ok ? "text-success" : "text-destructive"}`}>{result.text}</p>
            )}
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="ad-field">
              <span>最大上下文</span>
              <Input
                type="number"
                value={String(ai.maxContextTokens)}
                onChange={(e) => props.onChange({ ...ai, maxContextTokens: Number(e.target.value) || 0 })}
              />
            </label>
            <label className="ad-field">
              <span>最大输出</span>
              <Input
                type="number"
                value={String(ai.maxOutputTokens)}
                onChange={(e) => props.onChange({ ...ai, maxOutputTokens: Number(e.target.value) || 0 })}
              />
            </label>
          </div>
          <div className="ad-setting-row mt-3">
            <div className="grid min-w-0 gap-[3px]">
              <span>视觉模型</span>
              <span className="text-[12px] text-muted-foreground">开启后可在 AI 对话中附加图片（需模型支持）</span>
            </div>
            <Switch checked={ai.vision} onCheckedChange={(v) => props.onChange({ ...ai, vision: v })} />
          </div>
          <label className="ad-field mt-3">
            <span>思考内容显示</span>
            <AppSelect
              value={ai.thinkingDisplay}
              onValueChange={(v) => props.onChange({ ...ai, thinkingDisplay: v as AiSettings["thinkingDisplay"] })}
              items={[
                { value: "collapsed", label: "折叠显示（默认）" },
                { value: "inline", label: "完整显示" },
                { value: "hidden", label: "不显示" },
              ]}
            />
          </label>
          <label className="ad-field mt-3">
            <span>推理参数映射</span>
            <AppSelect
              value={ai.reasoningParam}
              onValueChange={(v) => props.onChange({ ...ai, reasoningParam: v as AiSettings["reasoningParam"] })}
              items={[
                { value: "effort", label: "reasoning_effort（OpenAI 系）" },
                { value: "thinking", label: "enable_thinking（Qwen3 等）" },
                { value: "budget", label: "thinking 预算（Anthropic 式）" },
              ]}
            />
          </label>
          <p className="mt-2 text-[12px] text-muted-foreground">
            推理等级在 AI 对话面板的输入框上方切换（关闭 / 低 / 中 / 高），按此处所选格式生效：reasoning_effort
            直接取低/中/高；enable_thinking 把任何等级映射为开、关闭映射为 false；thinking 预算按等级映射为 1024 / 4096 /
            16384 tokens。
          </p>
          <p className="mt-2 text-[12px] text-muted-foreground">
            兼容 OpenAI Chat Completions 格式；对话历史按最大上下文自动裁剪，最大输出作为请求的 max_tokens。
          </p>
          </div>
        </details>
      )}
    </section>
  );
}
