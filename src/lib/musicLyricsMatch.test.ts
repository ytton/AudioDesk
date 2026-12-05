import { describe, expect, it } from "vitest";
import { matchLyricsToScore, parseScoreSections } from "./musicLyricsMatch";

const SCORE = `X:1
M:4/4
L:1/16
Q:1/4=120
V: Vocal clef=treble
V: Ins clef=treble
K:C
% intro
V: Vocal
z16|z16|
V: Ins
C16|C16|
% verse
V: Vocal
C16|D16|
V: Ins
Z2|
% chorus
V: Vocal
E16|F16|
V: Ins
Z2|
% verse
V: Vocal
C16|D16|
V: Ins
Z2|
% chorus
V: Vocal
E16|F16|
V: Ins
Z2|`;

describe("music lyrics score matching", () => {
  it("parses repeated score sections into seconds", () => {
    expect(parseScoreSections(SCORE)).toEqual([
      { label: "Intro", start: 0, end: 4 },
      { label: "Verse", start: 4, end: 8 },
      { label: "Chorus", start: 8, end: 12 },
      { label: "Verse", start: 12, end: 16 },
      { label: "Chorus", start: 16, end: 20 },
    ]);
  });

  it("parses SheetSage-style 1/32 note lengths", () => {
    const score = `X:1
M:4/4
L:1/32
Q:1/4=120
V: Vocal
V: Ins
K:C
% intro
V: Vocal
z24z4z4|
V: Ins
Z|
% verse
V: Vocal
C4D4E4F4G4A4B4c4|
V: Ins
Z|`;
    expect(parseScoreSections(score)).toEqual([
      { label: "Intro", start: 0, end: 2 },
      { label: "Verse", start: 2, end: 4 },
    ]);
  });

  it("retags blocks from heard line times without changing lyric words", () => {
    const lyrics = "[Verse]\n清晨醒来\n穿过街道\n\n[Hook]\n一起回家\n今晚出发\n\n[Bridge]\n灯火亮起";
    const proposal = matchLyricsToScore(SCORE, lyrics, [
      { text: "清晨醒来", start: 4.1 },
      { text: "穿过街道", start: 5.5 },
      { text: "一起回家", start: 8.2 },
      { text: "今晚出发", start: 9.5 },
      { text: "灯火亮起", start: 12.2 },
    ]);
    expect(proposal.lyrics).toContain("[Chorus]\n一起回家\n今晚出发");
    expect(proposal.lyrics).toContain("[Verse]\n灯火亮起");
    const words = (text: string) => text.split(/\r?\n/).filter((line) => !/^\[.+]$/.test(line) && line.trim()).join("|");
    expect(words(proposal.lyrics)).toBe(words(lyrics));
    expect(proposal.matchedCount).toBe(3);
  });

  it("keeps an unmatched block in place", () => {
    const lyrics = "[Verse]\n无法定位";
    const proposal = matchLyricsToScore(SCORE, lyrics, [{ text: "别的歌词", start: 4 }]);
    expect(proposal.lyrics).toBe(lyrics);
    expect(proposal.uncertainCount).toBe(1);
  });
});
