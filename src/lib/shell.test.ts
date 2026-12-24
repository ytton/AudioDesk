import { afterEach, describe, expect, it, vi } from "vitest";
import { resampleBars } from "@/components/WaveCanvas";
import { supportsMusic, families } from "./catalog";
import { searchCommands } from "./commandMatch";
import { NAV_ITEMS, normalizePage, pageForDigit, shortcutOf } from "./nav";
import { _resetToastsForTest, dismissToast, durationOf, listToasts, notify, toneOf } from "./notify";
import { sendTargetsFor } from "./sendTo";
import { DEFAULT_APPEARANCE, parseAppearance, resolveTheme } from "./theme";

describe("navigation", () => {
  it("falls back to home for unknown saved pages", () => {
    expect(normalizePage("music")).toBe("music");
    expect(normalizePage("settings")).toBe("settings");
    expect(normalizePage("removed-page")).toBe("home");
    expect(normalizePage(undefined)).toBe("home");
  });

  it("keeps digit shortcuts and their labels in step", () => {
    for (let i = 1; i <= 9; i += 1) expect(shortcutOf(pageForDigit(String(i))!)).toBe(`Ctrl ${i}`);
    expect(pageForDigit("0")).toBeUndefined();
    expect(new Set(NAV_ITEMS.map((item) => item.id)).size).toBe(NAV_ITEMS.length);
  });
});

describe("notifications", () => {
  afterEach(() => { _resetToastsForTest(); vi.useRealTimers(); });

  it("derives tone from the message", () => {
    expect(toneOf("无法播放该文件")).toBe("error");
    expect(toneOf("请先选择 WAV 文件")).toBe("warning");
    expect(toneOf("已复制文件路径")).toBe("success");
  });

  it("merges repeats instead of stacking them", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    notify("已复制");
    notify("已复制");
    notify("  ");
    expect(listToasts()).toHaveLength(1);
    dismissToast(listToasts()[0].id);
    expect(listToasts()).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it("gives long errors more time, within a limit", () => {
    expect(durationOf("失败", "error")).toBeGreaterThan(durationOf("已复制", "success"));
    expect(durationOf("长".repeat(500), "info")).toBe(16_000);
  });
});

describe("appearance", () => {
  it("survives damaged or outdated settings", () => {
    expect(parseAppearance("{oops")).toEqual(DEFAULT_APPEARANCE);
    expect(parseAppearance('{"mode":"neon","accent":"none"}')).toEqual(DEFAULT_APPEARANCE);
    expect(parseAppearance('{"mode":"dark","accent":"teal","compactNav":true}')).toEqual({ mode: "dark", accent: "teal", compactNav: true });
  });

  it("follows the system only in system mode", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
  });
});

describe("command search and hand-off", () => {
  const items = [{ label: "音乐创作", keywords: "music 歌曲" }, { label: "音色库", keywords: "voice" }, { label: "设置", hint: "音乐目录" }];

  it("ranks label matches first and requires every word", () => {
    expect(searchCommands(items, "音乐")[0].label).toBe("音乐创作");
    expect(searchCommands(items, "MUSIC").map((i) => i.label)).toEqual(["音乐创作"]);
    expect(searchCommands(items, "音乐 不存在")).toEqual([]);
    expect(searchCommands(items, "")).toHaveLength(3);
  });

  it("hides WAV-only tools for other formats", () => {
    const wav = sendTargetsFor("C:\\a.WAV").map((t) => t.id);
    const mp3 = sendTargetsFor("C:\\a.mp3").map((t) => t.id);
    expect(wav).toContain("separate");
    expect(mp3).not.toContain("separate");
    expect(mp3).toContain("asr");
  });
});

describe("waveform and models", () => {
  it("keeps peaks when shrinking a waveform", () => {
    expect(resampleBars([1, 9, 2, 3], 2)).toEqual([9, 3]);
    expect(resampleBars([1, 2], 8)).toEqual([1, 2]);
    expect(resampleBars([], 8)).toEqual([]);
  });

  it("does not offer training or analysis kits as music generators", () => {
    const music = families.filter(supportsMusic).map((f) => f.family);
    expect(music).toContain("yue2");
    expect(music).not.toContain("yue2_lora_trainer");
    expect(music).not.toContain("moss_music_style");
  });
});
