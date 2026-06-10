// v3 export-dialog UI — the "model B" router. Renders the two-pane patchbay
// from the context the extension injects as window.__ABX_CTX__ and posts the
// chosen rig + routes back via Live's WebView bridge (close_and_send). Bundled
// to an IIFE and inlined into interface.html at build time. Plain DOM, no
// framework. Skin matches design/extension.pen "Sync v6 (convergence)".
//
// The header's "Blender viewport" (default-cube logo + perspective grid floor)
// is rendered with the SAME GLSL shaders as the design mock, run in WebGL — see
// design/orbit-cube.glsl + design/blender-grid.glsl (inlined as text at build).
import gridShaderSrc from "../../design/blender-grid.glsl";
import cubeShaderSrc from "../../design/orbit-cube.glsl";

type Mode = "pulse" | "gate" | "follow";
type FollowProp = "pitch" | "velocity";
type Polyphony = "max" | "sum" | "count";
type Combine = "max" | "sum";
type SourceKind = "track" | "split" | "synth";

interface Target {
  name: string;
  slot: string;
  binding?: string;
  outputRange: [number, number];
  combine: Combine;
}
interface Rig {
  id: string;
  name: string;
  targets: Target[];
}
interface Pitch {
  pitch: number;
  note: string; // "C1"
  label: string; // GM drum name when known, else the note name
  noteCount: number;
  onsets: number[];
}
interface Src {
  id: string;
  kind: SourceKind;
  label: string;
  trackName?: string;
  color?: number;
  noteCount: number;
  onsets?: number[]; // absolute beats, for the onset meter
  pitches?: Pitch[]; // track sources with ≥2 distinct pitches (splittable)
  shortLabel?: string; // compact label for nested split rows
}
interface Route {
  source: string;
  target: string;
  mode: Mode;
  follow?: FollowProp;
  attack: number;
  decay: number;
  polyphony: Polyphony;
  velocitySensitive: boolean;
}
interface Ctx {
  meta: { bpm: number; beatsPerBar: number; bars: string; durSec: number; key?: string };
  defaultFilename: string;
  windowBeats: number;
  rigs: Rig[];
  rig: string;
  targets: Target[];
  sources: Src[];
  routes: Route[];
  warnings: string[];
}

const ctx: Ctx = (window as unknown as { __ABX_CTX__: Ctx }).__ABX_CTX__;

// split:<name>:<pitch> → owning track source id ("track:<name>"), if present.
function trackIdForSplit(splitId: string): string | undefined {
  const rest = splitId.slice("split:".length);
  const cut = rest.lastIndexOf(":");
  const name = cut >= 0 ? rest.slice(0, cut) : rest;
  return ctx.sources.find((s) => s.kind === "track" && s.trackName === name)?.id;
}

// Tracks whose pitch lanes should start expanded: any with a saved split route.
const initiallyExpanded = new Set<string>();
for (const r of ctx.routes) {
  if (r.source.startsWith("split:")) {
    const tid = trackIdForSplit(r.source);
    if (tid) initiallyExpanded.add(tid);
  }
}

// ---- mutable state ---------------------------------------------------------
const state = {
  tab: "tracks" as "tracks" | "patch" | "presets",
  rig: ctx.rig,
  targets: ctx.targets.slice(),
  routes: ctx.routes.map(normalize),
  sel: -1, // index into routes; -1 = none selected
  armed: null as string | null, // source id armed for a connect gesture
  expanded: initiallyExpanded, // track ids shown with their per-pitch lanes
  excluded: new Set<string>(), // source ids removed from the export (✕)
  popover: false, // patch tab: is the shaping popover open for state.sel?
  warnings: ctx.warnings.slice(),
};

const DECAY_PRESETS: { label: string; frames: number }[] = [
  { label: "Snappy", frames: 4 },
  { label: "Medium", frames: 8 },
  { label: "Long", frames: 16 },
];

function normalize(r: Partial<Route> & { source: string; target: string }): Route {
  const mode = r.mode ?? "pulse";
  const out: Route = {
    source: r.source,
    target: r.target,
    mode,
    attack: r.attack ?? 0,
    decay: r.decay && r.decay > 0 ? r.decay : 8,
    polyphony: r.polyphony ?? "max",
    velocitySensitive: r.velocitySensitive ?? true,
  };
  if (mode === "follow") out.follow = r.follow ?? "pitch";
  return out;
}

// ---- Live WebView bridge ---------------------------------------------------
function postBack(result: unknown): void {
  const msg = { method: "close_and_send", params: [JSON.stringify(result)] };
  const w = window as unknown as {
    webkit?: { messageHandlers?: { live?: { postMessage(m: unknown): void } } };
    chrome?: { webview?: { postMessage(m: unknown): void } };
  };
  if (w.webkit?.messageHandlers?.live) w.webkit.messageHandlers.live.postMessage(msg);
  else if (w.chrome?.webview) w.chrome.webview.postMessage(msg);
  else console.log("[abx] result:", JSON.stringify(result)); // dev (Chrome preview)
}

// ---- tiny DOM helper -------------------------------------------------------
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const c of children) node.append(typeof c === "string" ? document.createTextNode(c) : c);
  return node;
}
const NS = "http://www.w3.org/2000/svg";
function svgEl(tag: string, attrs: Record<string, string | number>): SVGElement {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}
function colorHex(c?: number): string | null {
  if (c === undefined) return null;
  return "#" + (c & 0xffffff).toString(16).padStart(6, "0");
}

