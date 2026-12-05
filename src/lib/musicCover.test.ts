import { describe, expect, it } from "vitest";
import { families } from "./catalog";
import { extractAbcScore, musicCoverRoute, supportsMusicCover, yue2StylePrompt } from "./musicCover";

describe("music cover capabilities", () => {
  it("treats YuE2 ABC conditioning as a cover workflow", () => {
    const yue2 = families.find((family) => family.family === "yue2");
    expect(supportsMusicCover(yue2)).toBe(true);
    expect(musicCoverRoute(yue2)).toBe("cover");
  });

  it("keeps native cover routes for ACE-Step", () => {
    const ace = families.find((family) => family.family === "ace_step");
    expect(supportsMusicCover(ace)).toBe(true);
    expect(musicCoverRoute(ace)).toBe("cover");
  });

  it("decodes the SheetSage2 ABC artifact", () => {
    const abc = "X:1\nT:Cover\nM:4/4\nK:C\nCDEF|";
    expect(extractAbcScore({
      artifacts: [{ id: "score", kind: "custom", payload: btoa(abc), meta: { mime_type: "text/vnd.abc" } }],
    })).toBe(abc);
  });

  it("lets YuE2 generate from lyrics without making the user fill a style", () => {
    expect(yue2StylePrompt("", "[Verse]\n今天准点下班", false, false)).toContain("Mandarin");
    expect(yue2StylePrompt("", "[Verse]\n今天准点下班", false, true)).toContain("cover");
    expect(yue2StylePrompt("jazz, 92 BPM", "歌词", false, false)).toBe("jazz, 92 BPM");
  });
});
