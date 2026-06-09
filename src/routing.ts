// routing.ts — schema v3, the "model B" routing layer.
//
// Where blender.ts (v2) is 1:1 (each MIDI track → one Blender channel), v3 is a
// router: many SOURCES (tracks, pitch-split lanes, tempo-locked synth signals)
// feed many TARGETS (named animation-role slots defined by a rig) over ROUTES
// (source→target edges carrying the shaping). Many-to-one and one-to-many are
// the whole point — Kick + Pad → Glow, Kick → Glow *and* Cam-shake.
//
// This module is PURE (no SDK imports) so it stays unit-testable. It reuses v2's
// tested windowing: buildExport() does note extraction / sec conversion / cue
// filtering / warnings, and we transform its per-track output into sources. The
// Blender add-on bakes each target = combine(its routes' shaped envelopes) from
// the raw source notes, so the JSON stays portable and re-bakable.
//
// See DESIGN.md → "Routing model (decided: B)" and "JSON contract (schema v3)".
import {
  buildExport,
  sanitizeChannel,
  DEFAULT_DECAY_FRAMES,
  type BuildExportOptions,
  type ExportCue,
  type ExportNote,
  type BlenderExport,
} from "./blender.js";

export const SCHEMA_VERSION_V3 = 3;

// ---- source / target / route shapes (the v3 JSON contract) -----------------

export type SourceKind = "track" | "split" | "synth";

// Tempo-locked signals that have no notes; the add-on synthesizes them from
// meta (+ cuePoints for cue-steps). 0→1 sawtooths and a section step function.
export type SynthKind = "beat-phase" | "bar-phase" | "cue-steps";

export interface ExportSource {
  id: string; // stable: "track:<name>" | "split:<name>:<pitch>" | "synth:<kind>"
  kind: SourceKind;
  trackName?: string; // present for track/split
  color?: number; // Live packed color, when available (track/split)
  params?: Record<string, number | string>; // split: {pitch}; synth: {kind}
  padNames?: Record<number, string>; // drum-rack pad names by pitch (track only)
  notes: ExportNote[]; // empty for synth
  onsets: number[]; // sorted absolute beats of note starts
}

export type CombineMode = "max" | "sum";

export interface ExportTarget {
  name: string; // role name, e.g. "Glow"
  slot: string; // MusicCtrl custom-prop the rig's drivers read (sanitized/unique)
  binding?: string; // hint for humans/rig, e.g. "emission"
  outputRange: [number, number]; // map the shaped signal into a usable range
  combine: CombineMode; // how multiple incoming routes are merged
}

export type RouteMode = "pulse" | "gate" | "follow";
export type FollowProp = "pitch" | "velocity";
export type Polyphony = "max" | "sum" | "count";

export interface ExportRoute {
  source: string; // source id
  target: string; // target name
  mode: RouteMode;
  follow?: FollowProp; // only meaningful for mode "follow"
  attack: number; // frames
  decay: number; // frames (release time for gate)
  polyphony: Polyphony; // chord aggregation
  velocitySensitive: boolean; // does velocity modulate the peak
}

export interface BlenderExportV3 {
  schemaVersion: number; // 3
  meta: BlenderExport["meta"]; // identical meta block to v2
  sources: ExportSource[];
  targets: ExportTarget[];
  routes: ExportRoute[];
  cuePoints: ExportCue[];
  warnings: string[];
}

// ---- rig presets -----------------------------------------------------------

// A target as authored in a rig preset (slot may be omitted → derived from name).
export interface TargetSpec {
  name: string;
  slot?: string;
  binding?: string;
  outputRange: [number, number];
  combine: CombineMode;
}

export interface RigPreset {
  id: string;
  name: string;
  targets: TargetSpec[];
}