// ---- WebGL: run a design shader into a canvas (static, single frame) --------
function compile(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    console.warn("[abx] shader compile:", gl.getShaderInfoLog(sh));
    return null;
  }
  return sh;
}
function renderShader(canvas: HTMLCanvasElement, frag: string): void {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || 1, h = canvas.clientHeight || 1;
  canvas.width = Math.max(1, Math.round(w * dpr));
  canvas.height = Math.max(1, Math.round(h * dpr));
  const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
  if (!gl) return;
  const g = gl as WebGLRenderingContext;
  const vs = compile(g, g.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0.0,1.0);}");
  const fs = compile(g, g.FRAGMENT_SHADER, "precision highp float;\n" + frag);
  if (!vs || !fs) return;
  const prog = g.createProgram()!;
  g.attachShader(prog, vs);
  g.attachShader(prog, fs);
  g.linkProgram(prog);
  if (!g.getProgramParameter(prog, g.LINK_STATUS)) {
    console.warn("[abx] program link:", g.getProgramInfoLog(prog));
    return;
  }
  g.useProgram(prog);
  const buf = g.createBuffer();
  g.bindBuffer(g.ARRAY_BUFFER, buf);
  g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), g.STATIC_DRAW);
  const loc = g.getAttribLocation(prog, "p");
  g.enableVertexAttribArray(loc);
  g.vertexAttribPointer(loc, 2, g.FLOAT, false, 0, 0);
  const ures = g.getUniformLocation(prog, "u_resolution");
  if (ures) g.uniform2f(ures, canvas.width, canvas.height);
  g.viewport(0, 0, canvas.width, canvas.height);
  g.drawArrays(g.TRIANGLES, 0, 3);
}

// ---- lookups ---------------------------------------------------------------

// Materialize a single-pitch lane from a track source + one of its pitches.
// id matches the pure layer's sourceId.split(trackName, pitch).
function splitSrcFor(track: Src, p: Pitch): Src {
  const short = p.label === p.note ? p.note : `${p.label} · ${p.note}`;
  return {
    id: `split:${track.trackName ?? track.label}:${p.pitch}`,
    kind: "split",
    label: `${track.label} · ${p.label}`,
    ...(track.trackName !== undefined ? { trackName: track.trackName } : {}),
    ...(track.color !== undefined ? { color: track.color } : {}),
    noteCount: p.noteCount,
    onsets: p.onsets,
    shortLabel: short,
  };
}

const tgtByName = (n: string) => state.targets.find((t) => t.name === n);

function srcById(id: string): Src | undefined {
  const found = patchSources().find((s) => s.id === id);
  if (found) return found;
  // A split referenced by a route whose track is collapsed — materialize it.
  if (id.startsWith("split:")) {
    const tid = trackIdForSplit(id);
    const track = tid ? ctx.sources.find((s) => s.id === tid) : undefined;
    const pitch = Number(id.slice(id.lastIndexOf(":") + 1));
    const p = track?.pitches?.find((x) => x.pitch === pitch);
    if (track && p) return splitSrcFor(track, p);
  }
  return ctx.sources.find((s) => s.id === id);
}
const srcLabel = (id: string) => srcById(id)?.label ?? id;

// The ordered patchbay source list: each track, followed by its pitch lanes
// when expanded (or already wired), with synth sources last.
function patchSources(): Src[] {
  const out: Src[] = [];
  for (const t of ctx.sources) {
    if (t.kind !== "track" || state.excluded.has(t.id)) continue;
    out.push(t);
    if (!t.pitches?.length) continue;
    const open = state.expanded.has(t.id);
    for (const p of t.pitches) {
      const sid = `split:${t.trackName ?? t.label}:${p.pitch}`;
      if (state.excluded.has(sid)) continue;
      if (open || state.routes.some((r) => r.source === sid)) out.push(splitSrcFor(t, p));
    }
  }
  for (const s of ctx.sources) if (s.kind === "synth" && !state.excluded.has(s.id)) out.push(s);
  return out;
}

// ===========================================================================
// render
// ===========================================================================
// The header carries two live WebGL canvases; build it once and reuse it across
// re-renders so the shaders render a single time (and don't leak GL contexts).
let headerEl: HTMLElement | null = null;
let shadersRendered = false;

function render(): void {
  const root = document.getElementById("root")!;
  root.replaceChildren();
  root.append(getHeader(), tabs());
  root.append(state.tab === "tracks" ? tracksBody() : state.tab === "patch" ? patchBody() : presetsBody());
  root.append(el("div", { className: "footrule" }), footer());

  if (!shadersRendered) {
    shadersRendered = true;
    requestAnimationFrame(() => {
      const grid = headerEl!.querySelector("canvas.grid") as HTMLCanvasElement | null;
      const cube = headerEl!.querySelector("canvas.cube") as HTMLCanvasElement | null;
      if (grid) renderShader(grid, gridShaderSrc);
      if (cube) renderShader(cube, cubeShaderSrc);
    });
  }
}

function getHeader(): HTMLElement {
  if (!headerEl) headerEl = header();
  return headerEl;
}

