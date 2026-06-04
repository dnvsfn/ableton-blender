// blender.ts — build a Blender-friendly JSON export of an arrangement window.
//
// Pure logic only (no SDK imports) so it stays unit-testable. extension.ts does
// the SDK reads, flattens them into the plain inputs below, and calls
// buildExport(); the result is written to disk and consumed by
// blender/import_live_export.py.
//
// Time origin: every `beat` is absolute (arrangement beat 0). `sec` derives
// from the single global tempo (Live 1.0.0 exposes no tempo *map*). The Blender
// side offsets by meta.window.startBeat to land the window at frame 0.

export const SCHEMA_VERSION = 1;

// Convention for turning a clip-local note time into an absolute arrangement
// beat. Surfaced in meta so the Blender side (or a future Live build) can adapt
// if the offset semantics ever change.
export const NOTE_TIME_CONVENTION =
  "beat = clip.startTime + (note.startTime - clip.startMarker)";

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
  name: string;
  type: "midi" | "audio";
  muted: boolean;
  soloed: boolean;
  color?: number;
  noteCount: number;
  notes: ExportNote[];
  onsets: number[]; // sorted absolute beats of note starts (handy for triggers)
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

const DEFAULT_VELOCITY = 100;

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

    // Representative color: first clip that has one.
    const color = track.clips.find((c) => c.color !== undefined)?.color;

    exportTracks.push({
      index: track.index,
      name: track.name,
      type: track.type,
      muted: track.muted,
      soloed: track.soloed,
      ...(color !== undefined ? { color } : {}),
      noteCount: notes.length,
      notes,
      onsets,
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

// One-line human summary for the confirmation dialog / log.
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