// A particle/VFX rig — the bundled example for a typical audio-reactive scene.
// Each slot is a MusicCtrl custom prop the rig's Blender drivers read
// (e.g. glow = gbase + kick * beat_pulse).
export const RIG_PARTICLE_VFX: RigPreset = {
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

// A neutral starting point for a brand-new rig.
export const RIG_GENERIC: RigPreset = {
  id: "generic",
  name: "Generic",
  targets: [
    { name: "Glow", slot: "Glow", binding: "emission", outputRange: [0, 1], combine: "max" },
    { name: "Motion", slot: "Motion", binding: "offset", outputRange: [0, 1], combine: "max" },
  ],
};

export const RIG_PRESETS: RigPreset[] = [RIG_PARTICLE_VFX, RIG_GENERIC];

export function findRig(id: string): RigPreset | undefined {
  return RIG_PRESETS.find((r) => r.id === id);
}

// Catalog of synth source kinds (for the dialog's source picker).
export const SYNTH_KINDS: { kind: SynthKind; label: string }[] = [
  { kind: "beat-phase", label: "Beat phase (0→1 per beat)" },
  { kind: "bar-phase", label: "Bar phase (0→1 per bar)" },
  { kind: "cue-steps", label: "Cue steps (section index)" },
];

// ---- pitch naming (for split-by-pitch lanes in the dialog) -----------------

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

// General MIDI percussion map (channel-10 standard). Drum Racks don't have to
// follow it, but it's the right default guess for naming a kit's pads.
export const GM_DRUM_NAMES: Record<number, string> = {
  35: "Acoustic Bass Drum", 36: "Kick", 37: "Side Stick", 38: "Snare",
  39: "Hand Clap", 40: "Electric Snare", 41: "Low Floor Tom", 42: "Closed Hi-Hat",
  43: "High Floor Tom", 44: "Pedal Hi-Hat", 45: "Low Tom", 46: "Open Hi-Hat",
  47: "Low-Mid Tom", 48: "Hi-Mid Tom", 49: "Crash 1", 50: "High Tom",
  51: "Ride 1", 52: "China", 53: "Ride Bell", 54: "Tambourine", 55: "Splash",
  56: "Cowbell", 57: "Crash 2", 58: "Vibraslap", 59: "Ride 2", 60: "Hi Bongo",
  61: "Low Bongo", 62: "Mute Hi Conga", 63: "Open Hi Conga", 64: "Low Conga",
  65: "High Timbale", 66: "Low Timbale", 67: "High Agogo", 68: "Low Agogo",
  69: "Cabasa", 70: "Maracas", 71: "Short Whistle", 72: "Long Whistle",
  73: "Short Guiro", 74: "Long Guiro", 75: "Claves", 76: "Hi Wood Block",
  77: "Low Wood Block", 78: "Mute Cuica", 79: "Open Cuica", 80: "Mute Triangle",
  81: "Open Triangle",
};

// MIDI note → name with octave, using Live's default convention (C3 = 60).
export function noteName(pitch: number): string {
  const name = NOTE_NAMES[((pitch % 12) + 12) % 12];
  const octave = Math.floor(pitch / 12) - 2;
  return `${name}${octave}`;
}

// Human label for a pitch lane: GM drum name when in the percussion range,
// otherwise the note name. The note name is always available separately.
export function pitchLabel(pitch: number): string {
  return GM_DRUM_NAMES[pitch] ?? noteName(pitch);
}

// ---- route shaping defaults ------------------------------------------------

export const DEFAULT_ROUTE: Omit<ExportRoute, "source" | "target"> = {
  mode: "pulse",
  attack: 0,
  decay: DEFAULT_DECAY_FRAMES,
  polyphony: "max",
  velocitySensitive: true,
};

// Fill a partial route (e.g. straight from the dialog / persisted JSON) with the
// defaults above, dropping `follow` unless the mode actually uses it.
export function normalizeRoute(r: Partial<ExportRoute> & { source: string; target: string }): ExportRoute {
  const mode = r.mode ?? DEFAULT_ROUTE.mode;
  const route: ExportRoute = {
    source: r.source,
    target: r.target,
    mode,
    attack: r.attack ?? DEFAULT_ROUTE.attack,
    decay: r.decay !== undefined && r.decay > 0 ? r.decay : DEFAULT_ROUTE.decay,
    polyphony: r.polyphony ?? DEFAULT_ROUTE.polyphony,
    velocitySensitive: r.velocitySensitive ?? DEFAULT_ROUTE.velocitySensitive,
  };
  if (mode === "follow") route.follow = r.follow ?? "pitch";
  return route;
}

// ---- source ids ------------------------------------------------------------

export const sourceId = {
  track: (name: string) => `track:${name}`,
  split: (name: string, pitch: number) => `split:${name}:${pitch}`,
  synth: (kind: SynthKind) => `synth:${kind}`,
};

// ---- base export: raw track sources from the window ------------------------

export interface BaseExport {
  meta: BlenderExport["meta"];
  trackSources: ExportSource[]; // one per MIDI track with notes in window
  cuePoints: ExportCue[];
  warnings: string[];
}

// Build the base data the dialog routes from: reuse v2 buildExport for all the
// tested windowing, then expose each MIDI track (that has notes) as a source.
export function buildBaseExport(opts: BuildExportOptions): BaseExport {
  const v2 = buildExport(opts);
  const trackSources: ExportSource[] = v2.tracks
    .filter((t) => t.type === "midi" && t.noteCount > 0)
    .map((t) => ({
      id: sourceId.track(t.name),
      kind: "track" as const,
      trackName: t.name,
      ...(t.color !== undefined ? { color: t.color } : {}),
      ...(t.padNames ? { padNames: t.padNames } : {}),
      notes: t.notes,
      onsets: t.onsets,
    }));
  return { meta: v2.meta, trackSources, cuePoints: v2.cuePoints, warnings: v2.warnings };
}

// Derive a single-pitch lane from a track source (e.g. one drum-rack pad).
export function splitByPitch(track: ExportSource, pitch: number): ExportSource {
  const notes = track.notes.filter((n) => n.pitch === pitch);
  return {
    id: sourceId.split(track.trackName ?? track.id, pitch),
    kind: "split",
    ...(track.trackName !== undefined ? { trackName: track.trackName } : {}),
    ...(track.color !== undefined ? { color: track.color } : {}),
    params: { pitch },
    notes,
    onsets: [...new Set(notes.map((n) => n.beat))].sort((a, b) => a - b),
  };
}

// A note-less, tempo-locked source the add-on synthesizes at bake time.
export function synthSource(kind: SynthKind): ExportSource {
  return { id: sourceId.synth(kind), kind: "synth", params: { kind }, notes: [], onsets: [] };
}

// ---- routing: assemble the final v3 export ---------------------------------

export interface RoutingConfig {
  rig: string; // rig preset id (for recall/labeling)
  targets: TargetSpec[]; // resolved target list (rig defaults + user edits)
  routes: (Partial<ExportRoute> & { source: string; target: string })[];
}

// Resolve a route's source id against the base tracks, materializing split /
// synth sources on demand. Returns null (with a reason) for an unresolvable id.
function resolveSource(
  id: string,
  trackByName: Map<string, ExportSource>,
): { source: ExportSource } | { error: string } {
  if (id.startsWith("track:")) {
    const name = id.slice("track:".length);
    const t = trackByName.get(name);
    return t ? { source: t } : { error: `unknown track "${name}"` };
  }
  if (id.startsWith("split:")) {
    // split:<name>:<pitch> — name may itself contain ':', pitch is the last seg.
    const rest = id.slice("split:".length);
    const cut = rest.lastIndexOf(":");
    const name = cut >= 0 ? rest.slice(0, cut) : rest;
    const pitch = Number(cut >= 0 ? rest.slice(cut + 1) : NaN);
    const t = trackByName.get(name);
    if (!t) return { error: `split of unknown track "${name}"` };
    if (!Number.isInteger(pitch)) return { error: `bad split pitch in "${id}"` };
    return { source: splitByPitch(t, pitch) };
  }
  if (id.startsWith("synth:")) {
    const kind = id.slice("synth:".length) as SynthKind;
    if (!SYNTH_KINDS.some((s) => s.kind === kind)) return { error: `unknown synth "${kind}"` };
    return { source: synthSource(kind) };
  }
  return { error: `unrecognized source id "${id}"` };
}

// Produce the final v3 export. Emits only the sources and targets actually
// referenced by (valid) routes — no dangling nodes. Routes whose source or
// target can't be resolved are dropped with a warning rather than failing.
export function applyRouting(base: BaseExport, config: RoutingConfig): BlenderExportV3 {
  const warnings = [...base.warnings];
  const trackByName = new Map(base.trackSources.map((s) => [s.trackName!, s]));

  // Resolve target specs into emitted targets, with unique sanitized slots.
  const usedSlots = new Set<string>();
  const targetByName = new Map<string, ExportTarget>();
  for (const spec of config.targets) {
    if (targetByName.has(spec.name)) {
      warnings.push(`Duplicate target "${spec.name}" ignored.`);
      continue;
    }
    targetByName.set(spec.name, {
      name: spec.name,
      slot: sanitizeChannel(spec.slot ?? spec.name, usedSlots),
      ...(spec.binding !== undefined ? { binding: spec.binding } : {}),
      outputRange: spec.outputRange,
      combine: spec.combine,
    });
  }

  const sourcesById = new Map<string, ExportSource>();
  const routes: ExportRoute[] = [];
  const usedTargets = new Set<string>();

  for (const raw of config.routes) {
    const target = targetByName.get(raw.target);
    if (!target) {
      warnings.push(`Route dropped: target "${raw.target}" is not defined by the rig.`);
      continue;
    }
    const resolved = resolveSource(raw.source, trackByName);
    if ("error" in resolved) {
      warnings.push(`Route dropped: ${resolved.error}.`);
      continue;
    }
    const src = resolved.source;
    if (src.kind !== "synth" && src.notes.length === 0) {
      warnings.push(`Route dropped: source "${src.id}" has no notes in the window.`);
      continue;
    }
    sourcesById.set(src.id, src);
    usedTargets.add(target.name);
    routes.push(normalizeRoute({ ...raw, source: src.id, target: target.name }));
  }

  return {
    schemaVersion: SCHEMA_VERSION_V3,
    meta: base.meta,
    sources: [...sourcesById.values()],
    // Keep only targets that actually receive a route, in their configured order.
    targets: config.targets
      .map((s) => targetByName.get(s.name))
      .filter((t): t is ExportTarget => !!t && usedTargets.has(t.name)),
    routes,
    cuePoints: base.cuePoints,
    warnings,
  };
}

// ---- dialog context (extension → webview contract) ------------------------

// Resolve a rig's TargetSpec[] into emitted targets with unique sanitized
// slots — the shape both the dialog and applyRouting work with.
export function resolveTargets(specs: TargetSpec[]): ExportTarget[] {
  const used = new Set<string>();
  return specs.map((s) => ({
    name: s.name,
    slot: sanitizeChannel(s.slot ?? s.name, used),
    ...(s.binding !== undefined ? { binding: s.binding } : {}),
    outputRange: s.outputRange,
    combine: s.combine,
  }));
}

// One distinct pitch within a track — the raw material for a split lane.
export interface DialogPitch {
  pitch: number;
  note: string; // note name with octave, e.g. "C1"
  label: string; // GM drum name when known, else the note name
  noteCount: number;
  onsets: number[];
}

export interface DialogSource {
  id: string;
  kind: SourceKind;
  label: string;
  trackName?: string;
  color?: number;
  noteCount: number;
  onsets?: number[];
  pitches?: DialogPitch[]; // present on track sources with ≥2 distinct pitches
}

// Group a track's notes into per-pitch lanes (sorted low→high), each carrying
// its own count + onsets so the dialog can render meters and wire it directly.
// Lanes are labeled with the note name by default; `padNames` (a Drum Rack's
// pad-name-by-pitch, supplied by the extension only for actual Drum Racks)
// overrides per pitch. GM drum names are NOT applied here — a melodic track
// whose pitches happen to fall in the GM percussion range must stay note-named;
// the GM guess belongs to drum-pad labeling in the extension (see pitchLabel).
export function pitchBreakdown(notes: ExportNote[], padNames?: Record<number, string>): DialogPitch[] {
  const byPitch = new Map<number, ExportNote[]>();
  for (const n of notes) {
    const arr = byPitch.get(n.pitch);
    if (arr) arr.push(n);
    else byPitch.set(n.pitch, [n]);
  }
  return [...byPitch.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pitch, ns]) => ({
      pitch,
      note: noteName(pitch),
      label: padNames?.[pitch] ?? noteName(pitch),
      noteCount: ns.length,
      onsets: [...new Set(ns.map((n) => n.beat))].sort((a, b) => a - b),
    }));
}