function header(): HTMLElement {
  const grid = el("canvas", { className: "grid" }); // perspective floor (blender-grid.glsl)
  const cube = el("canvas", { className: "cube" }); // default-cube logo (orbit-cube.glsl)
  const ttv = el("div", { className: "ttv" }, [
    el("div", { className: "title", textContent: "Sync to Blender" }),
    el("div", { className: "subtitle", textContent: "ableton → blender · driver channels" }),
  ]);
  const titlegrp = el("div", { className: "titlegrp" }, [cube, ttv]);
  const chipText = [
    ...(ctx.meta.key ? [ctx.meta.key] : []),
    `${ctx.meta.bars} BARS`,
    `${ctx.meta.bpm} BPM`,
  ];
  const chips = el("div", { className: "chips" }, chipText.map((t) => el("div", { className: "chip", textContent: t })));
  return el("div", { className: "header" }, [grid, titlegrp, chips]);
}

function tabs(): HTMLElement {
  const mk = (id: typeof state.tab, label: string) => {
    const t = el("div", { className: "tab" + (state.tab === id ? " on" : ""), textContent: label });
    t.addEventListener("click", () => {
      state.tab = id;
      state.popover = false;
      render();
    });
    return t;
  };
  return el("div", { className: "tabs" }, [
    mk("tracks", "Tracks & sources"),
    mk("patch", "Patch targets"),
    mk("presets", "Rig presets"),
  ]);
}

// ---- tracks & sources tab --------------------------------------------------
// Per-track containers: the track row, then (when expanded/wired) a divider and
// its pitch lanes. Synth sources get their own container. patchSources() is the
// ordered, excluded-filtered flat list we group here.
function tracksBody(): HTMLElement {
  const list = el("div", { className: "srclist tracks" });
  let cont: HTMLElement | null = null;
  let laneCount = 0;
  for (const s of patchSources()) {
    if (s.kind === "split" && cont) {
      if (laneCount === 0) cont.append(el("div", { className: "tdivider" }));
      laneCount++;
      cont.append(sourceRow(s));
    } else {
      cont = el("div", { className: "tcont" });
      laneCount = 0;
      cont.append(sourceRow(s));
      list.append(cont);
    }
  }
  const tip = el("div", { className: "tip" }, [
    el("div", { textContent: "expand a track (▸) to split it by pitch" }),
    el("div", { textContent: "Tip — split a multi-pitch track to drive each drum/note independently; ✕ removes a source from the export." }),
  ]);
  return el("div", { className: "body single" }, [list, tip]);
}

// One source/lane row: caret · color dot · name · note meter · count · remove.
function sourceRow(s: Src): HTMLElement {
  const armed = state.armed === s.id;
  const inSel = state.sel >= 0 && state.routes[state.sel]!.source === s.id;
  const row = el("div", {
    className:
      "srcrow" +
      (s.kind === "synth" ? " synth" : "") +
      (s.kind === "split" ? " split" : "") +
      (armed || inSel ? " sel" : " dim"),
  });
  // selected/armed row is tinted and bordered in the track's own color
  if (armed || inSel) {
    const c = colorHex(s.color) ?? "#4fb89a";
    row.style.borderColor = c;
    row.style.background = c + "1f";
  }

  if (s.kind === "track" && s.pitches?.length) {
    const open = state.expanded.has(s.id);
    const caret = el("span", { className: "caret", textContent: open ? "▾" : "▸", title: "Split into pitch lanes" });
    caret.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleExpand(s.id);
    });
    row.append(caret);
  } else {
    row.append(el("span", { className: "caret ghost" }));
  }

  const dot = el("span", { className: "dot" });
  const hex = colorHex(s.color);
  if (hex) dot.style.cssText = `background:${hex}`;
  else if (s.kind === "synth") dot.style.cssText = "background:#3a4a44";

  const rm = el("span", { className: "rm", textContent: "✕", title: "Remove from export" });
  rm.addEventListener("click", (e) => {
    e.stopPropagation();
    removeSource(s.id);
  });

  row.append(
    dot,
    el("span", { className: "nm", textContent: s.shortLabel ?? s.label }),
    onsetMeter(s),
    el("span", { className: "ct", textContent: s.kind === "synth" ? "synth" : `${s.noteCount}` }),
    rm,
  );
  row.addEventListener("click", () => armSource(s.id));
  return row;
}

// Note meter: a faint white rail with color-coded note ticks (track color).
function onsetMeter(s: Src): SVGElement {
  const w = 120, h = 18;
  const svg = svgEl("svg", { viewBox: `0 0 ${w} ${h}` });
  svg.classList.add("meter");
  svg.appendChild(svgEl("line", { x1: 3, y1: h / 2, x2: w - 3, y2: h / 2, stroke: "#ffffff", "stroke-opacity": 0.2, "stroke-width": 1 }));
  const span = ctx.windowBeats || 1;
  const onsets = s.onsets ?? [];
  const start = onsets.length ? onsets[0]! : 0;
  const col = colorHex(s.color) ?? (s.kind === "synth" ? "#4fb89a" : "#46707f");
  for (const b of onsets) {
    const x = Math.max(0, Math.min(1, (b - start) / span)) * (w - 6) + 3;
    svg.appendChild(svgEl("rect", { x: x - 0.7, y: 3, width: 1.6, height: h - 6, rx: 0.7, fill: col, "fill-opacity": s.kind === "synth" ? 0.6 : 1 }));
  }
  return svg;
}

