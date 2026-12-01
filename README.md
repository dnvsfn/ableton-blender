# Ableton → Blender

![The Sync to Blender dialog: tracks split into per-pitch sources, ready to export](docs/screenshot.jpg)

An Ableton Live extension (Extensions SDK 1.0.0-beta) + Blender add-on that
drive a Blender animation **from the music itself** — note onsets, velocities,
pitch, tempo, and cue points read straight from the **source of truth (the
MIDI)** rather than from FFT analysis of a bounced WAV.

The Live side is a **router**: many **sources** (MIDI tracks, pitch-split lanes,
tempo-locked synth signals) feed many **targets** (named animation roles defined
by a *rig*) through **routes** that carry per-route shaping. The Blender add-on
bakes each target onto a custom property of a `MusicCtrl` empty; your shaders /
geometry read those properties through drivers you wire once per rig.

> **Status (2026-06-09): v6.1, verified live — publishing soon.** Schema v3
> (sources/targets/routes), the **v6.1 three-tab router dialog** (*Tracks &
> sources · Patch targets · Rig presets*), and the Blender auto-sync add-on are
> built and **run end-to-end in real Live 12 + Blender 5.1**. See
> **[DESIGN.md](DESIGN.md)** for the full spec and build order.
>
> **Private for now** (`github.com/dnvsfn/ableton-blender`) — going public
> shortly; watch the Discord for the release.

## The router dialog

Right-clicking a time selection in Live opens the three-tab dialog. The header
(cube + grid) is live WebGL; every panel below is native WKWebView.

**Tracks & sources** — every track in the window as a card. Expand a track with
the ▸ caret to split it into per-pitch lanes (kick, snare, hats each their own
source); note meters are color-coded to the track.

![Tracks & sources tab](docs/screenshots/01-tracks-sources.png)

**Patch targets** — the patchbay. Drag a cable from a source jack to a rig
target (or click source then target); a target's ✎ shapes that route.

![Patch targets tab](docs/screenshots/02-patch-targets.png)

**Rig presets** — pick the rig (a named set of animation targets) and review its
slots, bindings, combine modes, and output ranges.

![Rig presets tab](docs/screenshots/03-rig-presets.png)

## Why

The old music-video pipeline derived `kick` / `pop` / `gbase` curves by analysing
the mixdown. This reads the actual note events, so timing is sample-accurate to
the grid and every element becomes its own clean, named driver channel.

## Workflow

1. **In Live** — make a time selection in the Arrangement, right-click it:
   - **Export timing for Blender animation…** opens the three-tab router
     dialog. *All* tracks in the window are scanned (one gesture captures the
     multitrack).
     - **Tracks & sources** — your inventory. Each track is a card; expand it
       with the ▸ caret into per-pitch lanes (kick, snare, hats each become
       their own source). Lanes on a Drum Rack are named from its pads, else
       the note name. ✕ removes a source from the export.
     - **Patch targets** — the patchbay. Drag a cable from a source jack to a
       target (or back), or click a source then a target. A target's **✎**
       opens a popover to shape that route; double-click a cable to remove it.
     - **Rig presets** — pick the rig (set of named animation targets) and
       review its slots/bindings.

     Then **Export** — writes `…/<storageDirectory>/blender-exports/latest.json`
     and remembers the routing.
   - **Re-export to Blender (last settings)** re-bakes `latest.json` from the
     current selection with the saved routing — **no dialog**, one click.
2. **In Blender** — install `blender/ableton_blender_sync.py` (Preferences ▸
   Add-ons ▸ Install…). In the 3D viewport sidebar (**N → Sync**): point it at
   `latest.json`, hit **Sync now**, or flip **Auto-sync** on so it re-bakes
   whenever the file changes. It creates/updates a `MusicCtrl` empty with one
   custom property per target and bakes the combined, shaped envelope; cue points
   become timeline markers; the frame range auto-fits the window.
3. **Drive your shaders/geometry** from `MusicCtrl["<slot>"]`, e.g.
   `glow = gbase + MusicCtrl["Glow"] * beat_pulse`. Re-baking rewrites only the
   `MusicCtrl` fcurves by name — your geometry drivers are never touched.