export interface DialogRig {
  id: string;
  name: string;
  targets: ExportTarget[];
}

export interface DialogContext {
  meta: { bpm: number; beatsPerBar: number; bars: string; durSec: number; key?: string };
  defaultFilename: string;
  windowBeats: number;
  rigs: DialogRig[];
  rig: string;
  targets: ExportTarget[];
  sources: DialogSource[];
  routes: ExportRoute[];
  warnings: string[];
}

// What the dialog posts back (mirrors RoutingConfig + a filename).
export interface DialogResult {
  filename: string;
  rig: string;
  targets: ExportTarget[];
  routes: ExportRoute[];
}

// Build the context the export dialog renders: track + synth sources, the
// available rigs, and the saved routing (or rig defaults) to seed it.
export function buildDialogContext(
  base: BaseExport,
  opts: { saved?: RoutingConfig; defaultFilename: string; key?: string },
): DialogContext {
  const rigs: DialogRig[] = RIG_PRESETS.map((r) => ({
    id: r.id,
    name: r.name,
    targets: resolveTargets(r.targets),
  }));
  const rigId = opts.saved?.rig && findRig(opts.saved.rig) ? opts.saved.rig : RIG_PARTICLE_VFX.id;
  const rig = findRig(rigId)!;
  const targets = opts.saved?.targets?.length
    ? resolveTargets(opts.saved.targets)
    : resolveTargets(rig.targets);

  const sources: DialogSource[] = [
    ...base.trackSources.map((s) => {
      const pitches = pitchBreakdown(s.notes, s.padNames);
      return {
        id: s.id,
        kind: "track" as const,
        label: s.trackName ?? s.id,
        ...(s.trackName !== undefined ? { trackName: s.trackName } : {}),
        ...(s.color !== undefined ? { color: s.color } : {}),
        noteCount: s.notes.length,
        onsets: s.onsets,
        // Only worth splitting when there's more than one pad/pitch to isolate.
        ...(pitches.length >= 2 ? { pitches } : {}),
      };
    }),
    ...SYNTH_KINDS.map((k) => ({
      id: sourceId.synth(k.kind),
      kind: "synth" as const,
      label: k.kind,
      noteCount: 0,
      onsets: [] as number[],
    })),
  ];

  const bars = base.meta.beatsPerBar
    ? (base.meta.window.durBeats / base.meta.beatsPerBar).toFixed(0)
    : "?";

  return {
    meta: {
      bpm: base.meta.bpm,
      beatsPerBar: base.meta.beatsPerBar,
      bars,
      durSec: base.meta.window.durSec,
      ...(opts.key ? { key: opts.key } : {}),
    },
    defaultFilename: opts.defaultFilename,
    windowBeats: base.meta.window.durBeats,
    rigs,
    rig: rigId,
    targets,
    sources,
    routes: (opts.saved?.routes ?? []).map(normalizeRoute),
    warnings: base.warnings,
  };
}

// One-line human summary for the log.
export function summarizeV3(exp: BlenderExportV3): string {
  const bars = exp.meta.beatsPerBar
    ? (exp.meta.window.durBeats / exp.meta.beatsPerBar).toFixed(1)
    : "?";
  return (
    `${exp.routes.length} route(s): ${exp.sources.length} source(s) → ` +
    `${exp.targets.length} target(s), ${exp.cuePoints.length} cue(s) — ` +
    `${bars} bars / ${exp.meta.window.durSec.toFixed(1)}s @ ${exp.meta.bpm} BPM`
  );
}
