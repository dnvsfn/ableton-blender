import { describe, it, expect } from "vitest";
import {
  buildExport,
  applyConfig,
  sanitizeChannel,
  DEFAULT_DECAY_FRAMES,
  type BuildExportOptions,
  type TrackInput,
} from "./blender.js";

function midiTrack(name: string, clips: TrackInput["clips"], index = 0): TrackInput {
  return { index, name, type: "midi", muted: false, soloed: false, clips };
}

function clip(notes: TrackInput["clips"][number]["notes"], over: Partial<TrackInput["clips"][number]> = {}) {
  return { name: "c", startBeat: 0, endBeat: 16, startMarker: 0, looping: false, notes, ...over };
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
      tracks: [midiTrack("Kick", [clip([{ pitch: 36, startTime: 2, duration: 1, velocity: 110 }], { startBeat: 4 })])],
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
      tracks: [midiTrack("Lead", [clip([{ pitch: 60, startTime: 1, duration: 1 }], { startBeat: 8, startMarker: 1 })])],
    });
    expect(exp.tracks[0]!.notes[0]!.beat).toBe(8); // 8 + (1 - 1)
  });

  it("filters notes outside the window and skips muted notes", () => {
    const exp = buildExport({
      ...base,
      window: { startBeat: 4, endBeat: 8 },
      tracks: [
        midiTrack("Pad", [
          clip([
            { pitch: 60, startTime: 2, duration: 1 }, // beat 2 — before window
            { pitch: 62, startTime: 5, duration: 1 }, // beat 5 — in window
            { pitch: 64, startTime: 6, duration: 1, muted: true }, // muted
            { pitch: 65, startTime: 10, duration: 1 }, // beat 10 — after window
          ]),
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
          clip([
            { pitch: 1, startTime: 0, duration: 1 }, // exactly start — included
            { pitch: 2, startTime: 8, duration: 1 }, // exactly end — excluded
          ]),
        ]),
      ],
    });
    expect(exp.tracks[0]!.notes.map((n) => n.pitch)).toEqual([1]);
  });

  it("warns about looping clips instead of dropping them silently", () => {
    const exp = buildExport({
      ...base,
      tracks: [midiTrack("Loop", [clip([{ pitch: 36, startTime: 0, duration: 1 }], { looping: true })])],
    });
    expect(exp.warnings.some((w) => w.includes("looping"))).toBe(true);
    expect(exp.tracks[0]!.notes).toHaveLength(1); // still exported once
  });

  it("filters cue points to the window and converts to seconds", () => {
    const exp = buildExport({
      ...base,
      cuePoints: [
        { beat: 8, name: "Drop" },
        { beat: 32, name: "Outro" }, // outside window
      ],
      tracks: [],
    });
    expect(exp.cuePoints).toEqual([{ name: "Drop", beat: 8, sec: 4 }]);
  });

  it("seeds a default channel name and decay per track (schema v2)", () => {
    const exp = buildExport({
      ...base,
      tracks: [midiTrack("Kick 808!", [clip([{ pitch: 36, startTime: 0, duration: 1 }])])],
    });
    expect(exp.schemaVersion).toBe(2);
    expect(exp.tracks[0]!.channel).toBe("Kick_808"); // sanitized
    expect(exp.tracks[0]!.decay).toBe(DEFAULT_DECAY_FRAMES);
    expect(exp.meta.limitations.some((l) => l.includes("automation"))).toBe(true);
  });
});

describe("sanitizeChannel", () => {
  it("replaces non-alphanumerics, trims, and dedupes within a set", () => {
    const used = new Set<string>();
    expect(sanitizeChannel("Lead Synth", used)).toBe("Lead_Synth");
    expect(sanitizeChannel("Lead Synth", used)).toBe("Lead_Synth_2"); // collision
    expect(sanitizeChannel("Lead Synth", used)).toBe("Lead_Synth_3");
  });

  it("prefixes names that start with a digit and falls back to 'ch'", () => {
    const used = new Set<string>();
    expect(sanitizeChannel("808 Kick", used)).toBe("ch_808_Kick");
    expect(sanitizeChannel("!!!", used)).toBe("ch");
  });
});

describe("applyConfig", () => {
  const built = () =>
    buildExport({
      ...base,
      tracks: [
        midiTrack("Kick", [clip([{ pitch: 36, startTime: 0, duration: 1 }])], 0),
        midiTrack("Bass", [clip([{ pitch: 40, startTime: 1, duration: 1 }])], 1),
        midiTrack("Hat", [clip([{ pitch: 42, startTime: 2, duration: 1 }])], 2),
      ],
    });

  it("drops excluded tracks and recomputes the note total", () => {
    const exp = applyConfig(built(), {
      tracks: {
        Kick: { include: true, channel: "kick", decay: 6 },
        Bass: { include: false, channel: "bass", decay: 8 },
        Hat: { include: true, channel: "hat", decay: 4 },
      },
    });
    expect(exp.tracks.map((t) => t.name)).toEqual(["Kick", "Hat"]);
    expect(exp.noteCountTotal).toBe(2);
  });

  it("overrides channel name and decay", () => {
    const exp = applyConfig(built(), {
      tracks: { Kick: { include: true, channel: "kick", decay: 6 } },
    });
    const k = exp.tracks.find((t) => t.name === "Kick")!;
    expect(k.channel).toBe("kick");
    expect(k.decay).toBe(6);
  });

  it("defaults absent tracks to included with their built-in channel/decay", () => {
    const exp = applyConfig(built(), { tracks: {} });
    expect(exp.tracks).toHaveLength(3);
    expect(exp.tracks[0]!.channel).toBe("Kick");
    expect(exp.tracks[0]!.decay).toBe(DEFAULT_DECAY_FRAMES);
  });

  it("re-dedupes user channel names that collide", () => {
    const exp = applyConfig(built(), {
      tracks: {
        Kick: { include: true, channel: "drum", decay: 8 },
        Bass: { include: true, channel: "drum", decay: 8 }, // same name
        Hat: { include: true, channel: "drum", decay: 8 },
      },
    });
    expect(exp.tracks.map((t) => t.channel)).toEqual(["drum", "drum_2", "drum_3"]);
  });

  it("ignores a blank channel and falls back to the built-in name", () => {
    const exp = applyConfig(built(), {
      tracks: { Kick: { include: true, channel: "   ", decay: 0 } },
    });
    const k = exp.tracks.find((t) => t.name === "Kick")!;
    expect(k.channel).toBe("Kick"); // blank → built-in
    expect(k.decay).toBe(DEFAULT_DECAY_FRAMES); // 0 → built-in
  });
});
