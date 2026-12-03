# Example: "basic example"

A minimal demo of the pipeline: an exported JSON and a Blender scene driven by
it, plus a small Ableton set to try the export on.

| File | What it is |
| --- | --- |
| `basic example Project/basic example.als` | A small Live set to export from: 120 BPM, one 808 Core Kit track with a one-bar clip. It uses only Live's Core Library. |
| `basic example.json` | A schema-v3 export (the router's output, what `latest.json` looks like). It came from a different set, one with an Instrument Rack and a Serum 2 track, which is not included. |
| `basic example.blend` | A Blender scene whose objects are driven by the baked channels. |
| `basic example.mp4` | A 16 s render of the scene, showing what the export drives (visual only, no audio). |

## The routing (as exported)

The track names are from the set that `basic example.json` was exported from.

| Source | → Target | Mode |
| --- | --- | --- |
| `1-Instrument Rack` | Cam-shake | pulse |
| `2-Serum 2` | Glow | follow (pitch) |
| `beat-phase` (synth) | Drift | none (0→1 per beat) |
| `bar-phase` (synth) | Hue | none (0→1 per bar) |
| `cue-steps` (synth) | Population | none (section index) |

## The Blender scene

A glowing **Jelly** icosphere + camera, wired with drivers that read the
`MusicCtrl` empty the add-on bakes:

- emission strength ← `MusicCtrl["Glow"]` (the Serum melody)
- rainbow hue ← `MusicCtrl["Hue"]` (cycles each bar)
- spin + bob ← `MusicCtrl["Drift"]` (each beat)
- scale ← `MusicCtrl["Population"]`
- camera shake ← `MusicCtrl["CamShake"]` (the rack's hits)

Glow comes from emission + a compositor Bloom node.

## Run it

1. Open `basic example.blend`.
2. Install/enable `../blender/ableton_blender_sync.py` (Preferences ▸ Add-ons ▸
   Install…).
3. In the 3D viewport sidebar (**N → Sync**), set **JSON** to this folder's
   `basic example.json`, leave **Empty** = `MusicCtrl`, hit **Sync now**.
4. Press play: the jelly pulses/glows/colours in time with the music.

To export your own JSON: in Live, open `basic example.als` (or any set), select
the arrangement region, right-click → **Export timing for Blender animation…**, wire the routes,
**Export**. Then **Auto-sync** in Blender re-bakes on every export.

## Render it (headless)

`basic example.mp4` was produced with (`--enable-autoexec` is required, as the
channel→object bindings are scripted drivers):

```bash
blender --background "examples/basic example.blend" --enable-autoexec \
    --render-output "/tmp/abx_frames/f_####" --render-format PNG --render-anim
ffmpeg -framerate 30 -start_number 1 -i /tmp/abx_frames/f_%04d.png \
    -c:v libx264 -pix_fmt yuv420p -crf 20 "examples/basic example.mp4"
```

