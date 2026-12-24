import { betaNotice } from "./beta.js";

// Demo page: runs the released DipStick firmware (compiled from the firmware's own PC simulator,
// see scripts/build-demo.sh) in the browser, with the jog switch, touch screen and PORT 1 on the page.

// art: the device drawing; win: its screen window in the drawing's pixels; jog: where the
// jog wheel (keys on the F V2) sits, as a fraction of its height; port: where PORT 1's tag goes
const MODELS = {
  h4: { wasm: "/demo/dt-h4.wasm", name: "NanoVNA-H4", fw: "DipStick", size: "4″ · 320 × 480",
    art: "/img/nanovna-h4.webp", w: 392, h: 640, win: [49, 140, 281, 373], jog: .8, port: [.77, .005] },
  lite: { wasm: "/demo/dt-lite.wasm", name: "NanoVNA-H", fw: "DipStick Lite (Smith chart build)", size: "2.8″ · 240 × 320",
    art: "/img/nanovna-h.webp", w: 391, h: 640, win: [51, 150, 273, 361], jog: .8, port: [.77, .005] },
  fv2: { wasm: "/demo/dt-fv2.wasm", name: "NanoVNA-F V2", fw: "DipStick for the F V2", size: "4.3″ · 480 × 798",
    art: "/img/nanovna-fv2.webp", w: 443, h: 640, win: [54, 103, 280, 376], jog: .8, port: null },
};
const PART = { antenna: 0, open: 1, short: 2, load: 3, nothing: 4, coax: 5 };
const PART_LABEL = ["ANT", "OPEN", "SHORT", "LOAD", "—", "COAX"];

// What each screen is for, keyed by the firmware's own screen names (from versions.json)
const NOTES = {
  MENU: ["Main menu", "Turn the jog (or ↑ ↓) to move, push it (Enter) to open. Or tap a row."],
  CHECK: ["Antenna Check", "Big SWR at your target, a rating, best SWR and the 2:1 width. The hint says how much to lengthen or shorten. Try the trim slider."],
  MULTI: ["Multi-band Scan", "Sweeps every band in a group and shows where the antenna is usable."],
  GROUPS: ["Band groups", "Pick a group, then a band. HF → 20m matches the demo antenna."],
  BANDS: ["Bands", "Pick the band you're working on. The demo antenna is cut for 20m (14 MHz)."],
  CAL_SETUP: ["Calibrate", "Pick the range to calibrate. Each range is saved on its own."],
  CAL_STEP: ["Calibration step", "Fit the part the screen asks for: set PORT 1 to OPEN, SHORT or LOAD on the bench, then push. Fit the wrong one and it tells you."],
  CAL_DONE: ["Calibrated", "Saved. Put the antenna back on PORT 1 before you measure it."],
  SETTINGS: ["Settings", "Theme, orientation, brightness, the 75 Ω reference and more."],
  ABOUT: ["About", "Version and credits."],
  SAVED: ["Saved results", "Results you saved from Antenna Check, with the SWR and frequency."],
  TUNE: ["Tune Mode", "One frequency, measured live: for adjusting a tuner or a matching network."],
  KEYPAD: ["Keypad", "Type a frequency. Tap the keys on the screen."],
  CHART: ["Chart", "SWR across the band with a marker. The jog moves the marker; push for the next chart."],
  CABLE: ["Cable Check", "Coax length, loss and faults. Set PORT 1 to the coax on the bench, with its far end open or shorted."],
  HELP: ["Help", "Every screen has a help page behind its ? key."],
  CABLE_TBL: ["Coax types", "Pick the coax so the length uses the right velocity factor."],
  COAXT: ["Coax Test", "Measure a cable open, then shorted, to work out its impedance (Z0)."],
  COAX: ["Coax Test", "Measure a cable open, then shorted, to work out its impedance (Z0)."],
  ADV: ["Advanced", "Smith and R + jX charts and Coax Test, for when you want more than SWR."],
  HF: ["HF overview", "SWR across every HF band at once."],
  SMITH: ["Smith chart", "Impedance across the sweep."],
  CUSTOM: ["Custom range", "Enter any start and stop frequency outside the preset bands."],
  FILTER: ["Filter Check", "Measure passband loss and rejection through a filter between PORT 1 and PORT 2."],
  CHOKE: ["Choke Check", "Measure common-mode choking impedance in dB across amateur bands."],
  PC: ["PC mode", "A program on the computer is controlling the unit over USB."],
};

