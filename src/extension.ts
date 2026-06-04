// ableton-blender — export an arrangement window as JSON for driving Blender
// animation (note onsets, velocities, tempo, cue points).
//
// Trigger: make a time selection in the Arrangement, right-click → "Export to
// Blender (.json)". The time selection defines the export window; we walk ALL
// tracks (not just the selected lanes) so one gesture captures the whole
// multitrack. Notes land at absolute arrangement beats; the Blender importer
// (blender/import_live_export.py) offsets by the window start to reach frame 0.
//
// Musical/serialization logic is pure in ./blender (unit-tested); this file is
// the thin SDK shell: resolve handles → read → build → write → confirm.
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
  buildExport,
  summarize,
  type ClipInput,
  type CueInput,
  type TrackInput,
} from "./blender.js";

const ID = "ableton-blender";
const OUT_DIR = "blender-exports";
const OUT_FILE = "latest.json"; // overwritten each export — the importer's default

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

// Collect every track that has at least one clip overlapping [start, end).
// Group/empty tracks (no overlapping clip) are skipped to keep the export clean.
function collectTracks(
  context: ExtensionContext<"1.0.0">,
  startBeat: number,
  endBeat: number,
): TrackInput[] {
  const tracks: TrackInput[] = [];
  const songTracks = context.application.song.tracks;

  songTracks.forEach((track, index) => {
    const isMidi = track instanceof MidiTrack;
    const clips: ClipInput[] = [];

    for (const clip of track.arrangementClips) {
      // Overlap test in beats.
      if (clip.endTime <= startBeat || clip.startTime >= endBeat) continue;

      let color: number | undefined;
      try {
        color = clip.color;
      } catch {
        color = undefined;
      }

      const notes =
        clip instanceof MidiClip
          ? clip.notes.map((n) => ({
              pitch: n.pitch,
              startTime: n.startTime,
              duration: n.duration,
              velocity: n.velocity,
              muted: n.muted,
            }))
          : [];

      clips.push({
        name: clip.name,
        startBeat: clip.startTime,
        endBeat: clip.endTime,
        startMarker: clip.startMarker,
        looping: clip.looping,
        ...(color !== undefined ? { color } : {}),
        notes,
      });
    }

    if (clips.length === 0) return; // no in-window content on this track

    tracks.push({
      index,
      name: track.name,
      type: isMidi ? "midi" : "audio",
      muted: track.mute,
      soloed: track.solo,
      clips,
    });
  });

  return tracks;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Minimal Live-themed confirmation dialog. Static content + a Done button that
// posts back via the same bridge the webview examples use (close_and_send).
function confirmHtml(summary: string, filePath: string, warnings: string[]): string {
  const warnHtml = warnings.length
    ? `<ul class="warn">${warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>`
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    :root { color-scheme: dark; }
    body { margin: 0; padding: 18px 20px; font: 13px/1.5 -apple-system, "Segoe UI", sans-serif;
           background: #2b2b2b; color: #d6d6d6; }
    h1 { font-size: 14px; margin: 0 0 10px; color: #f0f0f0; }
    .ok { color: #8fd694; }
    code { display: block; margin: 10px 0; padding: 8px 10px; background: #1c1c1c;
           border: 1px solid #3a3a3a; border-radius: 4px; user-select: all; word-break: break-all; }
    .warn { margin: 8px 0 0; padding-left: 18px; color: #e0c068; font-size: 12px; }
    button { margin-top: 14px; padding: 6px 16px; border: 1px solid #4a4a4a; border-radius: 4px;
             background: #3a3a3a; color: #f0f0f0; cursor: pointer; }
    button:hover { background: #474747; }
  </style></head><body>
    <h1 class="ok">✓ Exported to Blender</h1>
    <div>${escapeHtml(summary)}</div>
    <code>${escapeHtml(filePath)}</code>
    ${warnHtml}
    <button id="done">Done</button>
    <script>
      function send(result){
        var msg={method:"close_and_send",params:[JSON.stringify(result)]};
        if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.live)
          window.webkit.messageHandlers.live.postMessage(msg);
        else if(window.chrome&&window.chrome.webview) window.chrome.webview.postMessage(msg);
      }
      document.getElementById('done').onclick=function(){ send("ok"); };
    </script>
  </body></html>`;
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

        const exp = buildExport({
          bpm: context.application.song.tempo,
          beatsPerBar: songBeatsPerBar(context),
          window: { startBeat, endBeat },
          tracks: collectTracks(context, startBeat, endBeat),
          cuePoints: readCuePoints(context),
        });

        const dir = context.environment.storageDirectory ?? context.environment.tempDirectory;
        if (!dir) throw new Error("no writable storage/temp directory available");
        const outDir = path.join(dir, OUT_DIR);
        await fs.mkdir(outDir, { recursive: true });
        const outPath = path.join(outDir, OUT_FILE);
        await fs.writeFile(outPath, JSON.stringify(exp, null, 2), "utf-8");

        const summary = summarize(exp);
        console.info(`[${ID}] ${summary}\n[${ID}] wrote ${outPath}`);
        exp.warnings.forEach((w) => console.warn(`[${ID}] ${w}`));

        await context.ui.showModalDialog(
          `data:text/html,${encodeURIComponent(confirmHtml(summary, outPath, exp.warnings))}`,
          440,
          exp.warnings.length ? 320 : 220,
        );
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