// The per-route shaping controls (mode/shape/range/chords/velocity), shared by
// the floating popover. Excludes the target selector — retarget by dragging the
// cable (either direction) or via the patchbay's target edit icon.
function shapingFields(r: Route, tgt: Target | undefined): HTMLElement[] {
  const out: HTMLElement[] = [];

  const seg = el("div", { className: "seg" });
  (["pulse", "gate", "follow"] as Mode[]).forEach((m) => {
    const b = el("button", { className: r.mode === m ? "on" : "", textContent: m[0]!.toUpperCase() + m.slice(1) });
    b.addEventListener("click", () => {
      r.mode = m;
      if (m === "follow" && !r.follow) r.follow = "pitch";
      render();
    });
    seg.append(b);
  });
  out.push(field("Mode", seg));

  if (r.mode === "follow") {
    const fsel = el("select");
    (["pitch", "velocity"] as FollowProp[]).forEach((f) =>
      fsel.append(el("option", { value: f, textContent: f, selected: r.follow === f })),
    );
    fsel.addEventListener("change", () => {
      r.follow = fsel.value as FollowProp;
      render();
    });
    out.push(field("Follow", fsel));
  } else {
    const atk = el("input", { type: "number", className: "num", value: String(r.attack), min: "0", step: "1" });
    atk.addEventListener("change", () => {
      r.attack = Math.max(0, Math.round(Number(atk.value) || 0));
    });
    const dsel = el("select");
    let matched = false;
    for (const p of DECAY_PRESETS) {
      const on = p.frames === r.decay;
      if (on) matched = true;
      dsel.append(el("option", { value: String(p.frames), textContent: `${p.label} · ${p.frames}f`, selected: on }));
    }
    dsel.append(el("option", { value: "custom", textContent: `Custom · ${r.decay}f`, selected: !matched }));
    dsel.addEventListener("change", () => {
      if (dsel.value !== "custom") r.decay = Number(dsel.value);
      render();
    });
    out.push(el("div", { className: "twocol" }, [field("Attack", atk), field(r.mode === "gate" ? "Release" : "Decay", dsel)]));
  }

  // Output range (a property of the target, shared by its incoming routes)
  const lo = el("input", { type: "number", className: "num", value: String(tgt?.outputRange[0] ?? 0), step: "0.05" });
  const hi = el("input", { type: "number", className: "num", value: String(tgt?.outputRange[1] ?? 1), step: "0.05" });
  const rangerow = el("div", { className: "rangerow" }, [
    lo,
    el("span", { className: "dash", textContent: "—" }),
    hi,
    el("span", { className: "hint", textContent: tgt?.binding ? `→ ${tgt.binding}` : "" }),
  ]);
  const applyRange = () => {
    if (tgt) tgt.outputRange = [Number(lo.value), Number(hi.value)];
  };
  lo.addEventListener("change", applyRange);
  hi.addEventListener("change", applyRange);
  out.push(field("Output range", rangerow));

  if (r.mode !== "follow") {
    const psel = el("select");
    (["max", "sum", "count"] as Polyphony[]).forEach((p) =>
      psel.append(el("option", { value: p, textContent: polyLabel(p), selected: r.polyphony === p })),
    );
    psel.addEventListener("change", () => {
      r.polyphony = psel.value as Polyphony;
    });
    const sw = el("div", { className: "sw" + (r.velocitySensitive ? " on" : "") });
    sw.addEventListener("click", () => {
      r.velocitySensitive = !r.velocitySensitive;
      sw.className = "sw" + (r.velocitySensitive ? " on" : "");
    });
    out.push(el("div", { className: "twocol" }, [field("Chords", psel), field("Velocity → peak", sw)]));
  }

  return out;
}

// Floating shaping popover for the selected route — opened from a target's edit
// icon (not on cable click), anchored to that icon by an arrow tip.
function popover(): HTMLElement {
  const r = state.routes[state.sel]!;
  const tgt = tgtByName(r.target);
  const tip = el("div", { className: "poptip" });
  const rmx = el("button", { className: "popx", textContent: "✕", title: "Close" });
  rmx.addEventListener("click", closePopover);
  const head = el("div", { className: "pophead" }, [
    el("div", { className: "poproute" }, [
      el("span", { textContent: srcLabel(r.source) }),
      el("span", { className: "arrow", textContent: "  →  " }),
      el("span", { textContent: r.target }),
    ]),
    rmx,
  ]);
  return el("div", { className: "popover" }, [tip, head, ...shapingFields(r, tgt)]);
}

// Position the popover below the active target's edit icon, arrow tip aligned.
function positionPopover(pop: HTMLElement): void {
  requestAnimationFrame(() => {
    const r = state.routes[state.sel];
    const wrap = pop.parentElement as HTMLElement | null;
    if (!r || !wrap) return;
    const icon = wrap.querySelector(`[data-tgtedit="${r.target}"]`) as Element | null;
    if (!icon) return;
    const ir = icon.getBoundingClientRect();
    const wr = wrap.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    const iconCx = ir.left - wr.left + ir.width / 2;
    const left = Math.max(6, Math.min(iconCx - pw / 2, wr.width - pw - 6));
    let top = ir.bottom - wr.top + 10;
    // flip above the icon if it would overflow the bottom
    if (top + ph > wr.height && ir.top - wr.top - ph - 10 > 0) top = ir.top - wr.top - ph - 10;
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
    const tip = pop.querySelector(".poptip") as HTMLElement | null;
    if (tip) tip.style.left = `${Math.max(12, Math.min(iconCx - left, pw - 12))}px`;
    armPopoverDismiss(pop);
  });
}

