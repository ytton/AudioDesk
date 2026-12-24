import { describe, expect, it } from "vitest";
import type { AppTask } from "./types";
import { pickTrack, workEntries } from "./workMenu";

const task = (patch: Partial<AppTask>) => ({ id: "t", kind: "tts", title: "台词", status: "completed", snapshot: {}, ...patch }) as AppTask;
const ids = (entries: ReturnType<typeof workEntries>) => entries.flatMap((entry) => (entry && entry !== "separator" ? [entry.id] : []));

describe("pickTrack", () => {
  const tracks = ["a", "b"].map((name) => ({ name, path: `${name}.wav`, url: "" }));
  it("uses the track under the pointer and falls back to the first", () => {
    expect(pickTrack(tracks, "b.wav")?.path).toBe("b.wav");
    expect(pickTrack(tracks, undefined)?.path).toBe("a.wav");
    expect(pickTrack([], "b.wav")).toBeUndefined();
  });
});

describe("workEntries", () => {
  it("only offers to cancel while a task is running", () => {
    expect(ids(workEntries(task({ status: "running" }), null, undefined))).toEqual(["cancel"]);
  });
  it("offers no playback or file actions without an audio file", () => {
    const entries = ids(workEntries(task({ status: "failed" }), null, undefined));
    expect(entries).not.toContain("play");
    expect(entries).not.toContain("save");
  });
});
