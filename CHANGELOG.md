# Changelog

All notable changes to **Ableton → Blender** are documented here, in
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. This project
adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

The initial feature set — built and verified end-to-end in real Live 12 + Blender
5.1, pending the public release.

### Added

- **Music-driven animation pipeline** — a Live extension + Blender add-on that
  drive a Blender scene from the **source of truth (the MIDI)** — note onsets,
  velocities, pitch, tempo, and cue points — rather than from FFT analysis of a
  bounced WAV.
- **Schema v3** (`sources` / `targets` / `routes`) — a router model where many
  sources (MIDI tracks, per-pitch lanes, tempo-locked signals) feed many named
  animation targets through routes that carry per-route shaping.
- **v6.1 three-tab router dialog** (`src/webview/`) — *Tracks & sources* (track
  cards, expandable into per-pitch lanes), *Patch targets* (a drag-a-cable
  patchbay with per-route shaping popovers), and *Rig presets*. Right-click an
  Arrangement time selection → **Export timing for Blender animation…**; the whole
  multitrack window is scanned in one gesture and exported to JSON.
- **Blender auto-sync add-on** — bakes each target onto a custom property of a
  `MusicCtrl` empty; shaders / geometry read those properties through drivers
  wired once per rig.
- **Worked example** (`examples/`) — an `.als` + exported `.json` + `.blend` +
  rendered `.mp4` demonstrating the full Live → JSON → Blender flow.
- **43 unit tests** over the routing + export logic; CI runs the SDK-free
  typecheck + tests.

[Unreleased]: https://github.com/ecarter/ableton-blender/commits/main
