import { emit } from "@tauri-apps/api/event";
import { isPlayableWork, workTracks } from "./library";
import { musicTaskTitle } from "./musicLyricsSync";
import { native, onEvent } from "./native";
import { player, type LoopMode, type PlayerState, type PlayerTrack } from "./player";
import { resultTasks } from "./taskResults";
import type { AppTask } from "./types";

/**
 * 主窗口与独立播放器窗口的约定：声音只从主窗口的 player 发出，播放器窗口是它的另一个界面。
 * 主窗口广播状态，播放器窗口发回操作，所以开关播放器窗口不会打断声音。
 */
export const PLAYER_STATE_EVENT = "music-player-state";
export const PLAYER_CONTROL_EVENT = "music-player-control";
export const PLAYER_CLOSED_EVENT = "music-player-closed";

/** 带时间戳的播放状态。播放期间的进度由收到的一方自己往前推算，不用逐帧发消息。 */
export type PlayerSnapshot = PlayerState & { at: number };

export type PlayerControl =
  | { action: "report" }
  | { action: "toggle" }
  | { action: "play"; track: PlayerTrack; from?: number }
  | { action: "seek"; seconds: number }
  | { action: "volume"; volume: number }
  | { action: "mute"; muted: boolean }
  | { action: "rate"; rate: number }
  | { action: "loop"; loop: LoopMode };

/** 推算的进度和真实进度差过这么多秒，说明跳转、卡顿或重新循环了，要重新广播 */
const DRIFT_SECONDS = 0.25;

export function snapshotPosition(snapshot: PlayerSnapshot, now = Date.now()): number {
  if (!snapshot.playing) return snapshot.position;
  const position = snapshot.position + (Math.max(0, now - snapshot.at) / 1000) * snapshot.rate;
  return snapshot.duration > 0 ? Math.min(snapshot.duration, position) : position;
}

/** 播放器窗口按上一条广播推算出的画面还对不对得上。 */
export function needsBroadcast(last: PlayerSnapshot, state: PlayerState, now = Date.now()): boolean {
  for (const key of ["track", "playing", "duration", "rate", "volume", "muted", "loop"] as const) {
    if (last[key] !== state[key]) return true;
  }
  return Math.abs(snapshotPosition(last, now) - state.position) > DRIFT_SECONDS;
}

function send(name: string, payload: unknown) {
  void Promise.resolve(emit(name, payload)).catch(() => undefined);
}

export function controlMusicPlayer(control: PlayerControl) {
  send(PLAYER_CONTROL_EVENT, control);
}

function applyControl(control: PlayerControl) {
  switch (control.action) {
    case "toggle": return player.toggle();
    case "play": return player.play(control.track, control.from);
    case "seek": return player.seek(control.seconds);
    case "volume": return player.setVolume(control.volume);
    case "mute": return player.setMuted(control.muted);
    case "rate": return player.setRate(control.rate);
    case "loop": return player.setLoop(control.loop);
  }
}

/** 播放列表：两个窗口用同一份顺序。 */
export function musicPlaylist(tasks: readonly AppTask[]): AppTask[] {
  return resultTasks([...tasks], "music").filter(isPlayableWork);
}

/** 音轨属于哪首歌；参考录音之类不对应作品的返回 undefined。 */
export function musicTaskOfTrack(tasks: readonly AppTask[], path: string | undefined): AppTask | undefined {
  if (!path) return undefined;
  return musicPlaylist(tasks).find((task) => workTracks(task).some((track) => track.path === path));
}

export function musicTrack(task: AppTask, index = 0): PlayerTrack | undefined {
  const track = workTracks(task)[index];
  return track && { src: track.url, title: musicTaskTitle(task), kind: "music", path: track.path };
}

/** 列表循环时，当前这首放完后该放哪首；不是歌单里的声音返回 undefined。 */
export function nextInPlaylist(tasks: readonly AppTask[], path: string | undefined): PlayerTrack | undefined {
  const list = musicPlaylist(tasks);
  const index = list.findIndex((task) => workTracks(task).some((track) => track.path === path));
  return index < 0 ? undefined : musicTrack(list[(index + 1) % list.length]);
}

let windowOpen = false;
let openedBefore = false;

/** 主窗口启动时调用一次：接收播放器窗口的操作并广播状态。返回取消订阅。 */
export function connectMusicPlayerWindow(getTasks: () => readonly AppTask[]): () => void {
  let active = true;
  let last: PlayerSnapshot | null = null;
  const offs: (() => void)[] = [];
  const keep = (pending: Promise<() => void>) => void pending.then((off) => (active ? offs.push(off) : off())).catch(() => undefined);
  const broadcast = () => {
    last = { ...player.getState(), position: player.currentTime(), at: Date.now() };
    send(PLAYER_STATE_EVENT, last);
  };
  keep(onEvent<PlayerControl>(PLAYER_CONTROL_EVENT, (control) => {
    windowOpen = true;
    if (control.action === "report") broadcast();
    else applyControl(control);
  }));
  keep(onEvent<unknown>(PLAYER_CLOSED_EVENT, () => {
    windowOpen = false;
  }));
  offs.push(player.subscribe(() => {
    if (windowOpen && (!last || needsBroadcast(last, player.getState()))) broadcast();
  }));
  offs.push(player.onEnded((track) => {
    if (player.getState().loop !== "list") return;
    const next = nextInPlaylist(getTasks(), track.path);
    if (next) player.play(next, 0);
  }));
  // 主窗口刷新后声音已经没了，让还开着的播放器窗口知道
  broadcast();
  return () => {
    active = false;
    for (const off of offs) off();
  };
}

/** 在播放器窗口打开一首歌。它已经是当前音轨时只开窗口，播放或暂停都保持原样。 */
export async function openInMusicPlayer(task: AppTask) {
  const current = player.getState().track;
  const track = musicTrack(task);
  if (track && !workTracks(task).some((item) => item.path === current?.path)) player.play(track);
  // 播放器窗口带歌单，第一次打开时默认列表循环；之后以用户自己的选择为准
  if (!openedBefore && player.getState().loop === "none") player.setLoop("list");
  openedBefore = true;
  await native.openMusicPlayer(task.id, musicTaskTitle(task));
}
