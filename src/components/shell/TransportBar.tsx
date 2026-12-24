import { Slider } from "@/components/ui/slider";
import { FolderOpen, Pause, PictureInPicture2, Play, Repeat, Repeat1, Volume1, Volume2, VolumeX, X } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { TaskTray } from "@/components/shell/TaskTray";
import { WaveCanvas } from "@/components/WaveCanvas";
import { useWave } from "@/components/WaveformPlayer";
import { openContextMenu } from "@/lib/contextMenu";
import { fileEntries, reportError } from "@/lib/fileActions";
import { kindMeta } from "@/lib/kinds";
import { isPlayableWork, workTitle, workTracks } from "@/lib/library";
import { connectMusicPlayerWindow, musicTaskOfTrack, openInMusicPlayer } from "@/lib/musicPlayerLink";
import { native } from "@/lib/native";
import { LOOP_LABELS, nextLoop } from "@/lib/musicPlayerView";
import { PLAYBACK_RATES, player, usePlayer } from "@/lib/player";
import type { AppTask, ServiceStatus } from "@/lib/types";
import { formatDuration } from "@/lib/utils";

const LIFECYCLE: Record<string, string> = {
  notInstalled: "引擎未安装",
  stopped: "服务未启动",
  starting: "正在启动",
  ready: "服务就绪",
  crashed: "服务异常退出",
  stopping: "正在停止",
};

function EngineStatus(props: { status: ServiceStatus; onOpen: () => void; onStart: () => void }) {
  const { status } = props;
  const tone = status.healthy ? "ok" : status.lifecycle === "crashed" ? "bad" : status.lifecycle === "starting" ? "busy" : "off";
  const label = status.healthy ? "引擎就绪" : LIFECYCLE[status.lifecycle] || status.lifecycle;
  const canStart = !status.healthy && ["stopped", "crashed"].includes(status.lifecycle);
  return (
    <div className="sd-engine">
      <button type="button" className="sd-engine-main" title="打开引擎与服务设置" onClick={props.onOpen}>
        <i className={`sd-led is-${tone}`} aria-hidden="true" />
        <span className="sd-engine-copy">
          <strong>{label}</strong>
          <em>{status.healthy ? [status.backend?.toUpperCase(), status.version].filter(Boolean).join(" · ") || "本机推理" : "audio.cpp"}</em>
        </span>
      </button>
      {canStart && <button type="button" className="sd-link" onClick={props.onStart}>启动</button>}
    </div>
  );
}

/** 走带条：引擎状态 / 正在播放 / 任务，三件跨页面都要用的事固定在同一处。 */
export function TransportBar(props: {
  status: ServiceStatus;
  tasks: AppTask[];
  onOpenEngine: () => void;
  onStartEngine: () => void;
  onOpenLibrary: () => void;
}) {
  const track = usePlayer((state) => state.track);
  const tasksRef = useRef(props.tasks);
  tasksRef.current = props.tasks;
  useEffect(() => connectMusicPlayerWindow(() => tasksRef.current), []);
  const latest = track ? undefined : props.tasks.find(isPlayableWork);
  return (
    <footer className="sd-transport">
      <EngineStatus status={props.status} onOpen={props.onOpenEngine} onStart={props.onStartEngine} />
      <div className="sd-transport-main">
        {track ? <NowPlaying key={track.src} tasks={props.tasks} /> : latest ? (
          <button
            type="button"
            className="sd-latest"
            onClick={() => {
              const audio = workTracks(latest)[0];
              player.play({ src: audio.url, title: workTitle(latest), kind: latest.kind, path: audio.path });
            }}
          >
            <Play aria-hidden="true" />
            <span>最近作品</span>
            <strong>{workTitle(latest)}</strong>
          </button>
        ) : <span className="sd-transport-idle">试听任意声音，播放控制会停在这里，切换页面也不会中断</span>}
      </div>
      <TaskTray tasks={props.tasks} onOpenLibrary={props.onOpenLibrary} />
    </footer>
  );
}