const TASKS = [
  ["check", "Check the antenna: Antenna Check → HF → 20m"],
  ["trim", "Trim it with the slider until it reads GOOD"],
  ["cal", "Calibrate: fit OPEN, SHORT and LOAD when asked"],
  ["cable", "Put the coax on PORT 1 and run Cable Check"],
  ["chart", "Open an SWR chart and move the marker"],
];

const $ = (s, el = document) => el.querySelector(s);
const canvas = $("#lcd"), ctx = canvas.getContext("2d");
const state = { model: "h4", ex: null, img: null, views: [], part: PART.antenna, done: new Set(), timer: 0 };
let versions = {};

async function load(model) {
  clearInterval(state.timer);
  state.model = model; state.ex = null; state.part = PART.antenna;
  document.body.dataset.model = model;
  history.replaceState(null, "", model === "h4" ? location.pathname : "#" + model);
  const m = MODELS[model], v = versions[model] || {};
  const unit = $(".sim-unit"), [wx, wy, ww, wh] = m.win, pct = (a, b) => `${(100 * a / b).toFixed(3)}%`;
  $("#unit-art").src = m.art; $("#unit-art").width = m.w; $("#unit-art").height = m.h;
  unit.style.cssText = `--ar:${m.w}/${m.h};--wx:${pct(wx, m.w)};--wy:${pct(wy, m.h)};--ww:${pct(ww, m.w)};--wh:${pct(wh, m.h)};--jog:${m.jog * 100}%;` +
    (m.port ? `--px:${m.port[0] * 100}%;--py:${m.port[1] * 100}%` : "");
  unit.classList.toggle("port-unmarked", !m.port);
  $("#sim-status").textContent = "Starting…";
  const bytes = await (await fetch(`${m.wasm}?v=${encodeURIComponent([v.tag, v.build].filter(Boolean).join("-"))}`)).arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const ex = instance.exports;
  ex._initialize();
  ex.demo_init();
  state.ex = ex; state.views = v.views || [];
  canvas.width = ex.demo_width(); canvas.height = ex.demo_height();
  state.img = ctx.createImageData(canvas.width, canvas.height);
  applyBench();
  draw();
  for (const b of document.querySelectorAll("[data-model-pick]")) b.setAttribute("aria-pressed", b.dataset.modelPick === model);
  $("#sim-status").textContent = `${m.fw} ${v.tag || ""} · ${m.name} · ${m.size}`;
  state.timer = setInterval(() => { if (!document.hidden && state.ex) { state.ex.demo_tick(); draw(); } }, 300);
}

function draw() {
  const ex = state.ex; if (!ex) return;
  const n = canvas.width * canvas.height * 4;
  state.img.data.set(new Uint8Array(ex.memory.buffer, ex.demo_frame(), n));
  ctx.putImageData(state.img, 0, 0);
  const name = state.views[ex.demo_view()] || "";
  const note = NOTES[name];
  $("#note-title").textContent = note ? note[0] : "DipStick";
  $("#note-text").textContent = note ? note[1] : "";
  document.body.classList.toggle("wants-part", name === "CAL_STEP");
  if (name === "CHECK") tick("check");
  if (name === "CAL_DONE") tick("cal");
  if (name === "CABLE" && state.part === PART.coax) tick("cable");
  if (name === "CHART" && state.chartJog) tick("chart");
  state.view = name;
}

function act(fn) { if (!state.ex) return; fn(state.ex); draw(); }
const jog = d => { if (state.view === "CHART") state.chartJog = true; act(ex => ex.demo_jog(d)); };
const push = long => act(ex => long ? ex.demo_long_push() : ex.demo_push());

function tick(id) {
  if (state.done.has(id)) return;
  state.done.add(id);
  const li = $(`#tasks [data-task="${id}"]`); if (li) li.classList.add("done");
}

