import { describe, expect, it } from "vitest";
import {
  compareYue2Abc,
  compileYue2Events,
  inspectYue2Abc,
  instrumentalizeYue2Abc,
  parseYue2Abc,
  stripYue2Chords,
  Yue2AbcError,
} from "./yue2Abc";

const SAMPLE_SCORE = `X:1
T:
M:4/4
L:1/32
Q:1/4=96
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:G
% intro
V: Vocal
"Gmaj7"z32|
V: Ins
G8B8d8g8|
% verse
V: Vocal
"Gmaj7"B8d8"Am7"c8A8|"D7"F16-"D7/F#"F16|
V: Ins
Z2|
`;

describe("yue2Abc native dialect toolkit", () => {
  it("parses and inspects native two-voice ABC with ties, chords, and slash bass", () => {
    const report = inspectYue2Abc(SAMPLE_SCORE);
    expect(report.bpm).toBe(96);
    expect(report.key).toBe("G");
    expect(report.meter).toBe("4/4");
    expect(report.measureCount).toBe(3);
    expect(report.durationQuarters).toBe("12");
    expect(report.nominalDurationSec).toBe(7.5);
    // Vocal bar 2 has 4 notes, bar 3 has F16-F16 merged into 1 tied half-note -> 5 sounding notes total
    expect(report.voices.Vocal.soundingNotes).toBe(5);
    expect(report.voices.Ins.soundingNotes).toBe(4);
    expect(report.uniqueChords).toEqual(["Gmaj7", "Am7", "D7", "D7/F#"]);
    expect(report.sections.map((s) => s.label)).toEqual(["intro", "verse"]);
  });

  it("rejects non-native chords like Cmaj9 or invalid durations like 10", () => {
    const badChord = SAMPLE_SCORE.replace('"Gmaj7"B8', '"Gmaj9"B8');
    expect(() => parseYue2Abc(badChord)).toThrow(Yue2AbcError);

    const badDur = SAMPLE_SCORE.replace("B8d8", "B10d6");
    expect(() => parseYue2Abc(badDur)).toThrow(Yue2AbcError);
  });

  it("propagates accidentals across octaves within a bar and preserves tied pitches across barlines", () => {
    const score = `X:1
T:
M:4/4
L:1/32
Q:1/4=100
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:C
% verse
V: Vocal
^F16f8^F8-|F8F24|
V: Ins
Z2|
`;
    const parsed = parseYue2Abc(score);
    // Note 1: ^F (66), Note 2: f inherits sharp in same bar (78), Note 3: ^F8-F8 tied across barline (66, 2 quarters), Note 4: F24 natural in new bar (65)
    expect(parsed.voices.Vocal.notes.map((n) => n.midiPitch)).toEqual([66, 78, 66, 65]);
  });

  it("strips chords cleanly while preserving melodies and header voice names", () => {
    const stripped = stripYue2Chords(SAMPLE_SCORE);
    expect(stripped).toContain('V: Vocal clef=treble name="Vocal Melody" snm="Vocal"');
    expect(stripped).not.toContain('"Gmaj7"');
    expect(stripped).not.toContain('"D7/F#"');
    const cmp = compareYue2Abc(SAMPLE_SCORE, stripped);
    expect(cmp.match).toBe(true);

    const vocalOnly = stripYue2Chords(SAMPLE_SCORE, "Vocal");
    const vocalOnlyParsed = parseYue2Abc(vocalOnly);
    expect(vocalOnlyParsed.voices.Vocal.notes).toHaveLength(5);
    expect(vocalOnlyParsed.voices.Ins.notes).toHaveLength(0);
  });

  it("transfers Vocal melody to Ins for clean instrumental rendering while keeping chords and non-overlapping Ins", () => {
    const { abc, transfer } = instrumentalizeYue2Abc(SAMPLE_SCORE, { keepChords: true });
    expect(transfer.vocalNotesBefore).toBe(5);
    expect(transfer.vocalNotesAfter).toBe(0);
    expect(transfer.originalInsNotes).toBe(4);
    expect(transfer.unalteredInsNotes).toBe(4);
    expect(transfer.outputInsNotes).toBe(9);
    expect(transfer.chordsMode).toBe("preserved");

    const parsed = parseYue2Abc(abc);
    expect(parsed.voices.Vocal.notes).toHaveLength(0);
    expect(parsed.voices.Vocal.chords.length).toBeGreaterThan(0);
    expect(parsed.voices.Ins.notes).toHaveLength(9);

    const dropped = instrumentalizeYue2Abc(SAMPLE_SCORE, { keepChords: false });
    expect(parseYue2Abc(dropped.abc).voices.Vocal.chords).toHaveLength(0);
  });

  it("handles Vocal/Ins overlap with vocal priority and rejects when overlap='error'", () => {
    const overlapping = `X:1
T:
M:4/4
L:1/32
Q:1/4=100
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:C
% verse
V: Vocal
"C"E16z16|
V: Ins
C32|
`;
    expect(() => instrumentalizeYue2Abc(overlapping, { overlap: "error" })).toThrow(Yue2AbcError);
    const { abc, transfer } = instrumentalizeYue2Abc(overlapping, { overlap: "vocal" });
    expect(transfer.affectedInsNotes).toBe(1);
    const parsed = parseYue2Abc(abc);
    // First half = Vocal E (64), second half = surviving Ins C (60)
    expect(parsed.voices.Ins.notes.map((n) => n.midiPitch)).toEqual([64, 60]);
  });

  it("compiles explicit beat-domain events into valid native instrumental ABC", () => {
    const { abc, report } = compileYue2Events({
      bpm: 88,
      key: "D",
      bars: [
        { meter: "4/4", key: "D", section: "intro" },
        { meter: "4/4", key: "D", section: "verse" },
      ],
      notes: [
        [0, 2, 62],
        [2, 2, 69],
        [4, 4, 71],
      ],
      chords: [
        [0, "Dmaj7"],
        [4, "Bm7"],
      ],
    });
    expect(report.bpm).toBe(88);
    expect(report.voices.Ins.soundingNotes).toBe(3);
    expect(report.voices.Vocal.soundingNotes).toBe(0);
    expect(report.uniqueChords).toEqual(["Dmaj7", "Bm7"]);
    expect(abc).toContain("% intro");
    expect(abc).toContain("% verse");
  });

  it("parses real SheetSage2 cover fixture with double-sharp slash bass D#7/F##", () => {
    const realFixture = `X:1
T:
M:4/4
L:1/32
Q:1/4=105
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:B
% verse
V: Vocal
"E"z4f4f4g4"D#7"d4f2d2c4d4|"G#m"c6d2"D#7/F##"c4d4"F#m"f4d4"B"c4B4|
V: Ins
Z2|
`;
    const report = inspectYue2Abc(realFixture);
    expect(report.uniqueChords).toContain("D#7/F##");
    const { abc } = instrumentalizeYue2Abc(realFixture);
    expect(parseYue2Abc(abc).voices.Vocal.notes).toHaveLength(0);
  });
});
