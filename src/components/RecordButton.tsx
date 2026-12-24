import { Mic } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { native } from "@/lib/native";
import { startMicRecorder, type MicRecorder } from "@/lib/record";

export function RecordButton(props: {
  dir: string;
  onFile: (path: string) => void;
  onNotice: (m: string) => void;
  label?: string;
}) {
  const [rec, setRec] = useState<MicRecorder | null>(null);
  const [busy, setBusy] = useState(false);
  const recorder = useRef<MicRecorder | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; recorder.current?.cancel(); recorder.current = null; };
  }, []);

  async function toggle() {
    if (rec) {
      setBusy(true);
      try {
        const captured = await rec.stop();
        recorder.current = null;
        if (!mounted.current) return;
        setRec(null);
        if (captured.bytes.length <= 44) {
          props.onNotice("没有录到有效音频");
          return;
        }
        const destDir = `${props.dir}\\.incoming`;
        await native.ensureDir(destDir);
        const dest = `${destDir}\\mic_${Date.now()}.wav`;
        await native.writeBytes(dest, captured.base64);
        if (!mounted.current) return;
        props.onFile(dest);
        props.onNotice("已保存为 PCM16 WAV");
      } catch (err) {
        props.onNotice(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
      return;
    }
    setBusy(true);
    try {
      const next = await startMicRecorder();
      if (!mounted.current) { next.cancel(); return; }
      recorder.current = next;
      setRec(next);
      props.onNotice("正在录音，再次点击结束");
    } catch (err) {
      if (mounted.current) props.onNotice(err instanceof Error ? err.message : String(err));
    } finally { if (mounted.current) setBusy(false); }
  }

  return (
    <Button
      variant="outline"
      disabled={busy}
      className={rec ? "border-danger-line bg-danger-soft text-destructive hover:bg-danger-soft" : undefined}
      onClick={() => void toggle()}
    >
      {rec ? (
        <>
          <span className="rec-dot" aria-hidden />
          停止录音
        </>
      ) : (
        <>
          <Mic />
          {props.label || "麦克风录音"}
        </>
      )}
    </Button>
  );
}
