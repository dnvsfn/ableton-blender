"""Ableton → Blender Sync — auto-sync add-on (schema v3, the "model B" router).

Reads the JSON written by the Ableton extension and bakes, for each animation
TARGET, an fcurve onto a custom property of a control empty (default
``MusicCtrl``):

    MusicCtrl["<slot>"] = combine( each incoming route's shaped envelope )

Routes carry the shaping (pulse / gate / follow + attack/decay + polyphony +
velocity), computed here from the raw source notes — so the export stays
portable and re-bakable. Targets carry the slot, output range, and combine mode.

N-panel (View3D sidebar → "Sync"):
  • JSON path (defaults to the canonical …/blender-exports/latest.json)
  • Control-empty name
  • Sync now
  • Auto-sync toggle — a timer watches the file's mtime and re-bakes on change.

NON-DESTRUCTIVE: re-baking clears & rewrites only the fcurves of the slots it
manages, by name. Drivers you wire on your geometry that READ MusicCtrl["…"]
(e.g. ``glow = gbase + kick * beat_pulse``) are never touched.

Install: Edit ▸ Preferences ▸ Add-ons ▸ Install… → pick this file → enable.
Or run it from the Text Editor (Run Script) for a one-off register.
"""

bl_info = {
    "name": "Ableton → Blender Sync",
    "author": "E. T. Carter",
    "version": (0, 1, 0),
    "blender": (4, 0, 0),
    "location": "View3D > Sidebar (N) > Sync",
    "description": "Bake Ableton MIDI-driven envelopes (schema v3) onto a MusicCtrl empty; auto-sync on file change.",
    "category": "Animation",
}

import json
import os

import bpy

SCHEMA_VERSION = 3
_TIMER_INTERVAL = 1.0  # seconds between auto-sync mtime checks
_last_mtime = None     # module-level watch state for the auto-sync timer


# ===========================================================================
# pure-ish bake math (no bpy) — mirrors src/routing.ts shaping spec
# ===========================================================================
def _clamp(v, lo, hi):
    return lo if v < lo else hi if v > hi else v


def _source_index(data):
    return {s["id"]: s for s in data.get("sources", [])}


def _sec_to_frame(sec, start_sec, fps, frame_start):
    return frame_start + (sec - start_sec) * fps


def _pitch_norm(notes):
    """Map pitch → 0..1 across a source (for follow=pitch)."""
    if not notes:
        return lambda p: 0.5
    lo = min(n["pitch"] for n in notes)
    hi = max(n["pitch"] for n in notes)
    if hi <= lo:
        return lambda p: 0.5
    return lambda p: (p - lo) / (hi - lo)


def _aggregate(contribs, poly):
    """Combine simultaneous note contributions at one frame."""
    if not contribs:
        return 0.0
    if poly == "sum":
        return sum(contribs)
    if poly == "count":
        return float(len(contribs))
    return max(contribs)  # "max" (default)


def _synth_envelope(src, n, ctx):
    """Procedural, note-less signals locked to tempo (0..1)."""
    kind = (src.get("params") or {}).get("kind", "")
    spb = ctx["seconds_per_beat"] or 1e-9
    bpb = ctx["beats_per_bar"] or 4
    cues = ctx["cues"]
    env = [0.0] * n
    for i in range(n):
        sec = ctx["start_sec"] + i / ctx["fps"]
        beat = sec / spb
        if kind == "beat-phase":
            env[i] = beat - int(beat) if beat >= 0 else 0.0
        elif kind == "bar-phase":
            bar = beat / bpb
            env[i] = bar - int(bar) if bar >= 0 else 0.0
        elif kind == "cue-steps":
            count = sum(1 for c in cues if c.get("sec", 0.0) <= sec)
            env[i] = (count / len(cues)) if cues else 0.0
    return env