function NowPlaying({ tasks }: { tasks: AppTask[] }) {
  const root = useRef<HTMLDivElement>(null);
  const { track, playing, position, duration, rate, volume, muted, loop } = usePlayer((state) => state);
  const wave = useWave(track?.src, root);
  const song = useMemo(() => musicTaskOfTrack(tasks, track?.path), [tasks, track?.path]);
  if (!track) return null;
  const openPlayer = song && (() => void openInMusicPlayer(song).catch(reportError));
  const meta = track.kind ? kindMeta(track.kind) : null;
  const tone = meta?.tone ?? "voice";
  const total = duration || wave?.duration || 0;
  const silent = muted || volume === 0;
  // 歌单只有音乐作品才有，其他声音只在「单曲循环」和「不循环」之间切
  const loopMode = song || loop !== "list" ? loop : "none";
  const loopLabel = LOOP_LABELS[loopMode];
  const VolumeIcon = silent ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  return (
    <div ref={root} className="sd-now" onContextMenu={(event) => openContextMenu(event, { label: "正在播放", entries: [
      { id: "play", label: playing ? "暂停" : "播放", icon: playing ? Pause : Play, run: () => player.toggle() },
      openPlayer && { id: "player", label: "在播放器中打开", icon: PictureInPicture2, run: openPlayer },
      "separator",
      ...(track.path ? fileEntries(track.path) : []),
      "separator",
      { id: "close", label: "停止并收起", icon: X, run: () => player.close() },
    ] })} style={{ "--tone": `var(--${tone})` } as React.CSSProperties}>
      <button type="button" className="ad-wave-play" aria-label={playing ? "暂停" : "播放"} title={`${playing ? "暂停" : "播放"}（空格）`} onClick={() => player.toggle()}>
        {playing ? <Pause /> : <Play />}
      </button>
      {openPlayer ? (
        <button type="button" className="sd-now-copy is-link" title="在播放器中打开，查看歌词和播放列表" onClick={openPlayer}>
          <strong>{track.title}</strong>
          <span>{meta?.label ?? "音乐"}</span>
        </button>
      ) : (
        <div className="sd-now-copy">
          <strong title={track.title}>{track.title}</strong>
          <span>{meta?.label ?? "试听"}</span>
        </div>
      )}
      <span className="sd-mono sd-now-time">{formatDuration(position * 1000)}</span>
      <WaveCanvas
        bars={wave?.bars ?? []}
        progress={total > 0 ? position / total : 0}
        tone={tone}
        duration={total}
        position={position}
        className="sd-now-wave"
        onSeek={(seconds) => player.seek(seconds)}
        onToggle={() => player.toggle()}
      />
      <span className="sd-mono sd-now-time">{total ? formatDuration(total * 1000) : "–:––"}</span>
      <div className="sd-now-tools">
        <button
          type="button"
          className={`sd-tool sd-mono${rate !== 1 ? " is-on" : ""}`}
          title="播放速度，点击切换"
          onClick={() => player.setRate(PLAYBACK_RATES[(PLAYBACK_RATES.indexOf(rate) + 1) % PLAYBACK_RATES.length])}
        >
          {rate}×
        </button>
        <button type="button" className={`sd-tool${loopMode !== "none" ? " is-on" : ""}`} aria-label={loopLabel} title={`${loopLabel}，点击切换`} onClick={() => player.setLoop(nextLoop(loopMode, Boolean(song)))}>
          {loopMode === "one" ? <Repeat1 /> : <Repeat />}
        </button>
        <span className="sd-volume">
          <button type="button" className="sd-tool" aria-label={silent ? "取消静音" : "静音"} title={silent ? "取消静音" : "静音"} onClick={() => player.setMuted(!silent)}><VolumeIcon /></button>
          <Slider aria-label="音量" step={0.02} value={muted ? 0 : volume} onChange={(v) => player.setVolume(v)} />
        </span>
        {openPlayer && <button type="button" className="sd-tool" aria-label="在播放器中打开" title="在播放器中打开，查看歌词和播放列表" onClick={openPlayer}><PictureInPicture2 /></button>}
        {track.path && (
          <button type="button" className="sd-tool" aria-label="打开文件所在位置" title="打开文件所在位置" onClick={() => void native.revealPath(track.path!).catch(reportError)}><FolderOpen /></button>
        )}
        <button type="button" className="sd-tool" aria-label="关闭播放条" title="关闭" onClick={() => player.close()}><X /></button>
      </div>
    </div>
  );
}
