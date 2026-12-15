import { Check, Copy, Loader2, PlugZap } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { McpTunnelSettings } from "@/components/McpTunnelSettings";
import { native, onEvent } from "@/lib/native";
import type { McpSettings } from "@/lib/types";

interface McpStatus {
  running: boolean;
  port: number | null;
  error: string | null;
  host?: string | null;
  lanIp?: string | null;
}

export function McpSettingsSection(props: { value: McpSettings; onChange: (mcp: McpSettings) => void }) {
  const mcp = props.value;
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let disposed = false;
    let off: (() => void) | null = null;
    void native
      .mcpStatus()
      .then((s) => {
        if (!disposed) setStatus(s);
      })
      .catch(() => undefined);
    void onEvent<McpStatus>("mcp-status", (s) => setStatus(s)).then((f) => {
      if (disposed) f();
      else off = f;
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, []);

  const host = mcp.host || "127.0.0.1";
  const lan = host !== "127.0.0.1" && host !== "::1";
  const wildcard = host === "0.0.0.0" || host === "::";
  const displayHost = wildcard ? (status?.lanIp || "127.0.0.1") : host.includes(":") ? `[${host}]` : host;
  const url = `http://${displayHost}:${mcp.port}/mcp`;
  const agentConfig = JSON.stringify(
    { mcpServers: { audiodesk: { type: "http", url, ...(lan ? { headers: { Authorization: `Bearer ${mcp.accessToken || ""}` } } : {}) } } },
    null,
    2,
  );

  return (
    <section className="ad-panel ad-setting-block">
      <h3 className="mb-3 text-[14px] font-medium">对外 MCP 服务</h3>
      <div className="ad-setting-row">
        <div className="grid min-w-0 gap-[3px]">
          <span>允许外部 AI 调用（MCP）</span>
          <span className="text-[12px] text-muted-foreground">
            Claude、Codex 等 AI 可提交配音、转录等任务，与界面任务共用队列
          </span>
        </div>
        <Switch checked={mcp.enabled} onCheckedChange={(v) => props.onChange({ ...mcp, enabled: v })} />
      </div>
      <label className="ad-field mt-3">
        <span>监听 IP</span>
        <Input value={host} placeholder="127.0.0.1 / 0.0.0.0"
          onChange={(e) => props.onChange({ ...mcp, host: e.target.value.trim() })} />
        <span className="text-[12px] text-muted-foreground">127.0.0.1 仅本机；0.0.0.0 允许 IPv4 局域网访问，也可填写指定网卡 IP。</span>
      </label>
      {lan && (
        <label className="ad-field mt-3">
          <span>局域网访问密钥</span>
          <div className="flex gap-2">
            <Input type="password" autoComplete="off" value={mcp.accessToken || ""}
              onChange={(e) => props.onChange({ ...mcp, accessToken: e.target.value })} />
            <Button variant="outline" onClick={() => props.onChange({ ...mcp, accessToken: crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "") })}>生成密钥</Button>
          </div>
          <span className="text-[12px] text-muted-foreground">至少 32 位；远程客户端通过 Authorization: Bearer 发送。配置示例包含密钥，请妥善保管。</span>
        </label>
      )}
      <label className="ad-field mt-3">
        <span>端口</span>
        <Input
          type="number"
          value={String(mcp.port)}
          onChange={(e) => props.onChange({ ...mcp, port: Number(e.target.value) || 8788 })}
        />
      </label>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {status?.running ? (
          <p className="flex items-center gap-1.5 text-[12px] text-success">
            <PlugZap className="size-3.5" aria-hidden="true" />
            服务运行中 · {status.host || host}:{status.port}（{lan ? "局域网需访问密钥" : "仅本机"}）
          </p>
        ) : status?.error ? (
          <p className="text-[12px] text-destructive">{status.error}</p>
        ) : mcp.enabled ? (
          <p className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            正在启动…
          </p>
        ) : (
          <p className="text-[12px] text-muted-foreground">服务未开启</p>
        )}
      </div>
      {lan && (
        <p className="mt-2 text-[12px] text-muted-foreground">
          {wildcard
            ? `0.0.0.0 为全网卡监听，不能直接作为连接地址；本机连接可用 127.0.0.1${status?.lanIp ? `，局域网/虚拟机可用 ${status.lanIp}` : ""}。`
            : "HTTP 适用于可信局域网或本机连接。"}
        </p>
      )}
      <div className="mt-2 rounded-[8px] border border-border bg-soft p-2.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[12px] text-secondary">agent 配置示例（通用 JSON 格式）</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void navigator.clipboard?.writeText(agentConfig).then(
                () => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                },
                () => undefined,
              );
            }}
          >
            {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
            {copied ? "已复制" : "复制"}
          </Button>
        </div>
        <pre className="mt-1.5 overflow-x-auto whitespace-pre pb-1 font-mono text-[11px] leading-relaxed text-muted-foreground select-text">{agentConfig}</pre>
        <p className="mt-1.5 break-all text-[11px] text-muted-foreground">
          Claude Code 可用：<code className="font-mono select-text">claude mcp add --transport http audiodesk {url}{lan ? ` --header "Authorization: Bearer ${mcp.accessToken || "<访问密钥>"}"` : ""}</code>
        </p>
      </div>
      <McpTunnelSettings serviceRunning={mcp.enabled && status?.running === true} />
    </section>
  );
}
