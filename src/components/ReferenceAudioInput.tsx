import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { WaveformPlayer } from "./WaveformPlayer";
import { RecordButton } from "./RecordButton";
import { Button } from "./ui/button";
import { native } from "@/lib/native";
import { bytesToBase64, encodePcm16Wav } from "@/lib/record";

export function ReferenceAudioInput(props: {
  path: string;
  name: string;
  onChange: (path: string, name: string) => void;
  onNotice: (message: string) => void;
  onBusyChange: (busy: boolean) => void;
  /** 紧凑模式：不渲染外层标题，用于多语气列表里的单行音频槽。 */
  dense?: boolean;
  /** 只读展示路径但不提供选择按钮（用于已落库的 take 试听）。 */
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const [cacheDir, setCacheDir] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    mounted.current = true;
    void native.getAppInfo().then(info => {
      if (mounted.current) setCacheDir(`${info.paths.cacheDir}\\references`);
    }).catch(error => props.onNotice(`无法准备参考音频目录：${error instanceof Error ? error.message : String(error)}`));
    return () => { mounted.current = false; props.onBusyChange(false); };
  }, []);

  async function choose(file: File) {
    setBusy(true);
    props.onBusyChange(true);
    let context: AudioContext | undefined;
    try {
      context = new AudioContext();
      const audio = await context.decodeAudioData(await file.arrayBuffer());
      if (!audio.length) throw new Error("音频中没有有效声音");
      const mono = new Float32Array(audio.length);
      for (let channel = 0; channel < audio.numberOfChannels; channel++) {
        const samples = audio.getChannelData(channel);
        for (let i = 0; i < mono.length; i++) mono[i] += samples[i] / audio.numberOfChannels;
      }
      const path = `${cacheDir}\\ref_${crypto.randomUUID()}.wav`;
      await native.writeBytes(path, bytesToBase64(encodePcm16Wav(mono, audio.sampleRate)));
      if (mounted.current) props.onChange(path, file.name);
    } catch (error) {
      if (mounted.current) props.onNotice(`无法读取参考音频，请选择有效的 WAV、MP3 等音频文件：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (context && context.state !== "closed") await context.close();
      if (mounted.current) { setBusy(false); props.onBusyChange(false); }
    }
  }

  return (
    <div className={props.dense ? "grid gap-1.5" : "grid gap-2"}>
      {!props.dense && <span className="text-[12px] text-secondary">参考音频</span>}
      <input
        ref={input}
        type="file"
        accept="audio/*,.wav,.mp3,.flac,.m4a,.ogg,.aac"
        className="hidden"
        aria-label="选择临时参考音频"
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void choose(file);
        }}
      />
      <div className="flex flex-wrap gap-2">
        {!props.disabled && (
          <Button variant="outline" size={props.dense ? "sm" : "default"} disabled={busy || !cacheDir} onClick={() => input.current?.click()}>
            {busy ? "正在准备音频…" : props.path ? "更换音频" : "选择音频"}
          </Button>
        )}
        {!props.disabled && cacheDir && !busy && (
          <RecordButton dir={cacheDir} onNotice={props.onNotice} onFile={path => props.onChange(path, "麦克风录音.wav")} />
        )}
        {props.path && !props.disabled && <Button variant="ghost" size={props.dense ? "sm" : "default"} disabled={busy} onClick={() => props.onChange("", "")}>移除</Button>}
      </div>
      {props.path && <>
        <p className="truncate text-[12px] text-muted-foreground" title={props.name || props.path}>{props.name || props.path.split(/[\\/]/).pop()}</p>
        <WaveformPlayer tone="voice" key={props.path} compact src={convertFileSrc(props.path)} />
      </>}
    </div>
  );
}
