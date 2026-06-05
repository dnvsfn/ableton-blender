// ableton-blender — export an arrangement window as JSON for driving Blender
// animation (note onsets, velocities, tempo, cue points), with a per-track
// config dialog (which tracks, channel name, decay).
//
// Flow: right-click a time selection → "Export to Blender (.json)".
//   1. Scan ALL tracks in the window (so one gesture captures the whole
//      multitrack), build the export, keep MIDI tracks that have notes.
//   2. Open the config dialog seeded from the saved config (per-track channel
//      name + decay + include, remembered across sessions).
//   3. On Export, apply the chosen config and write <filename>.json to the
//      sandbox storage dir; persist the config for next time.
//
// Musical/serialization logic is pure in ./blender (unit-tested); this file is
// the thin SDK shell: resolve selection → read → build → dialog → write.
import {
  initialize,
  MidiClip,
  MidiTrack,
  type ActivationContext,
  type ArrangementSelection,
  type ExtensionContext,
} from "@ableton-extensions/sdk";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  applyConfig,
  buildExport,
  summarize,
  type BlenderExport,
  type ClipInput,
  type CueInput,
  type ExportConfig,
  type TrackConfig,
  type TrackInput,
} from "./blender.js";

// Injected by build.ts: the dialog HTML with the UI bundle inlined and a
// `__CTX_JSON__` placeholder we fill per-invocation.
declare const __INTERFACE_HTML__: string;

const ID = "ableton-blender";
const OUT_DIR = "blender-exports";
const CONFIG_FILE = "config.json"; // remembered per-track channel/decay/include
const DEFAULT_FILENAME = "latest";

interface SavedConfig {
  tracks: Record<string, TrackConfig>;
}

interface DialogResult {
  filename: string;
  tracks: { name: string; include: boolean; channel: string; decay: number }[];
}

// Live's time signature is global and only exposed per-Scene in API 1.0.0. Seed
// from the first scene's signature (quarter-note beats per bar); fall back to 4.
function songBeatsPerBar(context: ExtensionContext<"1.0.0">): number {
  try {
    const scene = context.application.song.scenes[0];
    const num = scene?.signatureNumerator;
    const den = scene?.signatureDenominator;
    if (!num || !den) return 4;
    return (num * 4) / den;
  } catch (err) {
    console.warn(`[${ID}] could not read time signature, defaulting to 4/4:`, err);
    return 4;
  }
}

// CuePoint's typed surface is thin in the beta; time/name are present at
// runtime. Read defensively so a shape change degrades to "no cues" not a throw.
function readCuePoints(context: ExtensionContext<"1.0.0">): CueInput[] {
  const out: CueInput[] = [];
  try {
    for (const cp of context.application.song.cuePoints) {
      const raw = cp as unknown as { time?: number; name?: string };
      if (typeof raw.time === "number") out.push({ beat: raw.time, name: raw.name ?? "" });
    }
  } catch (err) {
    console.warn(`[${ID}] could not read cue points:`, err);
  }
  return out;
}

// Collect MIDI tracks with at least one clip overlapping [start, end). Audio
// tracks are skipped — they carry no note data, and per-stem amplitude is a
// separate (planned) feature.
function collectTracks(
  context: ExtensionContext<"1.0.0">,
  startBeat: number,
  endBeat: number,
): TrackInput[] {
  const tracks: TrackInput[] = [];
  context.application.song.tracks.forEach((track, index) => {
    if (!(track instanceof MidiTrack)) return;
    const clips: ClipInput[] = [];

    for (const clip of track.arrangementClips) {
      if (clip.endTime <= startBeat || clip.startTime >= endBeat) continue;
      if (!(clip instanceof MidiClip)) continue;

      let color: number | undefined;
      try {
        color = clip.color;
      } catch {
        color = undefined;
      }

      clips.push({
        name: clip.name,
        startBeat: clip.startTime,
        endBeat: clip.endTime,
        startMarker: clip.startMarker,
        looping: clip.looping,
        ...(color !== undefined ? { color } : {}),
        notes: clip.notes.map((n) => ({
          pitch: n.pitch,
          startTime: n.startTime,
          duration: n.duration,
          velocity: n.velocity,
          muted: n.muted,
        })),
      });
    }

    if (clips.length === 0) return;
    tracks.push({
      index,
      name: track.name,
      type: "midi",
      muted: track.mute,
      soloed: track.solo,
      clips,
    });
  });
  return tracks;
}

