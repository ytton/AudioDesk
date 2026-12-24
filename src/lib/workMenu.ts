import { CornerUpLeft, FolderOpen, Pause, PictureInPicture2, Play, RotateCcw, Share, Star, StarOff, TextQuote, Trash2, X } from "lucide-react";
import type { MouseEvent } from "react";
import { useAppActions, type AppActions } from "./appActions";
import { openContextMenu, type MenuEntry } from "./contextMenu";
import { copyText, fileEntries, reportError } from "./fileActions";
import { replayKind } from "./jobs";
import { isPlayableWork, workTitle, workTracks, type WorkAudio } from "./library";
import { openInMusicPlayer } from "./musicPlayerLink";
import { native } from "./native";
import { player } from "./player";
import { queue } from "./queue";
import { SEND_ICONS, sendTargetsFor } from "./sendTo";
import { stripSpeechCues } from "./speechCues";
import { isTaskActive } from "./taskResults";
import type { AppTask } from "./types";

const SPOKEN = ["tts", "clone", "design"];

/** 点在某条音轨上就作用于那条，否则取第一条。 */
export function pickTrack(tracks: readonly WorkAudio[], path: string | undefined): WorkAudio | undefined {
  return tracks.find((track) => track.path === path) ?? tracks[0];
}

/** 一条作品或任务记录在任何页面都用同一套菜单。 */
export function workEntries(task: AppTask, actions: AppActions | null, track: WorkAudio | undefined): MenuEntry[] {
  const active = isTaskActive(task);
  if (active) {
    return [{ id: "cancel", label: "取消任务", icon: X, danger: true, disabled: task.status === "cancelling", run: () => queue.requestCancel(task.id) }];
  }
  const title = workTitle(task);
  const audio = isPlayableWork(task) ? track : undefined;
  const { track: loaded, playing } = player.getState();
  const isPlaying = Boolean(audio && playing && loaded?.src === audio.url);
  const replay = replayKind(task);
  const canReplay = Boolean(actions && replay && replay !== "download");
  const problem = ["failed", "cancelled", "interrupted"].includes(task.status);
  const spoken = SPOKEN.includes(task.kind) ? stripSpeechCues(String(task.snapshot.text || "")).trim() : "";
  const text = spoken || (task.kind === "asr" ? task.textResult?.trim() : "") || (task.kind === "music" ? String(task.snapshot.lyrics || "").trim() : "");
  const textLabel = spoken ? "台词" : task.kind === "music" ? "歌词" : "转录文本";
  return [
    audio && { id: "play", label: isPlaying ? "暂停" : "播放", icon: isPlaying ? Pause : Play, run: () => player.toggle({ src: audio.url, title, kind: task.kind, path: audio.path }) },
    audio && task.kind === "music" && { id: "player", label: "在播放器中打开", icon: PictureInPicture2, run: () => void openInMusicPlayer(task).catch(reportError) },
    audio && actions && {
      id: "send",
      label: "继续处理",
      icon: Share,
      children: sendTargetsFor(audio.path).filter((target) => target.id !== task.kind).map((target) => ({
        id: target.id,
        label: target.label,
        icon: SEND_ICONS[target.id],
        run: () => actions.sendTo(target.id, { path: audio.path, title, text: spoken || undefined, language: String(task.snapshot.language || "") }),
      })),
    },
    "separator",
    problem && canReplay && { id: "retry", label: "重试", icon: RotateCcw, run: () => actions!.retry(task) },
    canReplay && { id: "reuse", label: "复用参数", icon: CornerUpLeft, run: () => actions!.reuse(task) },
    { id: "favorite", label: task.favorite ? "取消收藏" : "收藏", icon: task.favorite ? StarOff : Star, run: () => queue.update(task.id, { favorite: !task.favorite }) },
    "separator",
    text && { id: "copy-text", label: `复制${textLabel}`, icon: TextQuote, run: () => copyText(text, `已复制${textLabel}`) },
    ...(audio ? fileEntries(audio.path) : [task.resultDir && { id: "folder", label: "打开结果目录", icon: FolderOpen, run: () => void native.openPath(task.resultDir!).catch(reportError) }]),
    "separator",
    { id: "remove", label: "删除记录，保留文件", icon: Trash2, danger: true, run: () => void queue.remove(task.id).catch(reportError) },
  ];
}

export function useWorkMenu() {
  const actions = useAppActions();
  return (event: MouseEvent<HTMLElement>, task: AppTask) => {
    const tracks = workTracks(task);
    const path = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-track-path]")?.dataset.trackPath : undefined;
    const track = pickTrack(tracks, path);
    openContextMenu(event, { label: `${workTitle(task)} 的操作`, caption: tracks.length > 1 ? track?.name : undefined, entries: workEntries(task, actions, track) });
  };
}
