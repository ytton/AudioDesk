import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

export const SHORTCUTS: { group: string; items: [string, string][] }[] = [
  { group: "全局", items: [
    ["Ctrl K", "搜索页面、操作、作品与音色"],
    ["Ctrl 1 – 9", "按侧栏从上到下切换页面"],
    ["Ctrl ,", "打开设置"],
    ["Ctrl B", "收起或展开侧栏"],
    ["Ctrl J", "打开或关闭 AI 助手"],
    ["Ctrl /", "查看快捷键"],
    ["Ctrl Shift Q", "退出 AudioDesk"],
  ] },
  { group: "播放", items: [
    ["空格", "播放或暂停当前声音"],
    ["← / →", "波形获得焦点时，后退或前进 5 秒"],
  ] },
  { group: "语音创作", items: [["Ctrl Enter", "提交生成"]] },
];

export function ShortcutsDialog(props: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={props.open} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <DialogContent>
        <DialogTitle>键盘快捷键</DialogTitle>
        <DialogDescription className="sr-only">AudioDesk 支持的全部快捷键</DialogDescription>
        <div className="grid gap-4">
          {SHORTCUTS.map((section) => (
            <section key={section.group}>
              <h3 className="mb-1 text-[12px] text-muted-foreground">{section.group}</h3>
              <dl className="sd-shortcuts">
                {section.items.map(([keys, label]) => (
                  <div key={keys}>
                    <dt>{label}</dt>
                    <dd>{keys.split(" ").map((key, index) => ["–", "/"].includes(key) && index > 0 && index < keys.split(" ").length - 1 ? <span key={index}>{key}</span> : <kbd key={index}>{key}</kbd>)}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
