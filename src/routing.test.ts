import { describe, it, expect } from "vitest";
import { DEFAULT_DECAY_FRAMES, type BuildExportOptions, type TrackInput } from "./blender.js";
import {
  applyRouting,
  buildBaseExport,
  buildDialogContext,
  resolveTargets,
  normalizeRoute,
  noteName,
  pitchLabel,
  pitchBreakdown,
  splitByPitch,
  synthSource,
  sourceId,
  findRig,
  RIG_PARTICLE_VFX,
  SCHEMA_VERSION_V3,
  SYNTH_KINDS,
  type RoutingConfig,
  type TargetSpec,
} from "./routing.js";

function midiTrack(name: string, clips: TrackInput["clips"], index = 0): TrackInput {
  return { index, name, type: "midi", muted: false, soloed: false, clips };
}

function clip(notes: TrackInput["clips"][number]["notes"], over: Partial<TrackInput["clips"][number]> = {}) {
  return { name: "c", startBeat: 0, endBeat: 16, startMarker: 0, looping: false, notes, ...over };
}

const base: Omit<BuildExportOptions, "tracks"> = {
  bpm: 120,
  beatsPerBar: 4,
  window: { startBeat: 0, endBeat: 16 },
  cuePoints: [],
};

// A drum track with kick (36) + snare (38) + hat (42), plus a pad track.
function drumAndPad() {
  return buildBaseExport({
    ...base,
    tracks: [
      midiTrack(
        "Drums",
        [
          clip([
            { pitch: 36, startTime: 0, duration: 1, velocity: 120 },
            { pitch: 42, startTime: 1, duration: 1, velocity: 80 },
            { pitch: 38, startTime: 2, duration: 1, velocity: 100 },
            { pitch: 36, startTime: 4, duration: 1, velocity: 110 },
          ], { color: 0xff0000 }),
        ],
        0,
      ),
      midiTrack("Pad", [clip([{ pitch: 60, startTime: 0, duration: 4, velocity: 70 }])], 1),
    ],
  });
}

describe("buildBaseExport", () => {
  it("exposes one source per MIDI track with notes, carrying the v2 meta", () => {
    const b = drumAndPad();
    expect(b.trackSources.map((s) => s.id)).toEqual([sourceId.track("Drums"), sourceId.track("Pad")]);
    expect(b.trackSources[0]!.kind).toBe("track");
    expect(b.trackSources[0]!.color).toBe(0xff0000);
    expect(b.trackSources[0]!.notes).toHaveLength(4);
    expect(b.meta.bpm).toBe(120);
    expect(b.meta.window.durSec).toBe(8); // 16 beats * 0.5 s/beat
  });

  it("drops MIDI tracks that have no notes in the window", () => {
    const b = buildBaseExport({
      ...base,
      window: { startBeat: 0, endBeat: 4 },
      tracks: [midiTrack("Empty", [clip([{ pitch: 60, startTime: 8, duration: 1 }])])],
    });
    expect(b.trackSources).toHaveLength(0);
  });
});

describe("splitByPitch", () => {
  it("filters a track source to a single pitch lane with a stable id", () => {
    const drums = drumAndPad().trackSources[0]!;
    const kick = splitByPitch(drums, 36);
    expect(kick.id).toBe(sourceId.split("Drums", 36));
    expect(kick.kind).toBe("split");
    expect(kick.params).toEqual({ pitch: 36 });
    expect(kick.notes.map((n) => n.beat)).toEqual([0, 4]); // both kicks
    expect(kick.onsets).toEqual([0, 4]);
    expect(kick.color).toBe(0xff0000); // inherits track color
  });
});

describe("noteName / pitchLabel", () => {
  it("names notes with Live's C3=60 octave convention", () => {
    expect(noteName(60)).toBe("C3");
    expect(noteName(36)).toBe("C1");
    expect(noteName(61)).toBe("C#3");
    expect(noteName(0)).toBe("C-2");
  });

  it("labels GM drum pitches by name, others by note", () => {
    expect(pitchLabel(36)).toBe("Kick");
    expect(pitchLabel(38)).toBe("Snare");
    expect(pitchLabel(42)).toBe("Closed Hi-Hat");
    expect(pitchLabel(84)).toBe("C5"); // above the GM percussion range (35–81)
    expect(pitchLabel(24)).toBe("C0"); // below it
  });
});