let popDismiss: ((e: Event) => void) | null = null;
let popEsc: ((e: KeyboardEvent) => void) | null = null;
function armPopoverDismiss(pop: HTMLElement): void {
  teardownPopoverDismiss();
  popDismiss = (e: Event) => {
    const t = e.target as Node;
    if (pop.contains(t)) return;
    if (t instanceof Element && t.closest("[data-tgtedit]")) return; // let edit icons reassign
    closePopover();
  };
  // defer so the click that opened the popover doesn't immediately dismiss it
  setTimeout(() => {
    if (popDismiss) document.addEventListener("pointerdown", popDismiss, true);
  }, 0);
  popEsc = (e: KeyboardEvent) => {
    if (e.key === "Escape") closePopover();
  };
  document.addEventListener("keydown", popEsc);
}
function teardownPopoverDismiss(): void {
  if (popDismiss) document.removeEventListener("pointerdown", popDismiss, true);
  if (popEsc) document.removeEventListener("keydown", popEsc);
  popDismiss = null;
  popEsc = null;
}
function openPopoverForTarget(name: string): void {
  const idx =
    state.sel >= 0 && state.routes[state.sel]?.target === name
      ? state.sel
      : state.routes.findIndex((rr) => rr.target === name);
  if (idx < 0) return;
  state.sel = idx;
  state.armed = null;
  state.popover = true;
  render();
}
function closePopover(): void {
  teardownPopoverDismiss();
  state.popover = false;
  render();
}

function polyLabel(p: Polyphony): string {
  return p === "max" ? "Max — one envelope" : p === "sum" ? "Sum — stacked" : "Count — density";
}

function field(label: string, control: Node): HTMLElement {
  return el("div", { className: "field" }, [el("div", { className: "lbl", textContent: label }), control]);
}

// ---- patch targets tab: full-width patchbay + shaping + preview ------------
function rigSelect(): HTMLElement {
  const rigSel = el("select");
  rigSel.style.cssText = "font-size:11px;padding:4px 22px 4px 8px";
  for (const rg of ctx.rigs) rigSel.append(el("option", { value: rg.id, textContent: rg.name, selected: rg.id === state.rig }));
  rigSel.addEventListener("change", () => changeRig(rigSel.value));
  return rigSel;
}

function patchBody(): HTMLElement {
  const head = el("div", { className: "prevhead" }, [
    el("div", { className: "lbl", textContent: "Routing · tracks → animation targets" }),
    rigSelect(),
  ]);
  const routing = el("div", { className: "panel routing" }, [patchbay()]);

  const previewHead = el("div", { className: "prevhead" }, [
    el("div", { className: "lbl", textContent: "Driver preview" }),
    el("div", {
      className: "hint",
      textContent:
        state.sel >= 0 ? `${srcLabel(state.routes[state.sel]!.source)} → ${state.routes[state.sel]!.target}` : "",
    }),
  ]);
  const preview = el("div", { className: "panel preview" }, [previewSvg()]);

  const wrap = el("div", { className: "body single patchwrap" }, [head, routing, previewHead, preview]);
  if (state.popover && state.sel >= 0 && state.routes[state.sel]) {
    const pop = popover();
    wrap.append(pop);
    positionPopover(pop);
  }
  return wrap;
}

