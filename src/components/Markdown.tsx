import { Check, Copy } from "lucide-react";
import { memo, useState, type ReactNode } from "react";
import remarkGfm from "remark-gfm";
import ReactMarkdown from "react-markdown";

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const el = document.createElement("textarea");
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    document.execCommand("copy");
    el.remove();
  }
}

async function openExternal(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  try {
    // Tauri 环境用系统浏览器打开，避免 webview 内导航离开应用
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function childOf(children: ReactNode): { className?: string; text: string } {
  const child = Array.isArray(children) ? children[0] : children;
  if (child && typeof child === "object" && "props" in child) {
    const props = (child as { props?: { className?: string; children?: ReactNode } }).props ?? {};
    const inner = props.children;
    const text = typeof inner === "string" ? inner : Array.isArray(inner) ? inner.filter((s) => typeof s === "string").join("") : "";
    return { className: props.className, text };
  }
  return { text: "" };
}

function CodeBlock(props: { lang?: string; text: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="my-2 overflow-hidden rounded-[8px] border border-[#2c3543] bg-[#1f2733]">
      <div className="flex items-center justify-between border-b border-[#2c3543] px-2.5 py-1">
        <span className="font-mono text-[11px] text-[#8b98ab]">{props.lang || "代码"}</span>
        <button
          type="button"
          className="flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] text-[#8b98ab] transition-colors hover:bg-[#2c3543] hover:text-white"
          onClick={() => {
            void copyText(props.text).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="tool-scroll overflow-x-auto px-2.5 py-2 font-mono text-[12px] leading-relaxed text-[#e6edf3] select-text">
        {props.children}
      </pre>
    </div>
  );
}

/** 聊天气泡内的 Markdown 渲染：表格 / 列表 / 代码块 / 链接等按 AI 输出习惯排版 */
export const Markdown = memo(function Markdown(props: { text: string }) {
  return (
    <div className="break-words text-[13px] leading-relaxed">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p className="my-1.5 first:mt-0 last:mb-0">{children}</p>,
          h1: ({ children }) => <h1 className="mb-1 mt-2.5 text-[14px] font-medium first:mt-0">{children}</h1>,
          h2: ({ children }) => <h2 className="mb-1 mt-2.5 text-[14px] font-medium first:mt-0">{children}</h2>,
          h3: ({ children }) => <h3 className="mb-1 mt-2 text-[13px] font-medium first:mt-0">{children}</h3>,
          h4: ({ children }) => <h4 className="mb-1 mt-2 text-[13px] font-medium first:mt-0">{children}</h4>,
          ul: ({ children }) => <ul className="my-1.5 list-disc pl-5 first:mt-0 last:mb-0">{children}</ul>,
          ol: ({ children }) => <ol className="my-1.5 list-decimal pl-5 first:mt-0 last:mb-0">{children}</ol>,
          li: ({ children }) => <li className="my-0.5 marker:text-secondary">{children}</li>,
          a: ({ href, children }) => (
            <a
              href={href}
              className="text-primary underline underline-offset-2"
              onClick={(e) => {
                e.preventDefault();
                if (href) void openExternal(href);
              }}
            >
              {children}
            </a>
          ),
          blockquote: ({ children }) => (
            <blockquote className="my-1.5 border-l-2 border-border pl-2.5 text-muted-foreground first:mt-0 last:mb-0">{children}</blockquote>
          ),
          hr: () => <hr className="my-2 border-border" />,
          img: ({ src, alt }) => (typeof src === "string" ? <img src={src} alt={alt ?? ""} className="my-1.5 max-h-48 rounded-[6px]" loading="lazy" /> : null),
          table: ({ children }) => (
            <div className="tool-scroll my-2 overflow-x-auto rounded-[8px] border border-border">
              <table className="w-full border-collapse text-[12px]">{children}</table>
            </div>
          ),
          th: ({ children }) => <th className="border-b border-border bg-muted px-2 py-1 text-left font-medium">{children}</th>,
          td: ({ children }) => <td className="border-b border-border px-2 py-1 last:border-b-0 [&:last-child]:border-b-0">{children}</td>,
          code: ({ className, children }) => {
            if (className?.includes("language-")) {
              // 块级代码由外层 pre 处理包装，这里保持原样
              return <code className={`${className} font-mono`}>{children}</code>;
            }
            return <code className="rounded-[5px] bg-muted px-1 py-px font-mono text-[12px]">{children}</code>;
          },
          pre: ({ children }) => {
            const { className, text } = childOf(children);
            const lang = /language-([\w-]+)/.exec(className ?? "")?.[1];
            return <CodeBlock lang={lang} text={text}>{children}</CodeBlock>;
          },
        }}
      >
        {props.text}
      </ReactMarkdown>
    </div>
  );
});
