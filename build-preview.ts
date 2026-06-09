// Dev-only: assemble a standalone dialog HTML with a realistic sample context,
// so the webview can be loaded in a browser (Chrome DevTools MCP) for visual
// + interaction checks without launching Live. Writes dist/preview.html.
//   npx tsx build-preview.ts   →   open dist/preview.html
import * as esbuild from "esbuild";
import * as fs from "node:fs";

const ui = await esbuild.build({
  entryPoints: ["src/webview/main.ts"],
  bundle: true,
  format: "iife",
  platform: "browser",
  write: false,
  loader: { ".glsl": "text" }, // inline the header shaders as strings
  logLevel: "info",
});
const uiJs = ui.outputFiles[0]!.text;

// onset beats for a 4-bar (16-beat) window, per source.
const every = (step: number, off = 0) => {
  const out: number[] = [];
  for (let b = off; b < 16; b += step) out.push(+b.toFixed(3));
  return out;
};

const PARTICLE = {
  id: "particle-vfx",
  name: "Particle / VFX",
  targets: [
    { name: "Glow", slot: "Glow", binding: "emission", outputRange: [0.2, 1.0], combine: "max" },
    { name: "Population", slot: "Population", binding: "scale-gate", outputRange: [0, 1], combine: "sum" },
    { name: "Hue", slot: "Hue", binding: "hue", outputRange: [0, 1], combine: "max" },
    { name: "Drift", slot: "Drift", binding: "offset", outputRange: [0, 1], combine: "max" },
    { name: "Cam-shake", slot: "CamShake", binding: "camera", outputRange: [0, 1], combine: "max" },
  ],
};
const GENERIC = {
  id: "generic",
  name: "Generic",
  targets: [
    { name: "Glow", slot: "Glow", binding: "emission", outputRange: [0, 1], combine: "max" },
    { name: "Motion", slot: "Motion", binding: "offset", outputRange: [0, 1], combine: "max" },
  ],
};

const ctx = {
  meta: { bpm: 122, beatsPerBar: 4, bars: "4", durSec: 7.9, key: "A min" },
  defaultFilename: "latest",
  windowBeats: 16,
  rigs: [PARTICLE, GENERIC],
  rig: "particle-vfx",
  targets: PARTICLE.targets,
  sources: [
    // A whole-kit drum track that can be split into per-pad pitch lanes.
    {
      id: "track:Drums", kind: "track", label: "Drums", trackName: "Drums", color: 0xe0556a, noteCount: 56, onsets: every(0.5),
      pitches: [
        { pitch: 36, note: "C1", label: "Kick", noteCount: 16, onsets: every(1) },
        { pitch: 38, note: "D1", label: "Snare", noteCount: 8, onsets: every(2, 1) },
        { pitch: 42, note: "F#1", label: "Closed Hi-Hat", noteCount: 28, onsets: every(0.5) },
        { pitch: 46, note: "A#1", label: "Open Hi-Hat", noteCount: 4, onsets: every(4, 0.5) },
      ],
    },
    { id: "track:Bass", kind: "track", label: "Bass", trackName: "Bass", color: 0x5a8fe0, noteCount: 12, onsets: every(1.333) },
    // A melodic (non-drum) multi-pitch track: lanes are plain NOTE NAMES, never
    // GM drum names — even though the pitches fall in the GM percussion range.
    {
      id: "track:Serum", kind: "track", label: "Serum", trackName: "Serum", color: 0x8a6fe0, noteCount: 14, onsets: every(1, 0.25),
      pitches: [
        { pitch: 48, note: "C2", label: "C2", noteCount: 4, onsets: every(4, 0.25) },
        { pitch: 51, note: "D#2", label: "D#2", noteCount: 5, onsets: every(3, 0.25) },
        { pitch: 55, note: "G2", label: "G2", noteCount: 5, onsets: every(3, 1.25) },
      ],
    },
    { id: "track:Pad", kind: "track", label: "Pad", trackName: "Pad", color: 0x4fb89a, noteCount: 4, onsets: every(4) },
    { id: "synth:beat-phase", kind: "synth", label: "beat-phase", noteCount: 0, onsets: [] },
    { id: "synth:bar-phase", kind: "synth", label: "bar-phase", noteCount: 0, onsets: [] },
    { id: "synth:cue-steps", kind: "synth", label: "cue-steps", noteCount: 0, onsets: [] },
  ],
  routes: [
    // A pre-wired split route — the Drums track should start expanded for it.
    { source: "split:Drums:36", target: "Glow", mode: "pulse", attack: 2, decay: 6, polyphony: "max", velocitySensitive: true },
    { source: "track:Bass", target: "Glow", mode: "pulse", attack: 0, decay: 10, polyphony: "max", velocitySensitive: true },
    { source: "track:Pad", target: "Drift", mode: "gate", attack: 4, decay: 24, polyphony: "sum", velocitySensitive: false },
    { source: "track:Serum", target: "Hue", mode: "follow", follow: "pitch", attack: 0, decay: 8, polyphony: "max", velocitySensitive: true },
  ],
  warnings: [],
};

const template = fs.readFileSync("src/webview/interface.html", "utf8");
const html = template
  .replace("__CTX_JSON__", () => JSON.stringify(ctx))
  .replace("/*__UI_BUNDLE__*/", () => uiJs);

fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/preview.html", html);
console.log("wrote dist/preview.html");
