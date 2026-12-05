import { describe, expect, it } from "vitest";
import { canPersistDraft, draftStorageKey } from "./drafts";

describe("draft persistence timing", () => {
  it("blocks save until the loaded key matches the current page and mode", () => {
    expect(draftStorageKey("speech", "tts")).toBe("speech:tts");
    expect(draftStorageKey("music")).toBe("music");
    expect(canPersistDraft(false, "speech:tts", "speech", "tts")).toBe(false);
    expect(canPersistDraft(true, "speech:tts", "speech", "clone")).toBe(false);
    expect(canPersistDraft(true, "speech:tts", "speech", "tts")).toBe(true);
    expect(canPersistDraft(true, "music", "music")).toBe(true);
    expect(canPersistDraft(true, "audio:asr", "audio", "vc")).toBe(false);
  });
});