def _route_envelope(route, src, n, ctx):
    """Per-frame normalized signal (~0..1) for one source→target route."""
    if src.get("kind") == "synth":
        return _synth_envelope(src, n, ctx)

    start_sec, fps, frame_start = ctx["start_sec"], ctx["fps"], ctx["frame_start"]
    env = [0.0] * n
    notes = src.get("notes", [])
    mode = route.get("mode", "pulse")
    attack = max(0.0, float(route.get("attack", 0)))
    decay = max(1e-6, float(route.get("decay", 8)))
    poly = route.get("polyphony", "max")
    vel_sens = route.get("velocitySensitive", True)

    def f_of(sec):
        return _sec_to_frame(sec, start_sec, fps, frame_start)

    if mode == "follow":
        prop = route.get("follow", "pitch")
        pnorm = _pitch_norm(notes)
        # sample-and-hold the tracked property across the window
        events = []  # (start_frame, end_frame, value)
        for note in notes:
            v = pnorm(note["pitch"]) if prop == "pitch" else _clamp(note["velocity"] / 127.0, 0.0, 1.0)
            events.append((f_of(note["sec"]), f_of(note["sec"] + note.get("durSec", 0.0)), v))
        last = 0.0
        for i in range(n):
            f = frame_start + i
            active = [v for (s, e, v) in events if s <= f <= e]
            if active:
                last = max(active)
            env[i] = last
        return env

    # pulse / gate
    spans = []
    for note in notes:
        peak = _clamp(note["velocity"] / 127.0, 0.0, 1.0) if vel_sens else 1.0
        s = f_of(note["sec"])
        e = f_of(note["sec"] + note.get("durSec", 0.0)) if mode == "gate" else s
        spans.append((s, e, peak))

    for i in range(n):
        f = frame_start + i
        contribs = []
        for (s, e, peak) in spans:
            if mode == "gate":
                if f < s:
                    c = 0.0
                elif attack > 0 and f <= s + attack:
                    c = peak * (f - s) / attack
                elif f <= e:
                    c = peak
                elif f <= e + decay:
                    c = peak * (1.0 - (f - e) / decay)
                else:
                    c = 0.0
            else:  # pulse — attack ramp then decay from the onset
                rel = f - s
                if rel < 0:
                    c = 0.0
                elif attack > 0 and rel <= attack:
                    c = peak * (rel / attack)
                elif rel <= attack + decay:
                    c = peak * (1.0 - (rel - attack) / decay)
                else:
                    c = 0.0
            if c > 0:
                contribs.append(c)
        env[i] = _aggregate(contribs, poly)
    return env


def bake_target(target, routes, sources, n, ctx):
    """Combine a target's routes into a per-frame value array in its range."""
    lo, hi = target.get("outputRange", [0.0, 1.0])
    combine = target.get("combine", "max")
    incoming = [r for r in routes if r["target"] == target["name"]]
    out = [0.0] * n
    if not incoming:
        return out
    per_route = []
    for r in incoming:
        src = sources.get(r["source"])
        if not src:
            continue
        per_route.append(_route_envelope(r, src, n, ctx))
    if not per_route:
        return out
    for i in range(n):
        vals = [pr[i] for pr in per_route]
        combined = sum(vals) if combine == "sum" else max(vals)
        out[i] = _clamp(lo + combined * (hi - lo), min(lo, hi), max(lo, hi))
    return out


# ===========================================================================
# bpy glue: empty, fcurves, markers, frame range
# ===========================================================================
def _get_or_make_empty(name):
    obj = bpy.data.objects.get(name)
    if obj is None:
        obj = bpy.data.objects.new(name, None)
        obj.empty_display_type = "PLAIN_AXES"
        bpy.context.scene.collection.objects.link(obj)
        print(f"[ableton-blender] created control empty '{name}'")
    return obj


