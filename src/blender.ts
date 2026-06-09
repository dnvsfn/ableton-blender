// blender.ts — build a Blender-friendly JSON export of an arrangement window,
// plus apply the per-track config chosen in the export dialog.
//
// Pure logic only (no SDK imports) so it stays unit-testable. extension.ts does
// the SDK reads, flattens them into the plain inputs below, calls buildExport()
// to populate the dialog, then applyConfig() with the dialog's result before
// writing. The JSON is consumed by blender/import_live_export.py.
//
// Time origin: every `beat` is absolute (arrangement beat 0). `sec` derives
// from the single global tempo (Live 1.0.0 exposes no tempo *map*). The Blender
// side offsets by meta.window.startBeat to land the window at frame 0.

// v2 adds per-track `channel` (Blender custom-prop name) and `decay` (envelope
// frames), chosen in the export dialog and embedded so the importer needs no
// per-rig editing.
export const SCHEMA_VERSION = 2;

// Convention for turning a clip-local note time into an absolute arrangement
// beat. Surfaced in meta so the Blender side (or a future Live build) can adapt
// if the offset semantics ever change.
export const NOTE_TIME_CONVENTION =
  "beat = clip.startTime + (note.startTime - clip.startMarker)";

export const DEFAULT_DECAY_FRAMES = 8;

// ---- plain inputs (filled by extension.ts from resolved SDK objects) -------

export interface NoteInput {
  pitch: number;
  startTime: number; // clip-local beats
  duration: number; // beats
  velocity?: number; // 0..127
  muted?: boolean;
}

export interface ClipInput {
  name: string;
  startBeat: number; // arrangement position (clip.startTime)
  endBeat: number; // clip.endTime
  startMarker: number; // clip.startMarker (content offset)
  looping: boolean;
  color?: number; // Live packed color, if available
  notes: NoteInput[];
}

export interface TrackInput {
  index: number;
  name: string;
  type: "midi" | "audio";
  muted: boolean;
  soloed: boolean;
  clips: ClipInput[]; // audio tracks carry clips with empty notes
  // Drum-rack pad names by trigger pitch (e.g. {36:"Kick",38:"Snare"}), read
  // from the track's Drum Rack device when present — used to label split lanes.
  padNames?: Record<number, string>;
}

export interface CueInput {
  beat: number;
  name: string;
}

export interface ExportWindow {
  startBeat: number;
  endBeat: number;
}

export interface BuildExportOptions {
  bpm: number;
  beatsPerBar: number;
  window: ExportWindow;
  tracks: TrackInput[];
  cuePoints: CueInput[];
}

// ---- output shape (the contract the Blender importer reads) ----------------

export interface ExportNote {
  pitch: number;
  velocity: number;
  beat: number; // absolute arrangement beat
  sec: number; // absolute seconds
  durBeats: number;
  durSec: number;
  clip: string; // source clip name (debugging / per-clip grouping)
}

export interface ExportTrack {
  index: number;
  name: string; // original Live track name
  channel: string; // Blender custom-prop name (sanitized; dialog-overridable)
  decay: number; // envelope decay in frames (dialog-overridable)
  type: "midi" | "audio";
  muted: boolean;
  soloed: boolean;
  color?: number;
  noteCount: number;
  notes: ExportNote[];
  onsets: number[]; // sorted absolute beats of note starts (handy for triggers)
  padNames?: Record<number, string>; // drum-rack pad names by trigger pitch
}

export interface ExportCue {
  name: string;
  beat: number;
  sec: number;
}

export interface BlenderExport {
  schemaVersion: number;
  meta: {
    bpm: number;
    beatsPerBar: number;
    secondsPerBeat: number;
    noteTimeConvention: string;
    // Capabilities NOT present in this export, so the consumer doesn't assume
    // they were dropped silently:
    limitations: string[];
    window: {
      startBeat: number;
      endBeat: number;
      startSec: number;
      endSec: number;
      durBeats: number;
      durSec: number;
    };
  };
  tracks: ExportTrack[];
  cuePoints: ExportCue[];
  noteCountTotal: number;
  warnings: string[];
}

// ---- per-track config chosen in the export dialog --------------------------

export interface TrackConfig {
  include: boolean;
  channel: string;
  decay: number;
}

// Keyed by original track name (stable across re-orders, unlike index).
export interface ExportConfig {
  tracks: Record<string, TrackConfig>;
}

const DEFAULT_VELOCITY = 100;

// A custom-prop name that's safe for a Blender driver path and unique within
// the given set (which it mutates). Mirrored in import_live_export.py for v1
// files; v2 files carry the resolved name so the importer doesn't re-derive it.
export function sanitizeChannel(name: string, used: Set<string>): string {
  let base = Array.from(name)
    .map((c) => (/[a-zA-Z0-9]/.test(c) ? c : "_"))
    .join("")
    .replace(/^_+|_+$/g, "");
  if (!base) base = "ch";
  if (/[0-9]/.test(base[0]!)) base = "ch_" + base;
  let out = base;
  let n = 2;
  while (used.has(out)) {
    out = `${base}_${n}`;
    n += 1;
  }
  used.add(out);
  return out;
}

