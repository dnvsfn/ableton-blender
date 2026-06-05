"""Import an Ableton → Blender JSON export and bake audio-reactive driver
channels onto a `MusicCtrl` empty.

For each MIDI track with notes, this creates a custom property on the MusicCtrl
empty (named after the track) and bakes an impulse-with-exponential-decay
envelope: every note onset spikes the channel to (velocity / 127), then it
decays over `decay_frames`. Retriggers take the max, so fast hits don't dip.
Drive your geometry/shaders from these props exactly like the hand-authored
kick / pop / gbase channels — e.g. `glow = gbase + kick * beat_pulse`.

Cue points become timeline markers.

USAGE
  In Blender's Text Editor: set CONFIG below, paste, Run Script.
  Headless:
    blender --background scene.blend --python import_live_export.py -- \
        --json "/path/to/latest.json" --fps 30 --frame-start 1 --decay 8

The extension prints the absolute path of `latest.json` in its confirmation
dialog and the Extension Host log; copy it into --json (or CONFIG["json"]).
"""

import bpy
import json
import math
import sys

# ---- defaults (overridable via CLI args after `--`) ------------------------
CONFIG = {
    "json": "",            # path to latest.json (required if no --json)
    "empty": "MusicCtrl",    # name of the control empty (created if missing)
    "fps": 0,              # 0 = use the scene's current fps
    "frame_start": 1,      # window start lands on this frame
    "decay": 8.0,          # decay time constant (tau) in frames
    "max_channels": 0,     # 0 = all MIDI tracks with notes; else cap
}


def parse_args():
    cfg = dict(CONFIG)
    argv = sys.argv
    if "--" in argv:
        extra = argv[argv.index("--") + 1:]
        i = 0
        while i < len(extra):
            key = extra[i].lstrip("-").replace("-", "_")
            if key in cfg and i + 1 < len(extra):
                val = extra[i + 1]
                cfg[key] = type(cfg[key])(val) if not isinstance(cfg[key], str) else val
                i += 2
            else:
                i += 1
    return cfg


def sanitize(name, used):
    """A property name that's safe for a driver path and unique."""
    base = "".join(c if c.isalnum() else "_" for c in name).strip("_") or "ch"
    if base[0].isdigit():
        base = "ch_" + base
    out, n = base, 2
    while out in used:
        out, n = f"{base}_{n}", n + 1
    used.add(out)
    return out


def get_or_make_empty(name):
    obj = bpy.data.objects.get(name)
    if obj is None:
        obj = bpy.data.objects.new(name, None)
        obj.empty_display_type = "PLAIN_AXES"
        bpy.context.scene.collection.objects.link(obj)
        print(f"[ableton-blender] created control empty '{name}'")
    return obj


def bake_channel(obj, prop, frame_peaks, frame_start, frame_end, tau):
    """frame_peaks: dict {frame: peak 0..1}. Splat exp decay forward, max-combine."""
    n = frame_end - frame_start + 1
    env = [0.0] * n
    # 5 time-constants is effectively zero; don't splat further than that.
    span = max(1, int(math.ceil(tau * 5)))
    for f, peak in frame_peaks.items():
        base = int(round(f)) - frame_start
        for k in range(0, span):
            idx = base + k
            if idx < 0:
                continue
            if idx >= n:
                break
            v = peak * math.exp(-k / tau)
            if v > env[idx]:
                env[idx] = v

    obj[prop] = 0.0
    # Soft UI range so the slider/driver reads cleanly.
    ui = obj.id_properties_ui(prop)
    ui.update(min=0.0, soft_max=1.0, description="Ableton onset envelope")

    obj.keyframe_insert(data_path=f'["{prop}"]', frame=frame_start)
    action = obj.animation_data.action
    # Blender 4.4+ slotted actions vs. legacy: find the fcurve either way.
    fcurve = None
    try:
        fcurve = action.fcurves.find(f'["{prop}"]')
    except AttributeError:
        pass
    if fcurve is None:
        for fc in (getattr(action, "fcurves", None) or []):
            if fc.data_path == f'["{prop}"]':
                fcurve = fc
                break
    if fcurve is None:  # slotted action layers (Blender 4.4+)
        for layer in action.layers:
            for strip in layer.strips:
                for fc in strip.channelbag(action.slots[0]).fcurves:
                    if fc.data_path == f'["{prop}"]':
                        fcurve = fc

    kp = fcurve.keyframe_points
    kp.clear()
    kp.add(n)
    for i in range(n):
        kp[i].co = (frame_start + i, env[i])
        kp[i].interpolation = "LINEAR"
    fcurve.update()
    return max(env) if env else 0.0


def main():
    cfg = parse_args()
    if not cfg["json"]:
        raise SystemExit("[ableton-blender] no --json path given (see CONFIG/usage)")

    with open(cfg["json"], "r") as fh:
        data = json.load(fh)

    if data.get("schemaVersion") != 1:
        print(f"[ableton-blender] WARNING: unexpected schemaVersion {data.get('schemaVersion')}")
    for w in data.get("warnings", []):
        print(f"[ableton-blender] WARNING: {w}")

    scene = bpy.context.scene
    fps = cfg["fps"] or scene.render.fps
    meta = data["meta"]
    start_sec = meta["window"]["startSec"]
    frame_start = cfg["frame_start"]
    tau = cfg["decay"]

    def sec_to_frame(sec):
        return frame_start + (sec - start_sec) * fps

    frame_end = int(round(sec_to_frame(meta["window"]["endSec"])))

    obj = get_or_make_empty(cfg["empty"])
    used = set()
    midi_tracks = [t for t in data["tracks"] if t["type"] == "midi" and t["noteCount"] > 0]
    if cfg["max_channels"]:
        midi_tracks = midi_tracks[: cfg["max_channels"]]

    print(f"[ableton-blender] {len(midi_tracks)} channel(s), frames {frame_start}–{frame_end} @ {fps}fps")
    for track in midi_tracks:
        prop = sanitize(track["name"], used)
        peaks = {}
        for note in track["notes"]:
            f = sec_to_frame(note["sec"])
            peak = max(0.0, min(1.0, note["velocity"] / 127.0))
            key = int(round(f))
            if peak > peaks.get(key, 0.0):
                peaks[key] = peak
        pk = bake_channel(obj, prop, peaks, frame_start, frame_end, tau)
        print(f"[ableton-blender]   '{track['name']}' → MusicCtrl[\"{prop}\"]  "
              f"({track['noteCount']} notes, peak {pk:.2f})")

    # Cue points → timeline markers.
    for cue in data.get("cuePoints", []):
        f = int(round(sec_to_frame(cue["sec"])))
        name = cue["name"] or f"cue@{f}"
        if name not in scene.timeline_markers:
            scene.timeline_markers.new(name, frame=f)

    scene.frame_start = frame_start
    scene.frame_end = max(scene.frame_end, frame_end)
    print(f"[ableton-blender] done — drive shaders from {cfg['empty']}[\"<track>\"]")


if __name__ == "__main__":
    main()