def _find_fcurve(action, data_path):
    """Find an fcurve across legacy + Blender 4.4 slotted actions."""
    try:
        fc = action.fcurves.find(data_path)
        if fc is not None:
            return fc
    except (AttributeError, RuntimeError):
        pass
    for fc in (getattr(action, "fcurves", None) or []):
        if fc.data_path == data_path:
            return fc
    for layer in getattr(action, "layers", []):
        for strip in layer.strips:
            cbag = strip.channelbag(action.slots[0]) if action.slots else None
            for fc in (getattr(cbag, "fcurves", []) if cbag else []):
                if fc.data_path == data_path:
                    return fc
    return None


def _bake_channel(obj, slot, values, frame_start):
    """Write `values` as a linear fcurve on obj["slot"] — clearing only that
    property's curve (non-destructive: leaves other fcurves/drivers intact)."""
    data_path = f'["{slot}"]'
    if slot not in obj.keys():
        obj[slot] = 0.0
        ui = obj.id_properties_ui(slot)
        ui.update(min=-10.0, max=10.0, soft_min=0.0, soft_max=1.0, description="Ableton-driven channel")

    obj.keyframe_insert(data_path=data_path, frame=frame_start)
    fc = _find_fcurve(obj.animation_data.action, data_path)
    if fc is None:
        return 0.0
    kp = fc.keyframe_points
    kp.clear()
    kp.add(len(values))
    for i, v in enumerate(values):
        kp[i].co = (frame_start + i, v)
        kp[i].interpolation = "LINEAR"
    fc.update()
    return max(values) if values else 0.0


def sync(path, empty_name, frame_start_override=None, fps_override=0):
    """Read the JSON and bake every target. Returns a human status string."""
    if not path or not os.path.exists(path):
        return f"not found: {path}"
    with open(path, "r") as fh:
        data = json.load(fh)

    if data.get("schemaVersion") != SCHEMA_VERSION:
        return f"unexpected schemaVersion {data.get('schemaVersion')} (need {SCHEMA_VERSION})"

    scene = bpy.context.scene
    fps = fps_override or scene.render.fps
    meta = data["meta"]
    start_sec = meta["window"]["startSec"]
    frame_start = scene.frame_start if frame_start_override is None else frame_start_override
    frame_end = int(round(_sec_to_frame(meta["window"]["endSec"], start_sec, fps, frame_start)))
    n = max(1, frame_end - frame_start + 1)

    sources = _source_index(data)
    routes = data.get("routes", [])
    targets = data.get("targets", [])
    ctx = {
        "start_sec": start_sec,
        "fps": fps,
        "frame_start": frame_start,
        "seconds_per_beat": meta.get("secondsPerBeat", 0.5),
        "beats_per_bar": meta.get("beatsPerBar", 4),
        "cues": data.get("cuePoints", []),
    }

    obj = _get_or_make_empty(empty_name)
    baked = 0
    for tgt in targets:
        if not any(r["target"] == tgt["name"] for r in routes):
            continue
        values = bake_target(tgt, routes, sources, n, ctx)
        _bake_channel(obj, tgt["slot"], values, frame_start)
        baked += 1

    # cue points → timeline markers
    for cue in data.get("cuePoints", []):
        f = int(round(_sec_to_frame(cue["sec"], start_sec, fps, frame_start)))
        name = cue.get("name") or f"cue@{f}"
        if name not in scene.timeline_markers:
            scene.timeline_markers.new(name, frame=f)

    # frame range auto-fit
    scene.frame_start = frame_start
    scene.frame_end = max(scene.frame_end, frame_end)

    for w in data.get("warnings", []):
        print(f"[ableton-blender] WARNING: {w}")
    note_total = sum(len(s.get("notes", [])) for s in data.get("sources", []))
    return f"baked {baked} target(s) · {note_total} notes · frames {frame_start}–{frame_end} @ {fps}fps"


