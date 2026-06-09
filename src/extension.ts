// ableton-blender — export an arrangement window as JSON for driving Blender
// animation (the "model B" router: tracks/synths → animation targets via routes
// carrying per-route shaping). Two right-click actions on a time selection:
//   • "Export timing for Blender animation…" — full router dialog.
//   • "Re-export to Blender (last settings)"  — no dialog; reuse saved routing
//     + current selection, overwrite latest.json. One click for the sync loop.
//
// Flow (configure): scan ALL tracks in the window → buildBaseExport → seed the
// dialog from the saved routing → applyRouting on the result → write the v3
// JSON + persist the routing for next time.
//
// Musical/routing logic is pure in ./routing + ./blender (unit-tested); this
// file is the thin SDK shell: resolve selection → read → build → dialog → write.
import {
  initialize,
  DrumRack,
  MidiClip,
  MidiTrack,
  type ActivationContext,
  type ArrangementSelection,
  type ExtensionContext,
} from "@ableton-extensions/sdk";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  type BuildExportOptions,
  type ClipInput,
  type CueInput,
  type TrackInput,
} from "./blender.js";
import {
  applyRouting,
  buildBaseExport,
  buildDialogContext,
  pitchLabel,
  summarizeV3,
  type DialogResult,
  type RoutingConfig,
} from "./routing.js";

// Injected by build.ts: the dialog HTML with the UI bundle inlined and a
// `__CTX_JSON__` placeholder we fill per-invocation.
declare const __INTERFACE_HTML__: string;

const ID = "ableton-blender";
const OUT_DIR = "blender-exports";
const CONFIG_FILE = "routing.json"; // remembered rig + targets + routes
const DEFAULT_FILENAME = "latest";

// SDK number getters can return BigInt (e.g. signature numerator/denominator,
// note/clip fields). Coerce at the read boundary so the pure logic — and
// JSON.stringify — only ever see plain numbers.
const num = (v: unknown): number => Number(v as number);
const numOpt = (v: unknown): number | undefined => (v == null ? undefined : Number(v as number));

