import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppTask } from "./types";

const mocks = vi.hoisted(() => ({
  open: vi.fn(async () => undefined),
  emit: vi.fn(async (_name: string, _payload?: unknown) => undefined),
  handlers: new Map<string, (payload: unknown) => void>(),
  ended: null as null | ((track: { path?: string }) => void),
  changed: null as null | (() => void),
  state: { track: null as null | { src: string; title: string; path?: string }, playing: false, position: 0, duration: 60, rate: 1, volume: 1, muted: false, loop: "none" },
  play: vi.fn(),
  toggle: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => `asset://${path}` }));
vi.mock("@tauri-apps/api/event", () => ({ emit: mocks.emit }));
vi.mock("./native", () => ({
  native: { openMusicPlayer: mocks.open },
  onEvent: async (name: string, handler: (payload: unknown) => void) => {
    mocks.handlers.set(name, handler);
    return () => mocks.handlers.delete(name);
  },
}));
vi.mock("./player", () => ({
  player: {
    getState: () => mocks.state,
    currentTime: () => mocks.state.position,
    subscribe: (fn: () => void) => { mocks.changed = fn; return () => undefined; },
    onEnded: (fn: (track: { path?: string }) => void) => { mocks.ended = fn; return () => undefined; },
    setLoop: (loop: string) => { mocks.state.loop = loop; },
    play: mocks.play,
    toggle: mocks.toggle,
  },
}));
vi.mock("./musicLyricsSync", () => ({ musicTaskTitle: (task: AppTask) => task.title }));

import {
  connectMusicPlayerWindow, musicTaskOfTrack, needsBroadcast, nextInPlaylist, openInMusicPlayer,
  PLAYER_CLOSED_EVENT, PLAYER_CONTROL_EVENT, PLAYER_STATE_EVENT, snapshotPosition, type PlayerSnapshot,
} from "./musicPlayerLink";

const song = (id: string, ...files: string[]) => ({
  id, kind: "music", title: id, status: "completed", createdAt: "2026-12-24T00:00:00Z", snapshot: {},
  tracks: files.map((name) => ({ name, path: `D:\\${name}`, url: "" })),
}) as unknown as AppTask;
const first = song("m1", "a.wav", "b.wav");
const second = song("m2", "c.wav");
const tasks = [first, { ...song("bad", "x.wav"), status: "failed" } as AppTask, second];
const trackOf = (path: string) => ({ src: `asset://${path}`, title: "x", path });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(mocks.state, { track: null, playing: false, position: 0, loop: "none" });
});

describe("进度推算", () => {
  const base = { ...mocks.state, playing: true, position: 10, rate: 1.5, at: 1000 } as unknown as PlayerSnapshot;
  it("播放时按倍速往前推，暂停时不动，不超过总长", () => {
    expect(snapshotPosition(base, 3000)).toBe(13);
    expect(snapshotPosition({ ...base, playing: false }, 3000)).toBe(10);
    expect(snapshotPosition(base, 1_000_000)).toBe(60);
  });
  it("正常播放不重复广播，跳转和状态变化才广播", () => {
    expect(needsBroadcast(base, { ...base, position: 13.1 }, 3000)).toBe(false);
    expect(needsBroadcast(base, { ...base, position: 40 }, 3000)).toBe(true);
    expect(needsBroadcast(base, { ...base, position: 13, volume: 0.5 }, 3000)).toBe(true);
  });
});

describe("歌单", () => {
  it("只把音乐作品的文件认作歌", () => {
    expect(musicTaskOfTrack(tasks, "D:\\b.wav")).toBe(first);
    expect(musicTaskOfTrack(tasks, "D:\\x.wav")).toBeUndefined();
    expect(musicTaskOfTrack([{ ...first, kind: "tts" } as AppTask], "D:\\b.wav")).toBeUndefined();
    expect(musicTaskOfTrack(tasks, undefined)).toBeUndefined();
  });
  it("跳过失败的任务，到末尾回到第一首", () => {
    expect(nextInPlaylist(tasks, "D:\\b.wav")?.path).toBe("D:\\c.wav");
    expect(nextInPlaylist(tasks, "D:\\c.wav")?.path).toBe("D:\\a.wav");
    expect(nextInPlaylist(tasks, "D:\\voice.wav")).toBeUndefined();
  });
});

describe("openInMusicPlayer", () => {
  it("已经在放这首歌的某个版本时，不碰播放", async () => {
    mocks.state.track = trackOf("D:\\b.wav");
    await openInMusicPlayer(first);
    expect(mocks.play).not.toHaveBeenCalled();
    expect(mocks.open).toHaveBeenCalledWith("m1", "m1");
    // 第一次打开默认列表循环
    expect(mocks.state.loop).toBe("list");
  });
  it("在放别的声音时换成这首歌，且不再改用户选的循环方式", async () => {
    mocks.state.track = trackOf("D:\\voice.wav");
    await openInMusicPlayer(second);
    expect(mocks.play).toHaveBeenCalledWith(expect.objectContaining({ path: "D:\\c.wav", kind: "music" }));
    expect(mocks.state.loop).toBe("none");
  });
});

describe("connectMusicPlayerWindow", () => {
  const states = () => mocks.emit.mock.calls.filter(([name]) => name === PLAYER_STATE_EVENT).length;
  it("只在播放器窗口开着时广播，操作都落到主窗口的播放器上", () => {
    const off = connectMusicPlayerWindow(() => tasks);
    expect(states()).toBe(1);
    mocks.state.playing = true;
    mocks.changed!();
    expect(states()).toBe(1);

    mocks.handlers.get(PLAYER_CONTROL_EVENT)!({ action: "report" });
    expect(states()).toBe(2);
    mocks.handlers.get(PLAYER_CONTROL_EVENT)!({ action: "toggle" });
    expect(mocks.toggle).toHaveBeenCalled();
    mocks.state.playing = false;
    mocks.changed!();
    expect(states()).toBe(3);

    mocks.handlers.get(PLAYER_CLOSED_EVENT)!(null);
    mocks.state.playing = true;
    mocks.changed!();
    expect(states()).toBe(3);
    off();
  });
  it("一首放完后只有列表循环才接下一首", () => {
    const off = connectMusicPlayerWindow(() => tasks);
    mocks.ended!({ path: "D:\\a.wav" });
    expect(mocks.play).not.toHaveBeenCalled();
    mocks.state.loop = "list";
    mocks.ended!({ path: "D:\\a.wav" });
    expect(mocks.play).toHaveBeenCalledWith(expect.objectContaining({ path: "D:\\c.wav" }), 0);
    off();
  });
});
