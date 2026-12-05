import { useEffect } from "react";
import { aiToolDescriptors, executeAiTool } from "./aiTools";
import { native, onEvent } from "./native";

interface McpCallEvent {
  id: number;
  op: string;
  tool: string;
  arguments: unknown;
}

/**
 * MCP 桥接：Rust 侧 MCP 服务器收到 tools/list / tools/call 后发 "mcp-call" 事件，
 * 这里用与内置 AI 助手相同的执行器处理，再把结果回填给等待中的 HTTP 请求。
 */
export function useMcpBridge() {
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void (async () => {
      const off = await onEvent<McpCallEvent>("mcp-call", (e) => {
        void (async () => {
          let result: { ok: boolean; value?: unknown; error?: string };
          if (e.op === "list") {
            result = { ok: true, value: aiToolDescriptors() };
          } else {
            const args = e.arguments && typeof e.arguments === "object" ? (e.arguments as Record<string, unknown>) : {};
            result = await executeAiTool(e.tool, args);
          }
          if (disposed) return;
          try {
            await native.mcpBridgeComplete(e.id, result);
          } catch {
            /* 原生侧已超时释放时可忽略 */
          }
        })();
      });
      if (disposed) off();
      else unlisten = off;
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
