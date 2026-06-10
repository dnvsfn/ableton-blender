# Ableton → Blender — Design Spec

Status: **built & verified live** (2026-06-09). The schema-v3 pipeline ships as
the **v6.1 three-tab router** (*Tracks & sources · Patch targets · Rig presets*),
run end-to-end in real Live 12 + Blender 5.1. This doc consolidates the original
design decisions; visual exploration lives in `design/extension.pen` (v1 = first
table, v2 = mapping-flow, v3 = full feature set, v6/v6.1 = the shipped dialog).

## Purpose

Export Ableton arrangement track data (note onsets, velocity, pitch, tempo, cue
points) as JSON so a Blender animation can be **driven by — and stay in sync
with — the music**. The source of truth is the MIDI, not FFT-on-WAV.

Make the purpose explicit in-product (decided):
- **Menu label**: "Export timing for Blender animation…" (states intent before
  the dialog opens).
- **Dialog subtitle**: "Bake note timing & velocity into driver channels so your
  Blender animation stays locked to the music."
- **Flow chip**: `● Ableton tracks → ● Blender driver channels · in sync`.
- **Footer next-step**: explains the `.json` feeds Blender via the add-on.

## The seamless loop (decided: full auto-sync)

> edit music → **one click in Live** → Blender re-bakes itself → render

- **Ableton — two actions:**
  1. *Export timing for Blender animation…* — full config dialog.
  2. *Re-export to Blender (last settings)* — **no dialog**; reuse saved config +
     current time selection, overwrite `latest.json`. One click.
- **Blender — auto-sync add-on (N-panel):** Auto-sync toggle (timer watches
  `latest.json` mtime → re-bake on change), "Sync now", status line, path field
  (defaults to the canonical path, set once).
- **Non-destructive:** re-bake clears & rewrites fcurves on `MusicCtrl` channels
  *by name*; wired drivers (`glow = gbase + kick*…`) survive untouched. Frame
  range auto-fits the window.
- **Canonical path:** `<storageDirectory>/blender-exports/latest.json` — extension
  always writes it, add-on always watches it.