## Example

[`examples/`](examples/) is a full round-trip: a Live set, its schema-v3 export,
and a Blender scene driven by it — a glowing icosphere whose emission, hue, spin,
and camera shake all come from the MIDI. See [`examples/README.md`](examples/README.md);
`examples/basic example.mp4` is a 16 s render of it.

## Route shaping

Each source→target route carries:

- **Mode** — `pulse` (spike + decay per onset), `gate` (ride while held, release),
  `follow` (track `pitch`→hue or `velocity` over the note's life).
- **Shape** — attack + decay/release in frames.
- **Output range** — map the musical value into a ready-to-use range (per target).
- **Polyphony** — `max` / `sum` / `count` for chords.
- **Velocity sensitivity** — whether velocity modulates the peak.

Targets combine their incoming routes with `max` or `sum`. Tempo-locked synth
sources (`beat-phase` / `bar-phase` / `cue-steps`) need no notes — the add-on
synthesizes them from tempo + cue points.

## The JSON contract (`schemaVersion: 3`)

- `meta` — `bpm`, `beatsPerBar`, `secondsPerBeat`, `window` (beats **and**
  seconds), `noteTimeConvention`, and a `limitations` list (see below).
- `sources[]` — `{ id, kind: track|split|synth, trackName?, color?, params?,
  notes[] of { pitch, velocity, beat, sec, durBeats, durSec, clip }, onsets[] }`.
  All times are **absolute** (arrangement beat 0); the add-on offsets by the
  window start to reach the start frame.
- `targets[]` — `{ name, slot (the MusicCtrl prop), binding?, outputRange:[min,max],
  combine: max|sum }`.
- `routes[]` — `{ source, target, mode, follow?, attack, decay, polyphony,
  velocitySensitive }`.
- `cuePoints[]` — `{ name, beat, sec }`. `warnings[]` — non-fatal issues.

`blender/sample-export.json` is a generated reference export (122 BPM, kick/pad/
lead + a beat-phase synth) showing the exact contract; it also exercises the
add-on's bake offline.

## Known limitations (API 1.0.0-beta)

Surfaced in `meta.limitations` so nothing looks silently dropped:

- **No automation envelopes** (filter cutoff, reverb wet, …) — not exposed by the
  SDK yet. Driving fog/hue from automation needs a future API or the per-stem
  audio route below.
- **Single global tempo**, no tempo map. Fine for constant-tempo tracks.
- **Audio tracks = metadata only.** Per-element amplitude envelopes would come
  from `renderPreFxAudio` (a separate, planned feature).
- **Looping arrangement clips are not loop-expanded** — notes export once and a
  warning is emitted. Consolidate the clip in Live for full coverage.

## Develop

Requires Node ≥ 24.14.1 (`.nvmrc` pins 24) and a Live Beta with Extensions +
Developer Mode on. SDK/CLI tarballs live in `vendor/` (not redistributed).

```bash
nvm use            # → 24
npm install
npm test           # pure export + routing logic (src/*.test.ts)
npm run typecheck
npm start          # dev build + launch the Extension Host against Live
npm run package    # → .ablx (drop onto Live's Extensions settings page)

npx tsx build-preview.ts   # → dist/preview.html — load the dialog in a browser
npx tsx build-sample.ts    # → blender/sample-export.json (regenerate the fixture)
```

- `src/blender.ts` — pure windowing/serialization (no SDK imports), unit-tested.
- `src/routing.ts` — the v3 router: sources/targets/routes, rig presets,
  `applyRouting`, `buildDialogContext` (unit-tested).
- `src/extension.ts` — thin SDK shell: selection → read → dialog → write.
- `src/webview/` — the v6 router dialog (header runs `design/*.glsl` in WebGL).
- `blender/ableton_blender_sync.py` — the Blender auto-sync add-on (schema v3).
- `blender/import_live_export.py` — **legacy** v1 one-shot importer (schema v1,
  1:1 track→channel); superseded by the add-on, kept for reference.
