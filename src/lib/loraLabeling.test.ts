import { describe, expect, it } from "vitest";
import {
  applyBatchCaptionOp,
  countLyricLines,
  normalizeLyricSectionTags,
  parseLrcLyrics,
  previewTriggeredPrompt,
  removeTriggerPrefix,
  scaleBpm,
} from "./loraLabeling";

describe("loraLabeling", () => {
  it("parses LRC timestamps and drops metadata/credit lines", () => {
    const raw = [
      "[ti:夜曲]",
      "[ar:歌手]",
      "[00:01.00]作词：方文山",
      "[00:04.20]一群嗜血的蚂蚁被腐肉所吸引",
      "[00:08.50][00:12.00]我面无表情看孤独的风景",
    ].join("\n");
    expect(parseLrcLyrics(raw)).toBe("一群嗜血的蚂蚁被腐肉所吸引\n我面无表情看孤独的风景");
  });

  it("normalizes Chinese/English/Hook section tags into YuE2 canonical tags", () => {
    const input = "[主歌 1]\n第一句\n[Hook]\n副歌一句\n[尾奏]\n最后一句";
    expect(normalizeLyricSectionTags(input)).toBe("[Verse]\n第一句\n\n[Chorus]\n副歌一句\n\n[Outro]\n最后一句");
    expect(countLyricLines(normalizeLyricSectionTags(input))).toBe(3);
  });

  it("supports batch caption prepend, append, remove, and find/replace without duplicates", () => {
    const base = "indie pop, acoustic guitar, warm female vocal";
    expect(applyBatchCaptionOp(base, { kind: "prepend", tags: "Mandarin, indie pop" })).toBe(
      "Mandarin, indie pop, acoustic guitar, warm female vocal",
    );
    expect(applyBatchCaptionOp(base, { kind: "append", tags: "studio mix" })).toBe(
      "indie pop, acoustic guitar, warm female vocal, studio mix",
    );
    expect(applyBatchCaptionOp(base, { kind: "remove", tags: "acoustic guitar" })).toBe(
      "indie pop, warm female vocal",
    );
    expect(applyBatchCaptionOp(base, { kind: "replace", find: "female", replaceWith: "male" })).toBe(
      "indie pop, acoustic guitar, warm male vocal",
    );
  });

  it("previews triggered prompt and scales BPM cleanly", () => {
    expect(previewTriggeredPrompt("Mandarin, indie pop", "my_band")).toBe("my_band, in the style of my_band. Mandarin, indie pop");
    expect(previewTriggeredPrompt("my_band, Mandarin, indie pop", "my_band")).toBe("my_band, Mandarin, indie pop");
    expect(removeTriggerPrefix(previewTriggeredPrompt("Mandarin, indie pop", "my_band"), "my_band")).toBe("Mandarin, indie pop");
    expect(removeTriggerPrefix(previewTriggeredPrompt("", "my_band"), "my_band")).toBe("");
    expect(removeTriggerPrefix("my_band, Mandarin, indie pop", "my_band")).toBe("my_band, Mandarin, indie pop");
    expect(scaleBpm("160", 0.5)).toBe("80");
    expect(scaleBpm("68", 2)).toBe("136");
  });
});
