// Export-dialog UI. Renders the per-track config form from the context the
// extension injects as window.__ABX_CTX__, and posts the chosen config back via
// Live's WebView bridge (close_and_send). Bundled to an IIFE and inlined into
// interface.html at build time (see build.ts). Plain DOM — no framework.

interface TrackCtx {
  index: number;
  name: string;
  type: "midi" | "audio";
  noteCount: number;
  channel: string;
  decay: number;
  include: boolean;
  color?: number;
}

interface Ctx {
  meta: { bpm: number; beatsPerBar: number; bars: string; durSec: number };
  warnings: string[];
  defaultFilename: string;
  tracks: TrackCtx[];
}

interface TrackResult {
  name: string;
  include: boolean;
  channel: string;
  decay: number;
}

const ctx: Ctx = (window as unknown as { __ABX_CTX__: Ctx }).__ABX_CTX__;

// --- Live WebView bridge (mac: webkit, win: chrome.webview) ----------------
function postBack(result: unknown): void {
  const msg = { method: "close_and_send", params: [JSON.stringify(result)] };
  const w = window as unknown as {
    webkit?: { messageHandlers?: { live?: { postMessage(m: unknown): void } } };
    chrome?: { webview?: { postMessage(m: unknown): void } };
  };
  if (w.webkit?.messageHandlers?.live) w.webkit.messageHandlers.live.postMessage(msg);
  else if (w.chrome?.webview) w.chrome.webview.postMessage(msg);
}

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

// Live packs color as 0xRRGGBB; render a small swatch when present.
function colorHex(c?: number): string | null {
  if (c === undefined) return null;
  return "#" + (c & 0xffffff).toString(16).padStart(6, "0");
}

function render(): void {
  const root = document.getElementById("root")!;
  root.append(
    el("h1", { textContent: "Export to Blender" }),
    el("div", {
      className: "sub",
      textContent: `${ctx.meta.bars} bars · ${ctx.meta.durSec.toFixed(1)}s · ${ctx.meta.bpm} BPM`,
    }),
  );

  // Output filename.
  const fname = el("input", { type: "text", className: "fname", value: ctx.defaultFilename });
  root.append(el("div", { className: "row" }, [el("label", { textContent: "File" }), fname, el("span", { textContent: ".json" })]));

  // Per-track rows. Keep input refs so we can read them back on Export.
  const rows: { track: TrackCtx; include: HTMLInputElement; channel: HTMLInputElement; decay: HTMLInputElement }[] = [];

  if (ctx.tracks.length === 0) {
    root.append(el("div", { className: "empty", textContent: "No MIDI tracks with notes in the selection." }));
  } else {
    const tbody = el("tbody");
    for (const t of ctx.tracks) {
      const include = el("input", { type: "checkbox", checked: t.include });
      const channel = el("input", { type: "text", className: "ch", value: t.channel });
      const decay = el("input", { type: "number", className: "decay", value: String(t.decay), min: "1", step: "1" });

      const tr = el("tr", { className: t.include ? "" : "off" });
      include.addEventListener("change", () => {
        tr.className = include.checked ? "" : "off";
      });

      const swatch = colorHex(t.color);
      const dot = el("span", { className: "dot" });
      if (swatch) dot.style.cssText = `background:${swatch}`;
      const nameCell = el("td", { className: "name" }, [
        ...(swatch ? [dot] : []),
        t.name,
      ]);

      tr.append(
        el("td", {}, [include]),
        nameCell,
        el("td", { className: "num", textContent: String(t.noteCount) }),
        el("td", {}, [channel]),
        el("td", { className: "num" }, [decay]),
      );
      tbody.append(tr);
      rows.push({ track: t, include, channel, decay });
    }

    const table = el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "" }),
          el("th", { textContent: "Track" }),
          el("th", { className: "num", textContent: "Notes" }),
          el("th", { textContent: "Channel" }),
          el("th", { className: "num", textContent: "Decay" }),
        ]),
      ]),
      tbody,
    ]);
    root.append(table);
  }

  if (ctx.warnings.length) {
    root.append(
      el("div", { className: "warn" }, [
        el("strong", { textContent: "Warnings" }),
        el(
          "ul",
          {},
          ctx.warnings.map((w) => el("li", { textContent: w })),
        ),
      ]),
    );
  }

  const cancel = el("button", { textContent: "Cancel" });
  cancel.addEventListener("click", () => postBack(null));
  const exportBtn = el("button", { className: "primary", textContent: "Export" });
  exportBtn.addEventListener("click", () => {
    const tracks: TrackResult[] = rows.map((r) => ({
      name: r.track.name,
      include: r.include.checked,
      channel: r.channel.value.trim(),
      decay: Math.max(1, Math.round(Number(r.decay.value) || r.track.decay)),
    }));
    postBack({ filename: fname.value.trim() || ctx.defaultFilename, tracks });
  });
  root.append(el("div", { className: "actions" }, [cancel, exportBtn]));
}

render();
