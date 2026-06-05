import { describe, it, expect } from "vitest";
import { DEFAULT_DECAY_FRAMES, type BuildExportOptions, type TrackInput } from "./blender.js";
import {
  applyRouting,
  buildBaseExport,
  normalizeRoute,
  splitByPitch,
  synthSource,
  sourceId,
  findRig,
  RIG_BIOLUMINESCENT_DRIFT,
  SCHEMA_VERSION_V3,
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
  it("recalls the bioluminescent_drift rig and its target slots", () => {
    const rig = findRig("bioluminescent_drift");
    expect(rig).toBe(RIG_BIOLUMINESCENT_DRIFT);
    expect(rig!.targets.map((t) => t.name)).toContain("Glow");
  });
});

describe("applyRouting", () => {
  const targets: TargetSpec[] = RIG_BIOLUMINESCENT_DRIFT.targets;

  it("resolves track + split + synth sources referenced by routes", () => {
    const b = drumAndPad();
    const cfg: RoutingConfig = {
      rig: "bioluminescent_drift",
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
      rig: "bioluminescent_drift",
      targets,
      routes: [{ source: sourceId.track("Pad"), target: "Glow" }],
    });
    expect(exp.targets.map((t) => t.name)).toEqual(["Glow"]); // not all 5
  });

  it("merges many sources into one target (many-to-one)", () => {
    const b = drumAndPad();
    const exp = applyRouting(b, {
      rig: "bioluminescent_drift",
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
      rig: "bioluminescent_drift",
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
      rig: "bioluminescent_drift",
      targets,
      routes: [{ source: sourceId.track("Pad"), target: "Nope" }],
    });
    expect(exp.routes).toHaveLength(0);
    expect(exp.warnings.some((w) => w.includes('target "Nope"'))).toBe(true);
  });

  it("drops routes to unknown / empty sources with a warning", () => {
    const b = drumAndPad();
    const exp = applyRouting(b, {
      rig: "bioluminescent_drift",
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
      rig: "bioluminescent_drift",
      targets,
      routes: [{ source: sourceId.track("Loop"), target: "Glow" }],
    });
    expect(exp.warnings.some((w) => w.includes("looping"))).toBe(true);
  });

  it("normalizes route shaping (defaults + follow handling)", () => {
    const b = drumAndPad();
    const exp = applyRouting(b, {
      rig: "bioluminescent_drift",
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