async function loadSavedConfig(dir: string): Promise<SavedConfig> {
  try {
    const raw = await fs.readFile(path.join(dir, CONFIG_FILE), "utf-8");
    const parsed = JSON.parse(raw) as SavedConfig;
    return parsed.tracks ? parsed : { tracks: {} };
  } catch {
    return { tracks: {} };
  }
}

// Sanitize the user-supplied output filename to a bare stem (no path, no ext).
function safeStem(name: string): string {
  const stem = name.replace(/\.json$/i, "").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return stem || DEFAULT_FILENAME;
}

// Build the context the dialog renders, seeding channel/decay/include from the
// saved config where present.
function buildDialogContext(exp: BlenderExport, saved: SavedConfig) {
  return {
    meta: {
      bpm: exp.meta.bpm,
      beatsPerBar: exp.meta.beatsPerBar,
      bars: exp.meta.beatsPerBar
        ? (exp.meta.window.durBeats / exp.meta.beatsPerBar).toFixed(1)
        : "?",
      durSec: exp.meta.window.durSec,
    },
    warnings: exp.warnings,
    defaultFilename: DEFAULT_FILENAME,
    tracks: exp.tracks.map((t) => {
      const s = saved.tracks[t.name];
      return {
        index: t.index,
        name: t.name,
        type: t.type,
        noteCount: t.noteCount,
        channel: s?.channel ?? t.channel,
        decay: s?.decay ?? t.decay,
        include: s?.include ?? true,
        ...(t.color !== undefined ? { color: t.color } : {}),
      };
    }),
  };
}

export function activate(activation: ActivationContext) {
  const context = initialize(activation, "1.0.0");
  console.info(`[${ID}] activate() ran — registering Export to Blender`);

  context.commands.registerCommand(`${ID}.export`, (arg: unknown) => {
    void (async () => {
      try {
        const sel = arg as ArrangementSelection;
        const startBeat = sel.time_selection_start;
        const endBeat = sel.time_selection_end;
        if (!(endBeat > startBeat)) {
          console.error(`[${ID}] empty time selection — nothing to export`);
          return;
        }

        // 1. Scan + build, keep MIDI tracks that actually have notes (channels).
        const full = buildExport({
          bpm: context.application.song.tempo,
          beatsPerBar: songBeatsPerBar(context),
          window: { startBeat, endBeat },
          tracks: collectTracks(context, startBeat, endBeat),
          cuePoints: readCuePoints(context),
        });
        full.tracks = full.tracks.filter((t) => t.noteCount > 0);

        const dir = context.environment.storageDirectory ?? context.environment.tempDirectory;
        if (!dir) throw new Error("no writable storage/temp directory available");
        const saved = await loadSavedConfig(dir);

        // 2. Configure via the dialog.
        const ctx = buildDialogContext(full, saved);
        const html = __INTERFACE_HTML__.replace("__CTX_JSON__", () => JSON.stringify(ctx));
        const raw = await context.ui.showModalDialog(
          `data:text/html,${encodeURIComponent(html)}`,
          480,
          560,
        );
        const result = JSON.parse(raw) as DialogResult | null;
        if (!result) return; // Cancel/Escape

        // 3. Apply config, write, and persist the choices.
        const cfg: ExportConfig = { tracks: {} };
        for (const t of result.tracks) {
          cfg.tracks[t.name] = { include: t.include, channel: t.channel, decay: t.decay };
        }
        const exp = applyConfig(full, cfg);

        const outDir = path.join(dir, OUT_DIR);
        await fs.mkdir(outDir, { recursive: true });
        const outPath = path.join(outDir, `${safeStem(result.filename)}.json`);
        await fs.writeFile(outPath, JSON.stringify(exp, null, 2), "utf-8");

        // Merge choices into saved config (keep settings for tracks not in this
        // export) and persist.
        const merged: SavedConfig = { tracks: { ...saved.tracks, ...cfg.tracks } };
        await fs.writeFile(path.join(dir, CONFIG_FILE), JSON.stringify(merged, null, 2), "utf-8");

        console.info(`[${ID}] ${summarize(exp)}\n[${ID}] wrote ${outPath}`);
        exp.warnings.forEach((w) => console.warn(`[${ID}] ${w}`));
      } catch (err) {
        console.error(`[${ID}] export failed:`, err);
      }
    })();
  });

  // Register on both arrangement-selection scopes so the action appears whether
  // the right-clicked lane is MIDI or audio; we read the whole song either way.
  (["MidiTrack.ArrangementSelection", "AudioTrack.ArrangementSelection"] as const).forEach(
    (scope) =>
      context.ui.registerContextMenuAction(scope, "Export to Blender (.json)", `${ID}.export`),
  );
}