// Live's time signature is global and only exposed per-Scene in API 1.0.0. Seed
// from the first scene's signature (quarter-note beats per bar); fall back to 4.
function songBeatsPerBar(context: ExtensionContext<"1.0.0">): number {
  try {
    const scene = context.application.song.scenes[0];
    const sigNum = num(scene?.signatureNumerator);
    const sigDen = num(scene?.signatureDenominator);
    if (!sigNum || !sigDen) return 4;
    return (sigNum * 4) / sigDen;
  } catch (err) {
    console.warn(`[${ID}] could not read time signature, defaulting to 4/4:`, err);
    return 4;
  }
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

// Live's current scale → a chip label like "C Major" (rootNote is BigInt).
function readKey(context: ExtensionContext<"1.0.0">): string | undefined {
  try {
    const root = num(context.application.song.rootNote);
    const name = NOTE_NAMES[((root % 12) + 12) % 12];
    if (!name) return undefined;
    const scale = context.application.song.scaleName;
    return scale ? `${name} ${scale}` : name;
  } catch {
    return undefined;
  }
}

// CuePoint's typed surface is thin in the beta; time/name are present at
// runtime. Read defensively so a shape change degrades to "no cues" not a throw.
function readCuePoints(context: ExtensionContext<"1.0.0">): CueInput[] {
  const out: CueInput[] = [];
  try {
    for (const cp of context.application.song.cuePoints) {
      const raw = cp as unknown as { time?: number | bigint; name?: string };
      if (raw.time != null) out.push({ beat: num(raw.time), name: raw.name ?? "" });
    }
  } catch (err) {
    console.warn(`[${ID}] could not read cue points:`, err);
  }
  return out;
}

// Pad names by trigger pitch for a track's Drum Rack, so split-by-pitch lanes
// show the real pads ("Kick", "808 Clap") instead of GM/note-name guesses. The
// SDK exposes a pad's trigger note (DrumChain.receivingNote) but not the pad's
// own name, so we use the name of the first device on the pad's chain (usually
// the Simpler/sample). Defensive: any shape surprise degrades to "no pad names".
function readDrumPadNames(track: MidiTrack<"1.0.0">): Record<number, string> | undefined {
  try {
    const rack = track.devices.find((d) => d instanceof DrumRack) as DrumRack<"1.0.0"> | undefined;
    if (!rack) return undefined;
    const names: Record<number, string> = {};
    for (const chain of rack.chains) {
      const pitch = num(chain.receivingNote);
      if (!Number.isInteger(pitch)) continue;
      // Prefer the pad's first device name; fall back to the GM drum name (and,
      // for non-GM pitches, the note name) so every pad of a real Drum Rack is
      // named — that's the signal pitchBreakdown uses to drum-name a lane.
      names[pitch] = chain.devices[0]?.name?.trim() || pitchLabel(pitch);
    }
    return Object.keys(names).length ? names : undefined;
  } catch (err) {
    console.warn(`[${ID}] could not read drum pads for "${track.name}":`, err);
    return undefined;
  }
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
      const clipStart = num(clip.startTime);
      const clipEnd = num(clip.endTime);
      if (clipEnd <= startBeat || clipStart >= endBeat) continue;
      if (!(clip instanceof MidiClip)) continue;

      let color: number | undefined;
      try {
        color = numOpt(clip.color);
      } catch {
        color = undefined;
      }

      clips.push({
        name: clip.name,
        startBeat: clipStart,
        endBeat: clipEnd,
        startMarker: num(clip.startMarker),
        looping: clip.looping,
        ...(color !== undefined ? { color } : {}),
        notes: clip.notes.map((n) => ({
          pitch: num(n.pitch),
          startTime: num(n.startTime),
          duration: num(n.duration),
          velocity: numOpt(n.velocity),
          muted: n.muted,
        })),
      });
    }

    if (clips.length === 0) return;
    const padNames = readDrumPadNames(track);
    tracks.push({
      index,
      name: track.name,
      type: "midi",
      muted: track.mute,
      soloed: track.solo,
      clips,
      ...(padNames ? { padNames } : {}),
    });
  });
  return tracks;
}

// Build the windowed base export for the current time selection.
function baseFor(
  context: ExtensionContext<"1.0.0">,
  sel: ArrangementSelection,
): { base: ReturnType<typeof buildBaseExport>; opts: BuildExportOptions } | null {
  const startBeat = num(sel.time_selection_start);
  const endBeat = num(sel.time_selection_end);
  if (!(endBeat > startBeat)) {
    console.error(`[${ID}] empty time selection — nothing to export`);
    return null;
  }
  const opts: BuildExportOptions = {
    bpm: num(context.application.song.tempo),
    beatsPerBar: songBeatsPerBar(context),
    window: { startBeat, endBeat },
    tracks: collectTracks(context, startBeat, endBeat),
    cuePoints: readCuePoints(context),
  };
  return { base: buildBaseExport(opts), opts };
}

async function loadSavedConfig(dir: string): Promise<RoutingConfig | undefined> {
  try {
    const raw = await fs.readFile(path.join(dir, CONFIG_FILE), "utf-8");
    const parsed = JSON.parse(raw) as RoutingConfig;
    if (parsed && Array.isArray(parsed.routes) && Array.isArray(parsed.targets)) return parsed;
  } catch {
    /* no saved config yet */
  }
  return undefined;
}

// Sanitize the user-supplied output filename to a bare stem (no path, no ext).
function safeStem(name: string): string {
  const stem = name.replace(/\.json$/i, "").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return stem || DEFAULT_FILENAME;
}

