import { Captions, ChevronDown } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { FloatingPopover } from "@/components/ui/floating-popover";
import { native } from "@/lib/native";
import { formatSubtitles, parseSrt, SUBTITLE_FORMATS, type SubtitleFormat } from "@/lib/subtitles";
import { resultActionError } from "@/lib/taskResults";
import type { AppTask } from "@/lib/types";

/** 从转录任务留下的 transcript.srt 导出各种字幕；模型没给时间戳时说明原因而不是报错。 */
export function SubtitleExport({ task, onNotice }: { task: AppTask; onNotice: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  if (!task.resultDir) return null;

  async function save(format: SubtitleFormat) {
    setOpen(false);
    try {
      const source = `${task.resultDir}\\transcript.srt`;
      const cues = (await native.pathExists(source)) ? parseSrt(await native.readText(source)) : [];
      if (!cues.length) {
        onNotice("这次转录没有时间戳，不能导出字幕。请换用支持时间戳的转录模型后重试。");
        return;
      }
      const stem = String(task.snapshot.file || "").split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") || "字幕";
      const dest = await native.saveFileDialog("导出字幕", `${stem}.${format}`);
      if (!dest) return;
      await native.writeText(new RegExp(`\\.${format}$`, "i").test(dest) ? dest : `${dest}.${format}`, formatSubtitles(cues, format));
      onNotice(`已导出 ${cues.length} 条${format === "lrc" ? "歌词" : "字幕"}`);
    } catch (error) {
      resultActionError(error, onNotice);
    }
  }

  return (
    <>
      <Button ref={anchor} size="sm" variant="ghost" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Captions />导出字幕<ChevronDown />
      </Button>
      <FloatingPopover open={open} anchor={anchor.current} onClose={() => setOpen(false)} width={236}>
        <div className="sd-menu" role="menu" aria-label="字幕格式">
          {SUBTITLE_FORMATS.map((item) => (
            <button key={item.id} type="button" role="menuitem" onClick={() => void save(item.id)}>
              <span><strong>{item.label}</strong><em>{item.hint}</em></span>
            </button>
          ))}
        </div>
      </FloatingPopover>
    </>
  );
}