// Absolute arrangement beat for a note, per NOTE_TIME_CONVENTION.
function absoluteBeat(clip: ClipInput, note: NoteInput): number {
  return clip.startBeat + (note.startTime - clip.startMarker);
}

export function buildExport(opts: BuildExportOptions): BlenderExport {
  const { bpm, beatsPerBar, window, tracks, cuePoints } = opts;
  const secondsPerBeat = bpm > 0 ? 60 / bpm : 0;
  const toSec = (beat: number) => +(beat * secondsPerBeat).toFixed(6);
  const inWindow = (beat: number) =>
    beat >= window.startBeat - 1e-9 && beat < window.endBeat - 1e-9;

  const warnings: string[] = [];
  const exportTracks: ExportTrack[] = [];
  const usedChannels = new Set<string>();
  let noteCountTotal = 0;

  for (const track of tracks) {
    const notes: ExportNote[] = [];
    let sawLoopedClip = false;

    for (const clip of track.clips) {
      if (clip.looping) sawLoopedClip = true;
      for (const note of clip.notes) {
        if (note.muted) continue;
        const beat = absoluteBeat(clip, note);
        if (!inWindow(beat)) continue;
        notes.push({
          pitch: note.pitch,
          velocity: note.velocity ?? DEFAULT_VELOCITY,
          beat: +beat.toFixed(6),
          sec: toSec(beat),
          durBeats: +note.duration.toFixed(6),
          durSec: toSec(note.duration),
          clip: clip.name,
        });
      }
    }

    if (sawLoopedClip) {
      warnings.push(
        `Track "${track.name}" has looping clip(s); notes are exported once ` +
          `(not loop-expanded). Consolidate the clip in Live for full coverage.`,
      );
    }

    notes.sort((a, b) => a.beat - b.beat || a.pitch - b.pitch);
    const onsets = [...new Set(notes.map((n) => n.beat))].sort((a, b) => a - b);
    noteCountTotal += notes.length;

    const color = track.clips.find((c) => c.color !== undefined)?.color;

    exportTracks.push({
      index: track.index,
      name: track.name,
      channel: sanitizeChannel(track.name, usedChannels),
      decay: DEFAULT_DECAY_FRAMES,
      type: track.type,
      muted: track.muted,
      soloed: track.soloed,
      ...(color !== undefined ? { color } : {}),
      noteCount: notes.length,
      notes,
      onsets,
      ...(track.padNames ? { padNames: track.padNames } : {}),
    });
  }

  const cues: ExportCue[] = cuePoints
    .filter((c) => inWindow(c.beat))
    .map((c) => ({ name: c.name, beat: +c.beat.toFixed(6), sec: toSec(c.beat) }))
    .sort((a, b) => a.beat - b.beat);

  return {
    schemaVersion: SCHEMA_VERSION,
    meta: {
      bpm,
      beatsPerBar,
      secondsPerBeat: +secondsPerBeat.toFixed(9),
      noteTimeConvention: NOTE_TIME_CONVENTION,
      limitations: [
        "No automation envelopes (filter/reverb/etc.) — not exposed in API 1.0.0.",
        "Single global tempo only; no tempo map.",
        "Audio tracks carry metadata only; per-stem amplitude needs renderPreFxAudio (separate feature).",
        "Looping arrangement clips are not loop-expanded (see warnings).",
      ],
      window: {
        startBeat: +window.startBeat.toFixed(6),
        endBeat: +window.endBeat.toFixed(6),
        startSec: toSec(window.startBeat),
        endSec: toSec(window.endBeat),
        durBeats: +(window.endBeat - window.startBeat).toFixed(6),
        durSec: toSec(window.endBeat - window.startBeat),
      },
    },
    tracks: exportTracks,
    cuePoints: cues,
    noteCountTotal,
    warnings,
  };
}

// Apply the export dialog's per-track choices: drop excluded tracks, override
// channel name + decay, and re-dedupe channel names (user input may collide).
// Tracks absent from cfg default to included with their built-in channel/decay.
export function applyConfig(exp: BlenderExport, cfg: ExportConfig): BlenderExport {
  const used = new Set<string>();
  const tracks: ExportTrack[] = [];
  let noteCountTotal = 0;

  for (const track of exp.tracks) {
    const tc = cfg.tracks[track.name];
    if (tc && tc.include === false) continue;

    const requested = (tc?.channel ?? track.channel).trim() || track.channel;
    const channel = sanitizeChannel(requested, used);
    const decay = tc?.decay !== undefined && tc.decay > 0 ? tc.decay : track.decay;

    tracks.push({ ...track, channel, decay });
    noteCountTotal += track.noteCount;
  }

  return { ...exp, tracks, noteCountTotal };
}

// One-line human summary for the log.
export function summarize(exp: BlenderExport): string {
  const midi = exp.tracks.filter((t) => t.type === "midi" && t.noteCount > 0).length;
  const bars = exp.meta.beatsPerBar
    ? (exp.meta.window.durBeats / exp.meta.beatsPerBar).toFixed(1)
    : "?";
  return (
    `${exp.noteCountTotal} notes across ${midi} MIDI track(s), ` +
    `${exp.cuePoints.length} cue(s) — ${bars} bars / ` +
    `${exp.meta.window.durSec.toFixed(1)}s @ ${exp.meta.bpm} BPM`
  );
}