function patchbay(): SVGElement {
  // W matches the panel's rendered width (fixed-width dialog) so preserveAspectRatio
  // "none" maps ~1:1 — no horizontal stretch. Natural pixel height (rowH per row)
  // lets the .routing panel scroll instead of squishing rows.
  const W = 794, padTop = 22, rowH = 30;
  const sources = patchSources();
  const targets = state.targets;
  const H = padTop + 16 + Math.max(sources.length, targets.length) * rowH + 14;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none" }) as SVGSVGElement;
  svg.style.width = "100%";
  svg.style.height = `${H}px`;

  const srcX = 210, tgtX = W - 150;
  const srcY = (i: number) => padTop + 16 + i * rowH;
  const tgtY = (i: number) => padTop + 16 + i * rowH;

  // section labels
  svg.appendChild(text(18, 16, "SOURCES", "#5a6670", 10, "start"));
  svg.appendChild(text(W - 18, 16, "TARGETS · BLENDER", "#6e5a44", 10, "end"));

  // cables first (under jacks). Each cable carries its SOURCE track's color;
  // hover/selected emphasis (width, opacity, glow) is animated in CSS — see
  // ".routing svg .cable" in interface.html. The currentColor glow on a selected
  // cable comes from the inline `color` set to the same hex.
  state.routes.forEach((r, idx) => {
    const si = sources.findIndex((s) => s.id === r.source);
    const ti = targets.findIndex((t) => t.name === r.target);
    if (si < 0 || ti < 0) return;
    const x1 = srcX + 9, y1 = srcY(si), x2 = tgtX - 9, y2 = tgtY(ti);
    const mx = (x1 + x2) / 2;
    const cc = colorHex(sources[si]!.color) ?? "#46707f";
    const path = svgEl("path", {
      d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`,
      fill: "none",
      stroke: cc,
      "stroke-linecap": "round",
    });
    path.setAttribute("class", "cable" + (idx === state.sel ? " sel" : ""));
    (path as SVGElement).style.cssText = `cursor:pointer;color:${cc}`;
    const tt = svgEl("title", {});
    tt.textContent = `${srcLabel(r.source)} → ${r.target} — click the target ✎ to edit · double-click to remove`;
    path.appendChild(tt);
    path.addEventListener("click", () => {
      state.sel = idx; // cable click selects only — the popover opens from the edit icon
      state.armed = null;
      state.popover = false;
      render();
    });
    path.addEventListener("dblclick", () => {
      state.routes.splice(idx, 1);
      if (state.sel === idx) {
        state.sel = -1;
        state.popover = false;
      } else if (state.sel > idx) state.sel--;
      render();
    });
    svg.appendChild(path);
  });

  // source jacks — ring heads in the track color; drag to a target to wire.
  sources.forEach((s, i) => {
    const y = srcY(i);
    const armed = state.armed === s.id;
    const c = colorHex(s.color) ?? (s.kind === "synth" ? "#4fb89a" : "#46707f");
    const g = svgEl("g", {});
    g.setAttribute("data-src", s.id);
    (g as SVGElement).style.cursor = "grab";
    const circle = svgEl("circle", { cx: srcX, cy: y, r: armed ? 8 : 7, fill: armed ? c : "#0c1116", stroke: c, "stroke-width": armed ? 3 : 2.6 });
    circle.setAttribute("class", "jack srcjack");
    g.appendChild(circle);
    const t = text(srcX - 16, y + 3.5, s.shortLabel ?? s.label, armed ? "#f0a868" : "#cdd6dc", 11, "end");
    t.setAttribute("font-weight", "500"); // legible Inter (text() default), not mono
    g.appendChild(t);
    g.addEventListener("pointerdown", (ev) => beginDrag(svg, s.id, srcX + 9, y, ev as PointerEvent));
    svg.appendChild(g);
  });

  // target jacks — orange ring heads; drag back to a source to wire, or drop a
  // dragged cable here (the ring lights up on hover/drop).
  targets.forEach((t, i) => {
    const y = tgtY(i);
    const g = svgEl("g", {});
    g.setAttribute("data-target", t.name);
    (g as SVGElement).style.cursor = "grab";
    const circle = svgEl("circle", { cx: tgtX, cy: y, r: 7, fill: "#0c1116", stroke: "#f0a868", "stroke-width": 2.6 });
    circle.setAttribute("class", "jack tgtjack");
    g.appendChild(circle);
    const lbl = text(tgtX + 16, y + 3.5, t.name, "#e7cba0", 12, "start");
    g.appendChild(lbl);
    const sub = text(tgtX + 16, y + 16, `→ ${t.binding ?? "driver"} · ${t.combine}`, "#6b757c", 9.5, "start");
    g.appendChild(sub);
    g.addEventListener("pointerdown", (ev) => beginDragTarget(svg, t.name, tgtX - 9, y, ev as PointerEvent));
    // edit icon — opens the shaping popover for this target's route
    if (state.routes.some((rr) => rr.target === t.name)) {
      const ed = text(tgtX + 110, y + 4, "✎", "#b88a52", 14, "start");
      ed.setAttribute("data-tgtedit", t.name);
      (ed as SVGElement).style.cursor = "pointer";
      ed.addEventListener("pointerdown", (e) => e.stopPropagation());
      ed.addEventListener("click", (e) => {
        e.stopPropagation();
        openPopoverForTarget(t.name);
      });
      g.appendChild(ed);
    }
    svg.appendChild(g);
  });

  return svg;
}

// Highlight the jack under the pointer during a drag (the "drop here" cue).
let dropHL: Element | null = null;
function setDropTarget(group: Element | null): void {
  const c = group?.querySelector(".jack") ?? null;
  if (dropHL === c) return;
  dropHL?.classList.remove("drop");
  c?.classList.add("drop");
  dropHL = c;
}

// Map a client (screen) point into the patchbay SVG's user coordinate space.
function clientToSvg(svg: SVGSVGElement, cx: number, cy: number): { x: number; y: number } {
  const pt = svg.createSVGPoint();
  pt.x = cx;
  pt.y = cy;
  const m = svg.getScreenCTM();
  if (!m) return { x: 0, y: 0 };
  const p = pt.matrixTransform(m.inverse());
  return { x: p.x, y: p.y };
}

// Drag a patch cable from a source jack: a dashed cable follows the pointer;
// dropping on a target jack wires it, a click (no drag) just arms the source.
function beginDrag(svg: SVGSVGElement, sourceId: string, x0: number, y0: number, ev: PointerEvent): void {
  ev.preventDefault();
  state.armed = sourceId;
  let moved = false;
  const temp = svgEl("path", {
    d: "",
    fill: "none",
    stroke: "#f0a868",
    "stroke-width": 2,
    "stroke-dasharray": "5 4",
    "stroke-linecap": "round",
  });
  (temp as SVGElement).style.pointerEvents = "none";
  svg.appendChild(temp);

  const move = (e: PointerEvent) => {
    const p = clientToSvg(svg, e.clientX, e.clientY);
    if (Math.abs(p.x - x0) > 3 || Math.abs(p.y - y0) > 3) moved = true;
    const mx = (x0 + p.x) / 2;
    temp.setAttribute("d", `M ${x0} ${y0} C ${mx} ${y0}, ${mx} ${p.y}, ${p.x} ${p.y}`);
    setDropTarget(document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-target]") ?? null);
  };
  const up = (e: PointerEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    temp.remove();
    setDropTarget(null);
    const elt = document.elementFromPoint(e.clientX, e.clientY) as Element | null;
    const target = elt?.closest("[data-target]")?.getAttribute("data-target");
    const onSelf = elt?.closest("[data-src]")?.getAttribute("data-src") === sourceId;
    if (target) makeRoute(sourceId, target); // dropped on a target → wire it
    else if (!moved || onSelf) render(); // a click → leave it armed for click-to-connect
    else {
      state.armed = null; // dragged to nowhere → cancel
      render();
    }
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// Reverse of beginDrag: drag a cable from a target jack back to a source jack.
// Dropping on a source jack wires it; a click (no drag) keeps the old behavior
// (connect an armed source, or retarget the selected route).
function beginDragTarget(svg: SVGSVGElement, targetName: string, x0: number, y0: number, ev: PointerEvent): void {
  ev.preventDefault();
  let moved = false;
  const temp = svgEl("path", {
    d: "",
    fill: "none",
    stroke: "#f0a868",
    "stroke-width": 2,
    "stroke-dasharray": "5 4",
    "stroke-linecap": "round",
  });
  (temp as SVGElement).style.pointerEvents = "none";
  svg.appendChild(temp);

  const move = (e: PointerEvent) => {
    const p = clientToSvg(svg, e.clientX, e.clientY);
    if (Math.abs(p.x - x0) > 3 || Math.abs(p.y - y0) > 3) moved = true;
    const mx = (x0 + p.x) / 2;
    temp.setAttribute("d", `M ${x0} ${y0} C ${mx} ${y0}, ${mx} ${p.y}, ${p.x} ${p.y}`);
    setDropTarget(document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-src]") ?? null);
  };
  const up = (e: PointerEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    temp.remove();
    setDropTarget(null);
    const elt = document.elementFromPoint(e.clientX, e.clientY) as Element | null;
    const source = elt?.closest("[data-src]")?.getAttribute("data-src");
    if (source) makeRoute(source, targetName); // dropped on a source → wire it
    else if (!moved) connectTo(targetName); // a click → arm/retarget as before
    else render(); // dragged to nowhere → no-op
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function text(x: number, y: number, content: string, fill: string, size: number, anchor: string): SVGElement {
  const t = svgEl("text", { x, y, fill, "font-size": size, "text-anchor": anchor, "font-family": "Inter, sans-serif" });
  t.textContent = content;
  return t;
}

function previewSvg(): SVGElement {
  const W = 560, H = 150, pad = 14;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none" });
  const baseY = H - 24, topY = 18;
  // bar gridlines
  const bars = Math.max(1, Math.min(8, Math.round(ctx.windowBeats / (ctx.meta.beatsPerBar || 4))));
  for (let i = 0; i <= bars; i++) {
    const x = pad + (i / bars) * (W - 2 * pad);
    svg.appendChild(svgEl("line", { x1: x, y1: topY, x2: x, y2: baseY, stroke: "#1b2228", "stroke-width": 1 }));
  }
  svg.appendChild(svgEl("line", { x1: pad, y1: baseY, x2: W - pad, y2: baseY, stroke: "#2a333a", "stroke-width": 1 }));

  if (state.sel < 0 || !state.routes[state.sel]) {
    svg.appendChild(text(W / 2, H / 2, "select a route to preview its driver curve", "#3f4a52", 11, "middle"));
    return svg;
  }
  const r = state.routes[state.sel]!;
  const s = srcById(r.source);
  const onsets = s?.onsets ?? [];
  const span = ctx.windowBeats || 1;
  const start = onsets.length ? onsets[0]! : 0;
  const X = (b: number) => pad + Math.max(0, Math.min(1, (b - start) / span)) * (W - 2 * pad);
  const amp = baseY - topY;

  // Preview curve takes the selected channel's track color (matches its cable).
  const col = colorHex(s?.color) ?? "#cfe7f0";
  if (r.mode === "follow") {
    // stepped line across onsets
    const pts: string[] = [];
    onsets.forEach((b, i) => {
      const x = X(b);
      const v = 0.3 + 0.6 * ((i % 5) / 5);
      pts.push(`${x},${baseY - v * amp}`);
    });
    if (pts.length) svg.appendChild(svgEl("polyline", { points: pts.join(" "), fill: "none", stroke: col, "stroke-width": 2 }));
  } else {
    const decayPx = Math.min(120, (r.decay / Math.max(1, ctx.meta.beatsPerBar * 2)) * (W - 2 * pad) * 0.25 + 18);
    const path: string[] = [`M ${pad} ${baseY}`];
    for (const b of onsets) {
      const x = X(b);
      if (r.mode === "gate") {
        path.push(`L ${x} ${baseY} L ${x} ${topY + 6} L ${x + decayPx} ${topY + 6} L ${x + decayPx} ${baseY}`);
      } else {
        path.push(`L ${x} ${baseY} L ${x + 2} ${topY} L ${x + decayPx} ${baseY}`);
      }
    }
    path.push(`L ${W - pad} ${baseY}`);
    svg.appendChild(svgEl("path", { d: path.join(" "), fill: "none", stroke: col, "stroke-width": 2, "stroke-linejoin": "round" }));
  }
  return svg;
}

// ---- rig presets tab -------------------------------------------------------
function presetsBody(): HTMLElement {
  const body = el("div", { className: "body single" });
  body.append(el("div", { className: "lbl", textContent: "Rig preset" }));

  const grid = el("div", { className: "riggrid" });
  for (const rg of ctx.rigs) {
    const on = rg.id === state.rig;
    const card = el("div", { className: "rigcard" + (on ? " on" : "") }, [
      el("div", { className: "rignm", textContent: rg.name }),
      el("div", { className: "rigct", textContent: `${rg.targets.length} targets` }),
    ]);
    card.addEventListener("click", () => changeRig(rg.id));
    grid.append(card);
  }
  body.append(grid);

  body.append(el("div", { className: "lbl", textContent: "Targets in this rig" }));
  const tlist = el("div", { className: "srclist tracks" });
  for (const t of state.targets) {
    const dot = el("span", { className: "dot" });
    dot.style.cssText = "background:#f0a868";
    const head = el("div", { className: "tgtdefhead" }, [
      dot,
      el("span", { className: "nm", textContent: t.name }),
      el("span", { className: "tslot", textContent: `MusicCtrl["${t.slot}"]` }),
    ]);
    const sub = el("div", {
      className: "tgtdefsub",
      textContent: `→ ${t.binding ?? "driver"} · ${t.combine} · [${t.outputRange[0]}, ${t.outputRange[1]}]`,
    });
    tlist.append(el("div", { className: "tcont tgtdef" }, [head, sub]));
  }
  body.append(tlist);
  return body;
}

// ---- footer ----------------------------------------------------------------
function footer(): HTMLElement {
  const notes = state.routes.reduce((acc, r) => acc + (srcById(r.source)?.noteCount ?? 0), 0);
  const legend = el("div", { className: "legend" }, [
    el("div", { className: "armed" }, [el("span", { className: "led" }), el("span", { textContent: "AUTO-SYNC ARMED" })]),
    el("span", { textContent: "·" }),
    el("span", { textContent: `${state.routes.length} route(s) · ${notes} notes → ${ctx.defaultFilename}.json` }),
  ]);
  const cancel = el("button", { className: "btn", textContent: "Cancel" });
  cancel.addEventListener("click", () => postBack(null));
  const exp = el("button", { className: "btn primary", textContent: "Export →" });
  exp.addEventListener("click", doExport);
  return el("div", { className: "footer" }, [legend, el("div", { className: "btns" }, [cancel, exp])]);
}

// ---- interactions ----------------------------------------------------------
function toggleExpand(id: string): void {
  if (state.expanded.has(id)) state.expanded.delete(id);
  else state.expanded.add(id);
  render();
}

// Remove a source from the export (✕): hide it and drop its routes (including
// the lane routes of a removed track).
function removeSource(id: string): void {
  state.excluded.add(id);
  state.routes = state.routes.filter((r) => {
    if (r.source === id) return false;
    if (r.source.startsWith("split:")) {
      const tid = trackIdForSplit(r.source);
      if (tid && state.excluded.has(tid)) return false;
    }
    return true;
  });
  if (state.sel >= state.routes.length) state.sel = -1;
  render();
}

function armSource(id: string): void {
  // If a source row is clicked while a route on it is selected, keep selection;
  // otherwise arm it for connecting to a target.
  state.armed = state.armed === id ? null : id;
  // select the first existing route from this source, if any
  const idx = state.routes.findIndex((r) => r.source === id);
  state.sel = idx;
  render();
}

// Create (or re-select) a source→target route, then clear the armed source.
function makeRoute(source: string, target: string): void {
  const exists = state.routes.findIndex((r) => r.source === source && r.target === target);
  if (exists >= 0) state.sel = exists; // avoid a duplicate edge
  else {
    state.routes.push(normalize({ source, target }));
    state.sel = state.routes.length - 1;
  }
  state.armed = null;
  render();
}

function connectTo(target: string): void {
  if (state.armed) {
    makeRoute(state.armed, target);
    return;
  }
  // no source armed → if a route is selected, retarget it
  if (state.sel >= 0 && state.routes[state.sel]) {
    state.routes[state.sel]!.target = target;
    render();
  }
}

function changeRig(id: string): void {
  const rg = ctx.rigs.find((r) => r.id === id);
  if (!rg) return;
  state.rig = id;
  state.targets = rg.targets.map((t) => ({ ...t, outputRange: [t.outputRange[0], t.outputRange[1]] as [number, number] }));
  // drop routes whose target no longer exists
  const names = new Set(state.targets.map((t) => t.name));
  const before = state.routes.length;
  state.routes = state.routes.filter((r) => names.has(r.target));
  if (state.routes.length !== before) {
    state.warnings = [...state.warnings, `Switched rig to "${rg.name}" — ${before - state.routes.length} route(s) to removed targets were dropped.`];
  }
  state.sel = -1;
  render();
}

function doExport(): void {
  postBack({
    filename: ctx.defaultFilename,
    rig: state.rig,
    targets: state.targets,
    routes: state.routes,
  });
}

render();