describe("pitchBreakdown", () => {
  it("groups a track's notes per pitch low→high, labeling by NOTE NAME (no GM guess)", () => {
    const drums = drumAndPad().trackSources[0]!;
    const lanes = pitchBreakdown(drums.notes);
    expect(lanes.map((l) => l.pitch)).toEqual([36, 38, 42]); // sorted
    // No padNames → plain note names, even though these land in the GM range.
    expect(lanes.map((l) => l.label)).toEqual(["C1", "D1", "F#1"]);
    const kick = lanes.find((l) => l.pitch === 36)!;
    expect(kick.noteCount).toBe(2);
    expect(kick.onsets).toEqual([0, 4]);
    expect(kick.note).toBe("C1");
  });

  it("returns an empty list for no notes", () => {
    expect(pitchBreakdown([])).toEqual([]);
  });

  it("uses drum-rack pad names per pitch, note name where a pad name is absent", () => {
    const drums = drumAndPad().trackSources[0]!;
    const lanes = pitchBreakdown(drums.notes, { 36: "808 Kick", 42: "Trap Hat" });
    expect(lanes.find((l) => l.pitch === 36)!.label).toBe("808 Kick"); // pad name wins
    expect(lanes.find((l) => l.pitch === 42)!.label).toBe("Trap Hat");
    expect(lanes.find((l) => l.pitch === 38)!.label).toBe("D1"); // no pad name → note name
  });
});

describe("synthSource", () => {
  it("builds a note-less source tagged with its kind", () => {
    const s = synthSource("beat-phase");
    expect(s).toEqual({ id: "synth:beat-phase", kind: "synth", params: { kind: "beat-phase" }, notes: [], onsets: [] });
  });
});

describe("normalizeRoute", () => {
  it("fills defaults and omits follow for non-follow modes", () => {
    const r = normalizeRoute({ source: "track:Kick", target: "Glow" });
    expect(r).toEqual({
      source: "track:Kick",
      target: "Glow",
      mode: "pulse",
      attack: 0,
      decay: DEFAULT_DECAY_FRAMES,
      polyphony: "max",
      velocitySensitive: true,
    });
    expect("follow" in r).toBe(false);
  });

  it("defaults follow to pitch when mode is follow", () => {
    const r = normalizeRoute({ source: "track:Lead", target: "Hue", mode: "follow" });
    expect(r.follow).toBe("pitch");
  });

  it("clamps a non-positive decay back to the default", () => {
    expect(normalizeRoute({ source: "s", target: "t", decay: 0 }).decay).toBe(DEFAULT_DECAY_FRAMES);
  });
});

describe("findRig", () => {
  it("recalls the particle-vfx rig and its target slots", () => {
    const rig = findRig("particle-vfx");
    expect(rig).toBe(RIG_PARTICLE_VFX);
    expect(rig!.targets.map((t) => t.name)).toContain("Glow");
  });
});

