# Ableton → Blender

An Ableton Live extension (SDK 1.0.0-beta) that exports an arrangement window as
JSON for driving Blender animation — note onsets, velocities, pitches, tempo, and
cue points — straight from the **source of truth (the MIDI)** rather than from
FFT analysis of a bounced WAV.

Pairs with `blender/import_live_export.py`, which bakes the export into
audio-reactive driver channels on a `MusicCtrl` empty.

> **Status (2026-06-04): design ahead of code.** This README documents the
> shipped v0.1 (schema v1, 1:1 track→channel export + the run-once importer).
> The project has since been designed much further — see **[DESIGN.md](DESIGN.md)**,
> the source of truth: routing **sources → animation targets** (model B, schema
> v3), per-route shaping (Mode/Shape/Output/Polyphony/Split), rig presets, a
> one-click re-export, and a **Blender auto-sync add-on**. The v6 dialog mock
> lives in `design/extension.pen`, and the header viewport (cube logo + grid
> shaders) is done. None of the v3 features are built yet; the current `src/`
> is v2-level (channel/decay + `applyConfig`, 14 tests) and unverified since the
> dialog rewrite.
>
> **Private for now** (`github.com/ecarter/ableton-blender`). It'll be
> open-sourced once it's finished and tested — watch the Discord for the public
> release before checking it out.

## Why

The old music-video pipeline derived `kick` / `pop` / `gbase` curves by analysing
the mixdown. This reads the actual note events, so timing is sample-accurate to
the grid and each element (kick, bass, lead…) becomes its own clean channel.

## Workflow

1. **In Live:** make a time selection in the Arrangement covering the section you
   want. Right-click the selection → **Export to Blender (.json)**.
   - The window = your time selection. *All* tracks are walked (not just the
     selected lanes), so one gesture captures the whole multitrack.
   - A dialog confirms counts and shows the absolute output path. The file is
     `…/<storageDirectory>/blender-exports/latest.json` (overwritten each export).
2. **In Blender:** run `blender/import_live_export.py`, pointing `--json` at that
   path. It creates/uses a `MusicCtrl` empty, adds one custom property per MIDI
   track (named after the track), and bakes an impulse-with-exponential-decay
   envelope from the note onsets (peak = velocity / 127, retriggers take the max).
   Cue points become timeline markers.
3. **Drive your shaders/geometry** from `MusicCtrl["<track>"]`, e.g.
   `glow = gbase + kick * beat_pulse`.

```bash
blender --background scene.blend --python blender/import_live_export.py -- \
    --json "/path/from/the/dialog/latest.json" --fps 30 --frame-start 1 --decay 8
```

`blender/sample-export.json` is a small reference export (122 BPM, kick + bass)
showing the exact contract; it also lets you exercise the importer offline.

## The JSON contract (`schemaVersion: 1`)

- `meta` — `bpm`, `beatsPerBar`, `secondsPerBeat`, `window` (in beats **and**
  seconds), `noteTimeConvention`, and a `limitations` list (see below).
- `tracks[]` — `name`, `type` (`midi`/`audio`), `muted`, `soloed`, optional
  `color`, `noteCount`, `onsets[]` (absolute beats, handy for triggers), and
  `notes[]` of `{ pitch, velocity, beat, sec, durBeats, durSec, clip }`.
  All times are **absolute** (arrangement beat 0); the importer offsets by the
  window start to reach frame 0.
- `cuePoints[]` — `{ name, beat, sec }` within the window.
- `warnings[]` — non-fatal issues (e.g. looping clips that weren't expanded).

## Known limitations (API 1.0.0-beta)

These are surfaced in `meta.limitations` so nothing looks silently dropped:

- **No automation envelopes** (filter cutoff, reverb wet, …) — not exposed by the
  SDK yet. Driving fog/hue from automation needs a future API or the per-stem
  audio route below.
- **Single global tempo**, no tempo map. Fine for constant-tempo tracks.
- **Audio tracks = metadata only.** Per-element amplitude envelopes would come
  from `renderPreFxAudio` (a separate, planned feature — the natural next step
  for audio-reactive geometry).
- **Looping arrangement clips are not loop-expanded** — notes export once and a
  warning is emitted. Consolidate the clip in Live for full coverage.

## Develop

Requires Node ≥ 24.14.1 (`.nvmrc` pins 24) and a Live Beta with Extensions +
Developer Mode on. SDK/CLI tarballs live in `vendor/` (not redistributed).

```bash
nvm use            # → 24
npm install
npm test           # pure export logic (src/blender.test.ts)
npm run typecheck
npm start          # dev build + launch the Extension Host against Live
npm run package    # → .ablx (drop onto Live's Extensions settings page)
```

- `src/blender.ts` — pure, unit-tested serialization (no SDK imports).
- `src/extension.ts` — thin SDK shell: resolve selection → read → build → write →
  confirm dialog.
- `blender/import_live_export.py` — the Blender-side consumer.