# ===========================================================================
# auto-sync timer
# ===========================================================================
def _watch():
    global _last_mtime
    try:
        scene = bpy.context.scene
        props = scene.abx_sync
        if not props.autosync:
            return None  # unregister
        path = bpy.path.abspath(props.path)
        if path and os.path.exists(path):
            m = os.path.getmtime(path)
            if m != _last_mtime:
                _last_mtime = m
                props.status = sync(path, props.empty, fps_override=props.fps)
                _redraw()
    except Exception as err:  # never let the timer die silently
        print(f"[ableton-blender] auto-sync error: {err}")
    return _TIMER_INTERVAL


def _redraw():
    for area in bpy.context.screen.areas if bpy.context.screen else []:
        if area.type == "VIEW_3D":
            area.tag_redraw()


# ===========================================================================
# properties / operators / panel
# ===========================================================================
def _default_path():
    return ""  # set per-machine in the panel (canonical …/blender-exports/latest.json)


class ABXSyncProps(bpy.types.PropertyGroup):
    path: bpy.props.StringProperty(
        name="JSON",
        description="Path to the Ableton export (…/blender-exports/latest.json)",
        subtype="FILE_PATH",
        default=_default_path(),
    )
    empty: bpy.props.StringProperty(name="Empty", default="MusicCtrl")
    fps: bpy.props.IntProperty(name="FPS", description="0 = use the scene fps", default=0, min=0)
    autosync: bpy.props.BoolProperty(name="Auto-sync", default=False)
    status: bpy.props.StringProperty(name="Status", default="idle")


class ABX_OT_sync_now(bpy.types.Operator):
    bl_idname = "abx.sync_now"
    bl_label = "Sync now"
    bl_description = "Bake the Ableton export onto the control empty"
    bl_options = {"REGISTER", "UNDO"}

    def execute(self, context):
        props = context.scene.abx_sync
        global _last_mtime
        path = bpy.path.abspath(props.path)
        props.status = sync(path, props.empty, fps_override=props.fps)
        _last_mtime = os.path.getmtime(path) if path and os.path.exists(path) else None
        self.report({"INFO"}, props.status)
        return {"FINISHED"}


class ABX_OT_toggle_autosync(bpy.types.Operator):
    bl_idname = "abx.toggle_autosync"
    bl_label = "Toggle auto-sync"
    bl_description = "Watch the JSON file and re-bake whenever it changes"

    def execute(self, context):
        props = context.scene.abx_sync
        props.autosync = not props.autosync
        if props.autosync:
            if not bpy.app.timers.is_registered(_watch):
                bpy.app.timers.register(_watch, first_interval=0.2)
            props.status = "auto-sync ON — watching for changes"
        else:
            props.status = "auto-sync off"
        return {"FINISHED"}


class VIEW3D_PT_abx_sync(bpy.types.Panel):
    bl_label = "Ableton → Blender Sync"
    bl_idname = "VIEW3D_PT_abx_sync"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Sync"

    def draw(self, context):
        props = context.scene.abx_sync
        layout = self.layout
        layout.prop(props, "path")
        row = layout.row(align=True)
        row.prop(props, "empty")
        row.prop(props, "fps")
        layout.operator("abx.sync_now", icon="FILE_REFRESH")
        toggle = layout.row()
        toggle.operator(
            "abx.toggle_autosync",
            text="Auto-sync: ON" if props.autosync else "Auto-sync: off",
            icon="PLAY" if props.autosync else "PAUSE",
            depress=props.autosync,
        )
        box = layout.box()
        box.label(text=props.status, icon="INFO")


_CLASSES = (
    ABXSyncProps,
    ABX_OT_sync_now,
    ABX_OT_toggle_autosync,
    VIEW3D_PT_abx_sync,
)


def register():
    for c in _CLASSES:
        bpy.utils.register_class(c)
    bpy.types.Scene.abx_sync = bpy.props.PointerProperty(type=ABXSyncProps)


def unregister():
    if bpy.app.timers.is_registered(_watch):
        bpy.app.timers.unregister(_watch)
    del bpy.types.Scene.abx_sync
    for c in reversed(_CLASSES):
        bpy.utils.unregister_class(c)


if __name__ == "__main__":
    register()
