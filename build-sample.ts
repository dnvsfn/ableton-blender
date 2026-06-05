// Dev-only: generate blender/sample-export.json from the real routing logic, so
// the fixture is guaranteed schema-v3-correct (no hand-drift). Exercises pulse,
// gate (chord/sum), follow, and a synth source.  npx tsx build-sample.ts
import * as fs from "node:fs";
import { type TrackInput } from "./src/blender.js";
import { applyRouting, buildBaseExport, resolveTargets, RIG_PARTICLE_VFX, sourceId } from "./src/routing.js";

const kickNotes = Array.from({ length: 16 }, (_, b) => ({
  pitch: 36,
  startTime: b,
  duration: 0.25,
  velocity: b % 4 === 0 ? 120 : 90,
}));
const padChord = [
  { pitch: 57, startTime: 0, duration: 8, velocity: 80 },
  { pitch: 60, startTime: 0, duration: 8, velocity: 80 },
  { pitch: 64, startTime: 0, duration: 8, velocity: 80 },
  { pitch: 59, startTime: 8, duration: 8, velocity: 70 },
  { pitch: 62, startTime: 8, duration: 8, velocity: 70 },
  { pitch: 65, startTime: 8, duration: 8, velocity: 70 },
];
const leadNotes = [60, 63, 67, 70, 67, 63].map((p, i) => ({
  pitch: p,
  startTime: i * 2 + 0.5,
  duration: 1.5,
  velocity: 100,
}));

const track = (name: string, notes: TrackInput["clips"][number]["notes"], color: number, index: number): TrackInput => ({
  index,
  name,
  type: "midi",
  muted: false,
  soloed: false,
  clips: [{ name: `${name} clip`, startBeat: 0, endBeat: 16, startMarker: 0, looping: false, color, notes }],
});

const base = buildBaseExport({
  bpm: 122,
  beatsPerBar: 4,
  window: { startBeat: 0, endBeat: 16 },
  cuePoints: [
    { beat: 0, name: "Intro" },
    { beat: 8, name: "Drop" },
  ],
  tracks: [
    track("Kick", kickNotes, 0xe0556a, 0),
    track("Pad", padChord, 0x4fb89a, 1),
    track("Lead", leadNotes, 0x8a6fe0, 2),
  ],
});

const exp = applyRouting(base, {
  rig: "particle-vfx",
  targets: resolveTargets(RIG_PARTICLE_VFX.targets),
  routes: [
    { source: sourceId.track("Kick"), target: "Glow", mode: "pulse", attack: 0, decay: 6, polyphony: "max", velocitySensitive: true },
    { source: sourceId.track("Pad"), target: "Drift", mode: "gate", attack: 4, decay: 24, polyphony: "sum", velocitySensitive: false },
    { source: sourceId.track("Lead"), target: "Hue", mode: "follow", follow: "pitch", attack: 0, decay: 8, polyphony: "max", velocitySensitive: true },
    { source: sourceId.synth("beat-phase"), target: "Population", mode: "pulse", attack: 0, decay: 8, polyphony: "max", velocitySensitive: true },
  ],
});

fs.writeFileSync("blender/sample-export.json", JSON.stringify(exp, null, 2) + "\n");
console.log(`wrote blender/sample-export.json — ${exp.sources.length} sources, ${exp.routes.length} routes, ${exp.targets.length} targets`);
