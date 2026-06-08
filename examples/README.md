# Example — "basic example"

A minimal end-to-end demo of the whole pipeline: an Ableton set, the JSON it
exports, and a Blender scene driven by it.

| File | What it is |
| --- | --- |
| `basic example Project/basic example.als` | The Ableton Live set (122/120 BPM, an Instrument Rack + a Serum track). |
| `basic example.json` | A schema-v3 export from that set (the router's output — what `latest.json` looks like). |
| `basic example.blend` | A Blender scene whose objects are driven by the baked channels. |
| `basic example.mp4` | A 16 s render of the scene — what the export drives (visual only, no audio). |

## The routing (as exported)

| Source | → Target | Mode |
| --- | --- | --- |
| `1-Instrument Rack` | Cam-shake | pulse |
| `2-Serum 2` | Glow | follow (pitch) |
| `beat-phase` (synth) | Drift | — (0→1 per beat) |
| `bar-phase` (synth) | Hue | — (0→1 per bar) |
| `cue-steps` (synth) | Population | — (section index) |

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
4. Press play — the jelly pulses/glows/colours in time with the music.

To regenerate `basic example.json` yourself: in Live, select the arrangement
region, right-click → **Export timing for Blender animation…**, wire the routes,
**Export**. Then **Auto-sync** in Blender re-bakes on every export.

## Render it (headless)

`basic example.mp4` was produced with (`--enable-autoexec` is required — the
channel→object bindings are scripted drivers):

```bash
blender --background "examples/basic example.blend" --enable-autoexec \
    --render-output "/tmp/abx_frames/f_####" --render-format PNG --render-anim
ffmpeg -framerate 30 -start_number 1 -i /tmp/abx_frames/f_%04d.png \
    -c:v libx264 -pix_fmt yuv420p -crf 20 "examples/basic example.mp4"
```

