import { describe, expect, it } from "vitest";
import { DEFAULT_PLAYER_VOLUME, nextLoop, parseSavedVolume, sectionLabel } from "./musicPlayerView";

describe("parseSavedVolume", () => {
  it("没有保存过音量时不能变成静音", () => {
    expect(parseSavedVolume(null)).toBe(DEFAULT_PLAYER_VOLUME);
    expect(parseSavedVolume("")).toBe(DEFAULT_PLAYER_VOLUME);
  });
  it("保留用户存下的值，包括主动调到 0", () => {
    expect(parseSavedVolume("0")).toBe(0);
    expect(parseSavedVolume("0.4")).toBe(0.4);
  });
  it("损坏或越界的值回到默认", () => {
    for (const raw of ["abc", "-1", "3", "NaN"]) expect(parseSavedVolume(raw)).toBe(DEFAULT_PLAYER_VOLUME);
  });
});

it("循环方式：有歌单时三种轮换，没有歌单时跳过列表循环", () => {
  expect([nextLoop("none", true), nextLoop("list", true), nextLoop("one", true)]).toEqual(["list", "one", "none"]);
  expect([nextLoop("none", false), nextLoop("one", false)]).toEqual(["one", "none"]);
});

describe("sectionLabel", () => {
  it("翻译常见段落并保留序号", () => {
    expect(sectionLabel("VERSE")).toBe("主歌");
    expect(sectionLabel("[Verse 2]")).toBe("主歌 2");
    expect(sectionLabel("Pre-Chorus")).toBe("预副歌");
    expect(sectionLabel("pre chorus 1")).toBe("预副歌 1");
    expect(sectionLabel("Chorus")).toBe("副歌");
  });
  it("认不出的原样返回", () => {
    expect(sectionLabel("间奏·吉他")).toBe("间奏·吉他");
    expect(sectionLabel("Versed")).toBe("Versed");
  });
});