// Per-extension storage dir. Live provides it for a packaged/installed .ablx;
// the dev Extension Host (`extensions-cli run`) leaves it undefined, so fall
// back to a stable, writable folder under the OS temp dir. The full output path
// is always logged, so the Blender add-on can be pointed at it either way.
async function storageDir(context: ExtensionContext<"1.0.0">): Promise<string> {
  const dir =
    context.environment.storageDirectory ??
    context.environment.tempDirectory ??
    path.join(os.tmpdir(), ID);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

// Write the export JSON to <dir>/blender-exports/<stem>.json and return the path.
async function writeExport(dir: string, stem: string, exp: unknown): Promise<string> {
  const outDir = path.join(dir, OUT_DIR);
  await fs.mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, `${safeStem(stem)}.json`);
  await fs.writeFile(outPath, JSON.stringify(exp, null, 2), "utf-8");
  return outPath;
}

export function activate(activation: ActivationContext) {
  const context = initialize(activation, "1.0.0");
  console.info(`[${ID}] activate() ran — registering Export/Re-export to Blender`);

  // --- full router dialog ---------------------------------------------------
  context.commands.registerCommand(`${ID}.export`, (arg: unknown) => {
    void (async () => {
      try {
        const built = baseFor(context, arg as ArrangementSelection);
        if (!built) return;
        const { base } = built;

        const dir = await storageDir(context);
        const saved = await loadSavedConfig(dir);

        const ctx = buildDialogContext(base, {
          saved,
          defaultFilename: DEFAULT_FILENAME,
          ...(readKey(context) ? { key: readKey(context)! } : {}),
        });
        const html = __INTERFACE_HTML__.replace("__CTX_JSON__", () => JSON.stringify(ctx));
        const raw = await context.ui.showModalDialog(
          `data:text/html,${encodeURIComponent(html)}`,
          840,
          860,
        );
        const result = JSON.parse(raw) as DialogResult | null;
        if (!result) return; // Cancel/Escape

        const config: RoutingConfig = { rig: result.rig, targets: result.targets, routes: result.routes };
        const exp = applyRouting(base, config);

        const outPath = await writeExport(dir, result.filename, exp);
        await fs.writeFile(path.join(dir, CONFIG_FILE), JSON.stringify(config, null, 2), "utf-8");

        console.info(`[${ID}] ${summarizeV3(exp)}\n[${ID}] wrote ${outPath}`);
        exp.warnings.forEach((w) => console.warn(`[${ID}] ${w}`));
      } catch (err) {
        console.error(`[${ID}] export failed:`, err);
      }
    })();
  });

  // --- one-click re-export (no dialog): reuse saved routing -----------------
  context.commands.registerCommand(`${ID}.reexport`, (arg: unknown) => {
    void (async () => {
      try {
        const dir = await storageDir(context);
        const saved = await loadSavedConfig(dir);
        if (!saved) {
          console.error(`[${ID}] no saved routing — run "Export timing for Blender animation…" first`);
          return;
        }
        const built = baseFor(context, arg as ArrangementSelection);
        if (!built) return;

        const exp = applyRouting(built.base, saved);
        const outPath = await writeExport(dir, DEFAULT_FILENAME, exp);
        console.info(`[${ID}] re-export — ${summarizeV3(exp)}\n[${ID}] wrote ${outPath}`);
        exp.warnings.forEach((w) => console.warn(`[${ID}] ${w}`));
      } catch (err) {
        console.error(`[${ID}] re-export failed:`, err);
      }
    })();
  });

  // Register on both arrangement-selection scopes so the actions appear whether
  // the right-clicked lane is MIDI or audio; we read the whole song either way.
  (["MidiTrack.ArrangementSelection", "AudioTrack.ArrangementSelection"] as const).forEach((scope) => {
    context.ui.registerContextMenuAction(scope, "Export timing for Blender animation…", `${ID}.export`);
    context.ui.registerContextMenuAction(scope, "Re-export to Blender (last settings)", `${ID}.reexport`);
  });
}
