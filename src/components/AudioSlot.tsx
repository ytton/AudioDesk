import { convertFileSrc } from "@tauri-apps/api/core";
import { FolderOpen, Loader2 } from "lucide-react";
import { useRef, useState } from "react";
import { RecordButton } from "./RecordButton";
import { WaveformPlayer } from "./WaveformPlayer";
import { Button } from "./ui/button";
import { importAudioFile } from "@/lib/audioImport";
import { native } from "@/lib/native";

/**
 * 一段语气的音频槽。
 *
 * 没录音时给两个并列入口（录音 / 选文件），不做「先选文件再点录音」的两段式；
 * 已有录音时只保留播放和更换，避免一排按钮抢走注意力。
 */
export function AudioSlot(props: {
  dir: string;
  path: string;
  name: string;
  disabled?: boolean;
  onChange: (path: string, name: string, durationSec: number | null) => void;
  onNotice: (message: string) => void;
  onBusy: (busy: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function choose(file: File) {
    setBusy(true);
    props.onBusy(true);
    try {
      const saved = await importAudioFile(file, props.dir);
      const duration = await native.wavDuration(saved.path).catch(() => null);
      props.onChange(saved.path, saved.name, duration ?? null);
    } catch (error) {
      props.onNotice(`无法读取这段音频：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
      props.onBusy(false);
    }
  }

  async function acceptRecording(path: string) {
    const duration = await native.wavDuration(path).catch(() => null);
    props.onChange(path, "麦克风录音.wav", duration ?? null);
  }

  return (
    <div className="ad-slot">
      <input
        ref={input}
        type="file"
        accept="audio/*,.wav,.mp3,.flac,.m4a,.ogg,.aac"
        className="hidden"
        aria-label="选择这段语气的音频"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void choose(file);
        }}
      />
      {props.path ? (
        <div className="ad-slot-filled">
          <WaveformPlayer key={props.path} src={convertFileSrc(props.path)} compact accent="#1a73e8" className="ad-wave-speech flex-1" />
          <div className="flex shrink-0 gap-1">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => input.current?.click()}>
              {busy ? <Loader2 className="animate-spin" /> : null} 更换
            </Button>
            <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => props.onChange("", "", null)}>
              移除
            </Button>
          </div>
        </div>
      ) : (
        <div className="ad-slot-empty">
          <span className="ad-slot-hint">这段还没录音，10 秒左右的干净人声效果最好</span>
          <div className="flex flex-wrap gap-2">
            <RecordButton dir={props.dir} label="录音" onNotice={props.onNotice} onFile={(path) => void acceptRecording(path)} />
            <Button variant="outline" disabled={busy || !props.dir} onClick={() => input.current?.click()}>
              {busy ? <Loader2 className="animate-spin" /> : <FolderOpen />} 选择文件
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
