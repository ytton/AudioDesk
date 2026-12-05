import { Loader2, PlugZap, RefreshCw } from "lucide-react";
import { useState } from "react";
import { AppSelect } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { native } from "@/lib/native";
import type { AiSettings } from "@/lib/types";

export function AiSettingsSection(props: { value: AiSettings; onChange: (ai: AiSettings) => void }) {
  const ai = props.value;
  const [models, setModels] = useState<string[]>(ai.model ? [ai.model] : []);
  const [fetching, setFetching] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const ready = !!ai.baseUrl && !!ai.apiKey;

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

  return (
    <section className="ad-panel ad-setting-block">
      <h3 className="mb-3 text-[14px] font-medium">AI 助手</h3>
      <label className="ad-field">
        <span>API 地址</span>
        <Input
          value={ai.baseUrl}
          placeholder="https://api.openai.com/v1 或任意 OpenAI 兼容服务"
          onChange={(e) => props.onChange({ ...ai, baseUrl: e.target.value })}
        />
      </label>
      <label className="ad-field mt-3">
        <span>API 密钥</span>
        <Input
          type="password"
          value={ai.apiKey}
          placeholder="sk-…"
          onChange={(e) => props.onChange({ ...ai, apiKey: e.target.value })}
        />
      </label>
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
          <span>允许 AI 调用软件功能</span>
          <span className="text-[12px] text-muted-foreground">
            开启后对话面板中的 AI 可直接提交配音、克隆、音乐、转录、增强等任务并查询进度；关闭则只做纯文字问答
          </span>
        </div>
        <Switch checked={ai.toolsEnabled} onCheckedChange={(v) => props.onChange({ ...ai, toolsEnabled: v })} />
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
    </section>
  );
}
