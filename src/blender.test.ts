import { describe, it, expect } from "vitest";
import { buildExport, type BuildExportOptions, type TrackInput } from "./blender.js";

function midiTrack(name: string, clips: TrackInput["clips"]): TrackInput {
  return { index: 0, name, type: "midi", muted: false, soloed: false, clips };
}

const base: Omit<BuildExportOptions, "tracks"> = {
  bpm: 120, // → 0.5 s/beat, tidy numbers
  beatsPerBar: 4,
  window: { startBeat: 0, endBeat: 16 },
  cuePoints: [],
};

describe("buildExport", () => {
  it("places a note at clip.startBeat + (note.startTime - startMarker)", () => {
    const exp = buildExport({
      ...base,
      tracks: [
        midiTrack("Kick", [
          {
            name: "c",
            startBeat: 4,
            endBeat: 8,
            startMarker: 0,
            looping: false,
            notes: [{ pitch: 36, startTime: 2, duration: 1, velocity: 110 }],
          },
        ]),
      ],
    });
    const note = exp.tracks[0]!.notes[0]!;
    expect(note.beat).toBe(6); // 4 + (2 - 0)
    expect(note.sec).toBe(3); // 6 beats * 0.5 s/beat
    expect(note.velocity).toBe(110);
    expect(exp.tracks[0]!.onsets).toEqual([6]);
  });

  it("subtracts a non-zero startMarker (content offset)", () => {
    const exp = buildExport({
      ...base,
      tracks: [
        midiTrack("Lead", [
          {
            name: "c",
            startBeat: 8,
            endBeat: 12,
            startMarker: 1,
            looping: false,
            notes: [{ pitch: 60, startTime: 1, duration: 1 }],
          },
        ]),
      ],
    });
    expect(exp.tracks[0]!.notes[0]!.beat).toBe(8); // 8 + (1 - 1)
  });

  it("filters notes outside the window and skips muted notes", () => {
    const exp = buildExport({
      ...base,
      window: { startBeat: 4, endBeat: 8 },
      tracks: [
        midiTrack("Pad", [
          {
            name: "c",
            startBeat: 0,
            endBeat: 16,
            startMarker: 0,
            looping: false,
            notes: [
              { pitch: 60, startTime: 2, duration: 1 }, // beat 2 — before window
              { pitch: 62, startTime: 5, duration: 1 }, // beat 5 — in window
              { pitch: 64, startTime: 6, duration: 1, muted: true }, // muted
              { pitch: 65, startTime: 10, duration: 1 }, // beat 10 — after window
            ],
          },
        ]),
      ],
    });
    expect(exp.tracks[0]!.notes.map((n) => n.pitch)).toEqual([62]);
    expect(exp.noteCountTotal).toBe(1);
  });

  it("treats the window as half-open [start, end)", () => {
    const exp = buildExport({
      ...base,
      window: { startBeat: 0, endBeat: 8 },
      tracks: [
        midiTrack("T", [
          {
            name: "c",
            startBeat: 0,
            endBeat: 16,
            startMarker: 0,
            looping: false,
            notes: [
              { pitch: 1, startTime: 0, duration: 1 }, // exactly start — included
              { pitch: 2, startTime: 8, duration: 1 }, // exactly end — excluded
            ],
          },
        ]),
      ],
    });
    expect(exp.tracks[0]!.notes.map((n) => n.pitch)).toEqual([1]);
  });

  it("warns about looping clips instead of dropping them silently", () => {
    const exp = buildExport({
      ...base,
      tracks: [
        midiTrack("Loop", [
          {
            name: "c",
            startBeat: 0,
            endBeat: 4,
            startMarker: 0,
            looping: true,
            notes: [{ pitch: 36, startTime: 0, duration: 1 }],
          },
        ]),
      ],
    });
    expect(exp.warnings.some((w) => w.includes("looping"))).toBe(true);
    expect(exp.tracks[0]!.notes).toHaveLength(1); // still exported once
  });

  it("filters cue points to the window and converts to seconds", () => {
    const exp = buildExport({
      ...base,
      window: { startBeat: 0, endBeat: 16 },
      cuePoints: [
        { beat: 8, name: "Drop" },
        { beat: 32, name: "Outro" }, // outside window
      ],
      tracks: [],
    });
    expect(exp.cuePoints).toEqual([{ name: "Drop", beat: 8, sec: 4 }]);
  });

  it("always records which capabilities are absent", () => {
    const exp = buildExport({ ...base, tracks: [] });
    expect(exp.meta.limitations.some((l) => l.includes("automation"))).toBe(true);
    expect(exp.schemaVersion).toBe(1);
  });
});