// Bench: what's on PORT 1, the antenna and the coax
function applyBench() {
  const ex = state.ex; if (!ex) return;
  const f = parseFloat($("#ant-f").value) || 14.05, trim = +$("#ant-trim").value, r = +$("#ant-r").value;
  ex.demo_antenna(f * 1e6 * (1 + trim / 100), r);
  ex.demo_cable(+$("#coax-len").value, $("#coax-end").value === "short" ? -1 : 1);
  ex.demo_attach(state.part);
  $("#ant-trim-out").textContent = `${trim > 0 ? "+" : ""}${trim.toFixed(1)} %  ·  ${(f * (1 + trim / 100)).toFixed(3)} MHz`;
  $("#ant-r-out").textContent = `${r} Ω`;
  $("#coax-len-out").textContent = `${(+$("#coax-len").value).toFixed(1)} m`;
  $("#port-tag").textContent = PART_LABEL[state.part];
  for (const b of document.querySelectorAll("[data-part]")) b.setAttribute("aria-pressed", PART[b.dataset.part] === state.part);
}

function init() {
  $("#tasks").innerHTML = TASKS.map(([id, t]) => `<li data-task="${id}">${t}</li>`).join("");

  for (const b of document.querySelectorAll("[data-model-pick]")) b.addEventListener("click", () => load(b.dataset.modelPick));
  for (const b of document.querySelectorAll("[data-part]")) b.addEventListener("click", () => { state.part = PART[b.dataset.part]; applyBench(); });
  for (const id of ["ant-f", "ant-r", "coax-len", "coax-end"]) $("#" + id).addEventListener("input", applyBench);
  $("#ant-trim").addEventListener("input", () => { applyBench(); if (state.view === "CHECK") tick("trim"); });
  $("#reset").addEventListener("click", () => load(state.model));

  // touch screen
  canvas.addEventListener("click", e => {
    const r = canvas.getBoundingClientRect();
    const x = Math.floor((e.clientX - r.left) * canvas.width / r.width), y = Math.floor((e.clientY - r.top) * canvas.height / r.height);
    act(ex => ex.demo_tap(x, y));
  });
  // jog: the wheel over the screen, the switch beside it, or the keyboard
  let wheelAt = 0;
  canvas.addEventListener("wheel", e => {
    e.preventDefault();
    const now = performance.now(); if (now - wheelAt < 90) return; wheelAt = now;
    jog(e.deltaY > 0 ? 1 : -1);
  }, { passive: false });
  for (const b of document.querySelectorAll("[data-jog]")) b.addEventListener("click", () => jog(+b.dataset.jog));
  const pushBtn = $("#jog-push");
  let downAt = 0;
  pushBtn.addEventListener("pointerdown", () => { downAt = performance.now(); });
  pushBtn.addEventListener("pointerup", () => { if (downAt) push(performance.now() - downAt > 600); downAt = 0; });
  pushBtn.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); push(e.shiftKey); } });

  let keyAt = 0;
  document.addEventListener("keydown", e => {
    if (e.target.closest("input, select, textarea, button, a")) return;
    if (e.key === "ArrowUp" || e.key === "ArrowLeft") { e.preventDefault(); jog(-1); }
    else if (e.key === "ArrowDown" || e.key === "ArrowRight") { e.preventDefault(); jog(1); }
    else if ((e.key === "Enter" || e.key === " ") && !e.repeat) { e.preventDefault(); keyAt = performance.now(); }
  });
  document.addEventListener("keyup", e => {
    if (!keyAt || (e.key !== "Enter" && e.key !== " ")) return;
    push(performance.now() - keyAt > 600); keyAt = 0;
  });

  fetch("/demo/versions.json").then(r => r.json()).catch(() => ({})).then(v => {
    versions = v;
    for (const [k, m] of Object.entries(versions)) {
      const el = $(`[data-model-pick="${k}"] small`); if (el) el.textContent = m.tag;
      const src = $(`#src-${k}`); if (src) { src.href = m.sourceUrl; src.textContent = m.tag; }
    }
    const want = MODELS[location.hash.slice(1)] ? location.hash.slice(1) : "h4";
    load(want).catch(err => { $("#sim-status").textContent = "The demo couldn't start in this browser."; console.error(err); });
  });
}

init();
betaNotice();