describe("applyRouting", () => {
  const targets: TargetSpec[] = RIG_PARTICLE_VFX.targets;

  it("resolves track + split + synth sources referenced by routes", () => {
    const b = drumAndPad();
    const cfg: RoutingConfig = {
      rig: "particle-vfx",
      targets,
      routes: [
        { source: sourceId.split("Drums", 36), target: "Glow", mode: "pulse" },
        { source: sourceId.track("Pad"), target: "Glow", mode: "gate" },
        { source: sourceId.synth("beat-phase"), target: "Drift", mode: "follow" },
      ],
    };
    const exp = applyRouting(b, cfg);
    expect(exp.schemaVersion).toBe(SCHEMA_VERSION_V3);
    expect(exp.sources.map((s) => s.id).sort()).toEqual(
      [sourceId.split("Drums", 36), sourceId.synth("beat-phase"), sourceId.track("Pad")].sort(),
    );
    // Kick split carries only pitch-36 notes.
    const kick = exp.sources.find((s) => s.id === sourceId.split("Drums", 36))!;
    expect(kick.notes.map((n) => n.beat)).toEqual([0, 4]);
  });

  it("emits only targets that actually receive a route, in config order", () => {
    const b = drumAndPad();
    const exp = applyRouting(b, {
      rig: "particle-vfx",
      targets,
      routes: [{ source: sourceId.track("Pad"), target: "Glow" }],
    });
    expect(exp.targets.map((t) => t.name)).toEqual(["Glow"]); // not all 5
  });

  it("merges many sources into one target (many-to-one)", () => {
    const b = drumAndPad();
    const exp = applyRouting(b, {
      rig: "particle-vfx",
      targets,
      routes: [
        { source: sourceId.split("Drums", 36), target: "Glow" },
        { source: sourceId.track("Pad"), target: "Glow" },
      ],
    });
    expect(exp.targets).toHaveLength(1);
    expect(exp.routes.filter((r) => r.target === "Glow")).toHaveLength(2);
  });

  it("fans one source out to many targets (one-to-many)", () => {
    const b = drumAndPad();
    const exp = applyRouting(b, {
      rig: "particle-vfx",
      targets,
      routes: [
        { source: sourceId.split("Drums", 36), target: "Glow" },
        { source: sourceId.split("Drums", 36), target: "Cam-shake" },
      ],
    });
    expect(exp.sources).toHaveLength(1); // one source, deduped
    expect(exp.targets.map((t) => t.name).sort()).toEqual(["Cam-shake", "Glow"]);
  });

  it("assigns unique sanitized slots and keeps the rig's slot when set", () => {
    const b = drumAndPad();
    const custom: TargetSpec[] = [
      { name: "Glow!", outputRange: [0, 1], combine: "max" }, // slot derived → "Glow"
      { name: "Glow?", outputRange: [0, 1], combine: "max" }, // also "Glow" → deduped
    ];
    const exp = applyRouting(b, {
      rig: "generic",
      targets: custom,
      routes: [
        { source: sourceId.track("Pad"), target: "Glow!" },
        { source: sourceId.track("Pad"), target: "Glow?" },
      ],
    });
    expect(exp.targets.map((t) => t.slot)).toEqual(["Glow", "Glow_2"]);
  });

  it("drops routes to unknown targets with a warning", () => {
    const b = drumAndPad();
    const exp = applyRouting(b, {
      rig: "particle-vfx",
      targets,
      routes: [{ source: sourceId.track("Pad"), target: "Nope" }],
    });
    expect(exp.routes).toHaveLength(0);
    expect(exp.warnings.some((w) => w.includes('target "Nope"'))).toBe(true);
  });

  it("drops routes to unknown / empty sources with a warning", () => {
    const b = drumAndPad();
    const exp = applyRouting(b, {
      rig: "particle-vfx",
      targets,
      routes: [
        { source: sourceId.track("Ghost"), target: "Glow" }, // no such track
        { source: sourceId.split("Drums", 99), target: "Glow" }, // pitch not present → empty
      ],
    });
    expect(exp.routes).toHaveLength(0);
    expect(exp.warnings.some((w) => w.includes("Ghost"))).toBe(true);
    expect(exp.warnings.some((w) => w.includes("no notes"))).toBe(true);
  });

  it("carries through v2 windowing warnings (e.g. looping clips)", () => {
    const b = buildBaseExport({
      ...base,
      tracks: [midiTrack("Loop", [clip([{ pitch: 36, startTime: 0, duration: 1 }], { looping: true })])],
    });
    const exp = applyRouting(b, {
      rig: "particle-vfx",
      targets,
      routes: [{ source: sourceId.track("Loop"), target: "Glow" }],
    });
    expect(exp.warnings.some((w) => w.includes("looping"))).toBe(true);
  });

  it("normalizes route shaping (defaults + follow handling)", () => {
    const b = drumAndPad();
    const exp = applyRouting(b, {
      rig: "particle-vfx",
      targets,
      routes: [{ source: sourceId.track("Pad"), target: "Hue", mode: "follow", follow: "velocity" }],
    });
    const r = exp.routes[0]!;
    expect(r.mode).toBe("follow");
    expect(r.follow).toBe("velocity");
    expect(r.decay).toBe(DEFAULT_DECAY_FRAMES);
    expect(r.polyphony).toBe("max");
  });
});

