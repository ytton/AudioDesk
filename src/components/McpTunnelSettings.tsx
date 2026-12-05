import { Check, Copy, Globe, Info, Loader2, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { native, onEvent } from "@/lib/native";
import type { McpTunnelStatus } from "@/lib/types";

export function McpTunnelSettings({ serviceRunning }: { serviceRunning: boolean }) {
  const [status, setStatus] = useState<McpTunnelStatus | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [copied, setCopied] = useState<"url" | "config" | null>(null);

  useEffect(() => {
    let disposed = false;
    let receivedEvent = false;
    let off: (() => void) | undefined;
    void (async () => {
      const unlisten = await onEvent<McpTunnelStatus>("mcp-tunnel-status", (next) => {
        receivedEvent = true;
        if (!disposed) { setStatus(next); setError(""); setCopied(null); }
      });
      if (disposed) { unlisten(); return; }
      off = unlisten;
      const next = await native.mcpTunnelStatus();
      if (!disposed && !receivedEvent) setStatus(next);
    })().catch((e: unknown) => { if (!disposed) setError(String(e)); });
    return () => { disposed = true; off?.(); };
  }, []);

  const busy = status?.phase === "starting" || status?.phase === "downloading";
  const running = status?.phase === "running";
  const active = busy || running;
  const failure = error || status?.error || "";
  const progress = status?.totalBytes
    ? ` ${Math.floor(status.downloadedBytes / status.totalBytes * 100)}%`
    : "";
  const message = failure ? "连接失败" : running ? "HTTPS 连接已就绪"
    : status?.phase === "downloading" ? `正在下载官方组件…${progress}`
    : busy ? "正在生成并验证连接…" : "未开启";

  async function toggle() {
    setPending(true);
    setError("");
    setCopied(null);
    try {
      if (active) await native.mcpTunnelStop();
      else await native.mcpTunnelStart();
      setStatus(await native.mcpTunnelStatus());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setPending(false); }
  }

  async function copy(kind: "url" | "config") {
    if (!status?.url) return;
    const value = kind === "url" ? status.url : JSON.stringify({
      mcpServers: { audiodesk: { type: "http", url: status.url } },
    }, null, 2);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      window.setTimeout(() => setCopied(null), 1500);
    } catch { setError("无法写入剪贴板，请手动选中并复制地址"); }
  }

  return (
    <div className="mt-4 border-t border-border pt-4" aria-label="临时 HTTPS MCP 连接">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Globe className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="text-[13px] font-medium">临时 HTTPS 连接</span>
          <span tabIndex={0} className="text-muted-foreground"
            title="通过 Cloudflare 免费临时隧道连接远程 AI，无需账号或域名。首次开启自动下载并校验官方组件；地址含本次访问密钥，请仅交给可信客户端。停止、修改 MCP 设置或退出软件后失效，再次开启会生成新地址。"
            aria-label="临时 HTTPS 连接说明">
            <Info className="size-3.5" aria-hidden="true" />
          </span>
        </div>
        <Button variant="outline" size="sm" onClick={() => void toggle()}
          disabled={pending || (!active && (!serviceRunning || status === null))}
          title={!active && !serviceRunning ? "请先开启 MCP 服务" : undefined}>
          {busy || pending ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            : active ? <Square className="size-3.5" aria-hidden="true" />
            : <Globe className="size-3.5" aria-hidden="true" />}
          {active ? "停止连接" : "生成 HTTPS 地址"}
        </Button>
      </div>
      <p className={`mt-2 text-[12px] ${failure ? "text-destructive" : running ? "text-success" : "text-muted-foreground"}`}
        role="status" title={failure || undefined}>
        {message}{failure && <span className="ml-1 inline-flex align-middle" aria-label={failure}><Info className="size-3.5" /></span>}
      </p>
      {running && status?.url && (
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
          <Input aria-label="私密 HTTPS MCP 地址" readOnly value={status.url}
            className="min-w-0 flex-[1_1_16rem] font-mono text-[12px]" onFocus={(e) => e.currentTarget.select()} />
          <Button variant="outline" size="sm" onClick={() => void copy("url")}>
            {copied === "url" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied === "url" ? "已复制" : "复制地址"}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void copy("config")}>
            {copied === "config" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied === "config" ? "已复制" : "复制配置"}
          </Button>
        </div>
      )}
    </div>
  );
}