- **Audio pairing:** timing JSON + rendered WAV come from the same arrangement;
  re-export the WAV after musical edits (Live owns the master bounce; per-stem
  `renderPreFxAudio` is the future idea-#2 hook).

## Routing model (decided: B — route tracks → animation targets)

The dialog is a **router**, not a 1:1 namer. Three object types:

- **Source** = a MIDI track (or a split-by-pitch lane, or a synth source like
  beat-phase). Produces a shaped signal.
- **Target** = a **named animation-role slot defined by the rig** — e.g. the
  particle-vfx rig: `Glow`, `Population`, `Hue`, `Drift`, `Cam-shake`. Each
  target bakes to `MusicCtrl["<target>"]`; the rig's Blender drivers consume those
  slots, **wired once per rig**. So the add-on stays generic (bake a signal into
  a named prop) and Blender still owns the final visual wiring — but the name now
  means something, and routing is a real choice.
- **Route** = a source→target edge, carrying the source-side **shaping** below.

Routing is **not 1:1**: a target may receive **many** sources (Kick + Pad →
`Glow`, combined by the target's `max`/`sum`) and a source may feed **many**
targets (Kick → `Glow` *and* `Cam-shake`). That many-to-one / one-to-many is what
the patch cables express — the reason the patchbay exists.

A **rig preset** defines its target list (+ each target's `MusicCtrl` slot, default
output range, combine mode) and remembers the routes. Targets are added/edited in
a "+ Add target" affordance; new rigs start from a default target set.

### Route shaping (per source→target edge)

Set in the Live dialog, travels in JSON as **defaults the add-on may override**:

- **Mode:**
  - `pulse` — spike to velocity on each onset, decay. (kick, perc, plucks)
  - `gate` — ride at velocity while a note is held, fall on release. (pads,
    chords → sustained glow / scale-gate)
  - `follow` — track a note property over its life: `pitch` (→ hue) or
    `velocity`. (lead melody → color)
- **Shape:** `attack` + `decay`/`release` (frames). ADSR-lite — a swell vs. a pop.
  Decay shown in the dialog as presets (Snappy / Medium / Long) with frames
  secondary, plus a mode-aware curve preview.
- **Output range:** map the musical value to a ready-to-use animation range
  (e.g. velocity → `0.2–1.0` emission, pitch → `0.0–1.0` hue), so the Blender
  driver needs no expression.
- **Polyphony aggregation** (chords): `max` (one envelope) / `sum` / `count`
  (density → busier section = more particles/brighter).
- **Velocity sensitivity:** toggle whether velocity modulates the peak.
- **Color:** optionally emit the Live track/clip color as the channel's hue.

### More sources from the music
- **Split drum track by pitch:** one drum track → separate `kick`/`snare`/`hat`
  **sources** (each MIDI pitch → its own routable signal).
- **Synthesized sources (no notes):** `beat-phase` / `bar-phase` (0→1 sawtooth
  locked to tempo, for cyclic motion), `cue-steps` (section index step function).

## Config dialog (v6 — two-pane router)

Header (purpose cues) · File name + **Rig preset** (recall a rig: its targets,
their `MusicCtrl` bindings, and the saved routes). Two panes:

- **Left — sources & route shaping:** track list (dot + name + onset meter +
  source jack); selecting a track/route reveals its shaping — Mode, Shape
  (attack/decay + curve), Output range, Polyphony, Velocity, Split-by-pitch.
- **Right — routing patchbay + preview:** sources (left jacks) → **animation
  targets** (right jacks) joined by patch cables; **many-to-one and one-to-many**
  supported (the cables now carry meaning). Below, the driver-scope preview of the
  selected route/target.

Footer: AUTO-SYNC armed + counts + Cancel/Export.

Edge states (mocked): no MIDI in selection → empty message; duplicate target/name
→ auto-deduped (`name_2`) + inline note; looping clips → warning; unsynced edits →
dirty "re-export" indicator.

## Persistence
- Per-track config remembered across sessions (keyed by track name).
- Named **rig presets** (a full mapping) saved/recalled.
- Stored under `<storageDirectory>/`.

## JSON contract (schema v3 — sources / targets / routes)
- `meta`: bpm, beatsPerBar, secondsPerBeat, window (beats+sec), noteTimeConvention,
  limitations.
- `sources[]`: `{ id, kind: track|split|synth, trackName?, color?, params?,
  notes[] (pitch, velocity, beat, sec, durBeats, durSec), onsets[] }` — the raw
  signal; the add-on bakes from this.
- `targets[]`: `{ name, slot (MusicCtrl prop), binding? (hint, e.g. "emission"),
  outputRange:[min,max], combine: max|sum }`.
- `routes[]`: `{ source: id, target: name, mode, attack, decay, polyphony,
  velocitySensitive }` — one source→target edge with its shaping.
- `cuePoints[]`, `warnings[]`.

The add-on bakes each target = `combine(` its routes' shaped envelopes `)` →
`MusicCtrl[target.slot]`, computed from raw source notes — so the export stays
portable and re-bakable. Routes are many-to-one / one-to-many.

## Build order (proposed)
1. Schema v3 + pure logic (`buildExport`/`applyConfig`/bake-param plumbing) + tests.
   - **DONE (data model)** — `src/routing.ts` + `src/routing.test.ts` (17 tests).
     Reuses v2 `buildExport` for windowing; adds sources/targets/routes, rig
     presets (`particle-vfx`, `generic`), split-by-pitch + synth source
     generators, `applyRouting` (resolve/dedupe/validate→warn). v2 `blender.ts`
     stays the live dialog path until step 2 migrates it, so `main` stays green.
   - **Deferred:** the per-frame envelope sampler (pulse/gate/follow → fcurve
     values). It must live in the Blender add-on (step 3) and only doubles as a
     TS preview helper (step 2) — building it now would be unconsumed, so it
     lands where it's used, mirrored on both sides from the same spec.
2. Extension: config dialog (v3) + one-click re-export action + persistence + presets.
   - **DONE** — `src/webview/` is the v6 two-pane router (header cube+grid via the
     real GLSL shaders run in WebGL; tracks/synths → targets patchbay with
     click-to-connect cables; per-route shaping; driver preview; rig presets
     tab). `buildDialogContext` (+tests) seeds it; `extension.ts` runs
     buildBaseExport → dialog → applyRouting → write JSON, persists the routing
     to `routing.json`, and registers BOTH the full dialog and the one-click
     "Re-export (last settings)" context actions. Verified in Chrome via the
     DevTools MCP using `build-preview.ts` (→ dist/preview.html). 36 tests.
   - **Deferred (UI affordances the data model already supports):** split-drum-
     track-by-pitch rows, "+ add target" / target add-remove in the Presets tab,
     and synth sources are listed in the left source list (not the mock's
     "+ add synth jack" button). ⚠️ Not yet eyeballed in real WKWebView/Live.
3. Blender add-on: N-panel, auto-sync watcher, per-mode bake, non-destructive.
   - **DONE** — `blender/ableton_blender_sync.py`: N-panel (path / empty / fps /
     Sync now / Auto-sync toggle + status), `bpy.app.timers` mtime watcher,
     per-mode bake (pulse/gate/follow + attack/decay/polyphony/velocity, synth
     beat/bar-phase + cue-steps), targets combined by max/sum into
     `MusicCtrl[slot]`, non-destructive (clears only managed slots' fcurves; cue
     markers; frame-range auto-fit). Bake math verified offline against
     `blender/sample-export.json` (all 4 modes). ⚠️ bpy glue (fcurve write /
     panel / timer) not yet run in a live Blender session.
4. Docs + sample fixture + end-to-end dry run.
   - **PARTIAL** — README rewritten for schema v3 + the add-on; v3 fixture
     generated by `build-sample.ts`. TODO: `import_live_export.py` is still the
     legacy v1 one-shot (kept for reference); the live end-to-end dry run
     (Live → JSON → Blender) is the remaining checkpoint.

## Deferred / open
- Per-stem audio amplitude envelopes via `renderPreFxAudio` (idea #2).
- Automation-curve export (not in SDK 1.0.0).
- Tempo-map (single global tempo only in 1.0.0).