describe("resolveTargets", () => {
  it("fills slot from name and dedupes slots", () => {
    const out = resolveTargets([
      { name: "Glow!", outputRange: [0, 1], combine: "max" },
      { name: "Glow?", outputRange: [0, 1], combine: "max" },
      { name: "Hue", slot: "Hue", binding: "hue", outputRange: [0, 1], combine: "max" },
    ]);
    expect(out.map((t) => t.slot)).toEqual(["Glow", "Glow_2", "Hue"]);
    expect(out[2]!.binding).toBe("hue");
  });
});

describe("buildDialogContext", () => {
  const base = () => drumAndPad();

  it("defaults to particle-vfx, exposes track + synth sources, computes bars", () => {
    const ctx = buildDialogContext(base(), { defaultFilename: "latest" });
    expect(ctx.rig).toBe("particle-vfx");
    expect(ctx.rigs.map((r) => r.id)).toEqual(["particle-vfx", "generic"]);
    expect(ctx.targets.map((t) => t.name)).toContain("Glow");
    // 2 track sources (Drums, Pad) + all synth kinds
    const trackSrc = ctx.sources.filter((s) => s.kind === "track").map((s) => s.label);
    expect(trackSrc).toEqual(["Drums", "Pad"]);
    expect(ctx.sources.filter((s) => s.kind === "synth")).toHaveLength(SYNTH_KINDS.length);
    expect(ctx.meta.bars).toBe("4"); // 16 beats / 4
    expect(ctx.windowBeats).toBe(16);
    expect(ctx.routes).toEqual([]);
  });

  it("carries a track source's note count, color, and onsets", () => {
    const ctx = buildDialogContext(base(), { defaultFilename: "latest" });
    const drums = ctx.sources.find((s) => s.label === "Drums")!;
    expect(drums.noteCount).toBe(4);
    expect(drums.color).toBe(0xff0000);
    expect(drums.onsets).toEqual([0, 1, 2, 4]);
  });

  it("labels split lanes with drum-rack pad names when present", () => {
    const b = buildBaseExport({
      bpm: 120,
      beatsPerBar: 4,
      window: { startBeat: 0, endBeat: 16 },
      cuePoints: [],
      tracks: [
        {
          ...midiTrack("Beat", [
            clip([
              { pitch: 36, startTime: 0, duration: 1 },
              { pitch: 39, startTime: 1, duration: 1 }, // GM "Hand Clap"
            ]),
          ]),
          padNames: { 36: "808 Kick", 39: "Vinyl Clap" },
        },
      ],
    });
    const ctx = buildDialogContext(b, { defaultFilename: "latest" });
    const beat = ctx.sources.find((s) => s.label === "Beat")!;
    expect(beat.pitches?.map((p) => p.label)).toEqual(["808 Kick", "Vinyl Clap"]);
  });

  it("attaches a pitch breakdown only to multi-pitch track sources", () => {
    const ctx = buildDialogContext(base(), { defaultFilename: "latest" });
    const drums = ctx.sources.find((s) => s.label === "Drums")!;
    const pad = ctx.sources.find((s) => s.label === "Pad")!;
    // drumAndPad() carries no padNames (not a Drum Rack) → note-name lanes.
    expect(drums.pitches?.map((p) => p.label)).toEqual(["C1", "D1", "F#1"]);
    expect(pad.pitches).toBeUndefined(); // single pitch → nothing to split
    expect(ctx.sources.find((s) => s.kind === "synth")!.pitches).toBeUndefined();
  });

  it("seeds from a saved config (rig, targets, normalized routes)", () => {
    const saved: RoutingConfig = {
      rig: "generic",
      targets: [{ name: "Glow", slot: "Glow", outputRange: [0, 1], combine: "max" }],
      routes: [{ source: sourceId.track("Drums"), target: "Glow" }],
    };
    const ctx = buildDialogContext(base(), { saved, defaultFilename: "latest", key: "A min" });
    expect(ctx.rig).toBe("generic");
    expect(ctx.targets.map((t) => t.name)).toEqual(["Glow"]);
    expect(ctx.routes[0]!.mode).toBe("pulse"); // normalized default
    expect(ctx.meta.key).toBe("A min");
  });

  it("falls back to the default rig when saved rig is unknown", () => {
    const ctx = buildDialogContext(base(), {
      saved: { rig: "nope", targets: [], routes: [] },
      defaultFilename: "latest",
    });
    expect(ctx.rig).toBe("particle-vfx");
    expect(ctx.targets.map((t) => t.name)).toContain("Glow");
  });
});
