import { DfuSe, DFU_FILTER, isDfuFile, isIntelHex, parseDfuFile } from "./dfu.js";
import { betaNotice } from "./beta.js";

const REPO = "https://github.com/HamRadioDude/NanoVNA-DipStick";
const CONTRIB = `${REPO}/blob/main/CONTRIBUTING.md`;
const hasUsb = "usb" in navigator && window.isSecureContext;

const DEVICES = {
  h4: {
    name: "NanoVNA-H4", method: "dfu", flashSize: 0x40000, backupName: "h4-backup",
    manual: `${REPO}/blob/main/doc/DipStick-User-Manual.pdf`,
    mode: "From DipStick: Settings → Firmware update (press twice). From the stock firmware: CONFIG → EXPERT SETTINGS → DFU → RESET AND ENTER DFU. Or hold the jog button in while switching on.",
    notes: [
      ["note", "Never flash an H file onto an H4: the screen stays blank (flash the right file to fix it)."],
    ],
    retry: `<strong>Safe to retry:</strong> an interrupted install won't harm the H4. Update mode is built into the chip, so you can reconnect and run the install again, or try another computer.`,
    done: `Switch the H4 off and on. Check <strong>Settings → Generator chip</strong> matches your unit (most are MS5351; hardware 4.4_ZK is SWC5351), because updates can reset it. Then calibrate the ranges you use: Main menu → Calibrate.`,
  },
  h: {
    name: "NanoVNA-H", method: "dfu", flashSize: 0x20000, backupName: "h-backup",
    manual: `${REPO}/blob/main/doc/DipStick-Lite-User-Manual.pdf`,
    mode: "From DipStick Lite: Menu → Settings → Firmware (press twice). From the stock firmware: CONFIG → EXPERT SETTINGS → DFU. Or hold the jog button in while switching on.",
    notes: [
      ["note", "<strong>Two files: pick one.</strong> Standard keeps SD card support; Smith adds the Smith chart and drops SD support (the chip has no room for both). If your H has a card slot, take the card out for the Smith file. Swapping between them keeps your calibrations."],
      ["note", "Never flash the H4 file onto an H."],
    ],
    retry: `<strong>Do not switch the H off if an install is interrupted:</strong> leave the unit switched on, plug the cable back in and run the install again. Once erasing has started, switching a 2.8&Prime; H off means you'll have to open the case and bridge the BOOT0 pads to re-enter update mode.`,
    done: `Switch the H off and on. Calibrations already saved are kept. DipStick Lite uses slots 0 (HF ALL), 1 (VHF/UHF) and 2 (LoRa/33cm): calibrate each range you use before trusting a reading.`,
  },
  fv2: {
    name: "NanoVNA-F V2", method: "drive",
    manual: `${REPO}/blob/main/doc/DipStick-FV2-User-Manual.pdf`,
    notes: [
      ["warn", "<strong>Keep a copy of your stock firmware first.</strong> It's your way back. Units that ship with stock v0.6.6 may not work with SYSJOINT's older v0.6.5 file, so ask the seller for v0.6.6 if that's what yours shows."],
      ["note", `F V2 units use several LCD panels. Hold the middle key while switching on: the update screen's top line ends in <code>LCD:</code> plus six digits. <code>004000</code> and <code>008000</code> have been seen working; please report other IDs on GitHub.`],
    ],
    rev: {
      "fv2-revd": "This is the <strong>Rev.D</strong> build. The stock firmware's About screen shows the board on its Hardware line: use this file only if it says Rev.D.",
      "fv2-revc": "This is the <strong>Rev.C</strong> build (Rev.C boards have less RAM; the Rev.D file stops at <code>Running APP...</code> on them). Use it only if the stock firmware's About screen says Rev.C.",
      fv3: `This is the <strong>F V3</strong> build. Read the <a href="${REPO}/blob/main/NANOVNA_F_V2/README.md#nanovna-f-v3-experimental-build">V3 notes</a> before installing.`,
    },
  },
};

const CHANNEL = {
  stable: { group: "Stable", tag: "" },
  test: { group: "Test build: testers wanted", tag: " (test)" },
  experimental: { group: "Experimental: testers wanted", tag: " (experimental)" },
};

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function versionOf(e) {
  if (e.version) return e.version;
  let v = e.file.replace(/^[^_]+_/, "").replace(/\.(?:dfu|bin)$/i, "").replace(/^DipStick-/, "")
    .replace(/-smith/i, "").replace(/^Lite-/, "Lite ");
  return e.channel === "stable"
    ? v.replace(/-(?:test|t|rc)\d+$/i, "")
    : v.replace(/-(?:test|t)(\d+)$/i, " test $1").replace(/-rc(\d+)$/i, " RC$1");
}
function optionLabel(e, multiVariant) {
  const v = versionOf(e);
  return (multiVariant ? `${v} · ${e.variantLabel}` : v) + CHANNEL[e.channel].tag;
}

// ---- catalog --------------------------------------------------------------
let catalog = [];
const selected = {};

async function loadCatalog() {
  try {
    const r = await fetch("/firmware/manifest.json", { cache: "no-cache" });
    if (!r.ok) throw new Error(r.status);
    catalog = (await r.json()).firmware;
  } catch {
    $("#manifest-error").hidden = false;
    return;
  }
  for (const card of document.querySelectorAll(".device")) {
    const dev = card.dataset.device;
    const sel = $("select", card);
    const entries = catalog.filter((e) => e.device === dev);
    const multi = new Set(entries.map((e) => e.variant)).size > 1;
    for (const ch of ["stable", "test", "experimental"]) {
      const list = entries.filter((e) => e.channel === ch);
      if (!list.length) continue;
      const og = document.createElement("optgroup");
      og.label = CHANNEL[ch].group;
      for (const e of list) og.append(new Option(optionLabel(e, multi), catalog.indexOf(e)));
      sel.append(og);
    }
    if (!entries.length) { sel.append(new Option("No builds yet", "")); $(".install", card).disabled = true; }
    selected[dev] = sel.value === "" ? null : catalog[+sel.value];
    sel.addEventListener("change", () => { selected[dev] = catalog[+sel.value]; });
  }
}

// ---- dialog ------------------------------------------------------------------
const dlg = $("#flow");
let session = null; // active DFU session state

function notesHtml(dev, entry) {
  const notes = [...DEVICES[dev].notes];
  if (entry.channel !== "stable") {
    notes.unshift(["test", `<strong>${entry.channel === "test" ? "Test build" : "Experimental build"}.</strong> It may have bugs. After trying it, please report how it went: see <a href="${CONTRIB}">how to test and report</a>. The <a href="${esc(entry.releaseUrl)}">release notes</a> link to the version's test issue.`]);
  }
  return notes.map(([cls, html]) => `<p class="banner ${cls}">${html}</p>`).join("");
}

function metaHtml(entry) {
  const kb = (entry.size / 1024).toFixed(1);
  return `<code>${esc(entry.file)}</code> · ${kb} KB · ${new Date(entry.date).toLocaleDateString()}<br>
    <span class="sha" title="SHA-256">SHA-256 ${entry.sha256}</span><br>
    <a href="${esc(entry.releaseUrl)}">Release notes</a> · <a href="${esc(entry.sourceUrl)}">Source</a> · <a href="${esc(DEVICES[entry.device].manual)}">User manual</a>`;
}

function openFlow(dev) {
  const entry = selected[dev];
  if (!entry) return;
  const d = DEVICES[dev];
  $("#flow-title").textContent = `Install ${versionOf(entry)} on the ${d.name}`;
  $("#flow-meta").innerHTML = metaHtml(entry);
  const body = $("#flow-body");
  body.replaceChildren($(d.method === "dfu" ? "#tpl-dfu" : "#tpl-drive").content.cloneNode(true));
  $(".notes", body).innerHTML = notesHtml(dev, entry);
  $(".close-x", dlg).disabled = false;
  if (d.method === "dfu") setupDfu(dev, entry, body); else setupDrive(dev, entry, body);
  dlg.showModal();
}

dlg.addEventListener("close", async () => {
  if (session?.dfu) await session.dfu.close();
  session = null;
});
dlg.addEventListener("cancel", (ev) => { if (session?.busy) ev.preventDefault(); });

// Every way out (✕, the Close button after install, a click on the backdrop) is
// refused while a backup or flash is running.
function closeFlow() { if (!session?.busy) dlg.close(); }
dlg.addEventListener("click", (ev) => {
  if (ev.target.closest("[data-close]")) return closeFlow();
  if (ev.target !== dlg) return;
  // A click on the dialog element itself is either its padding or the backdrop.
  const r = dlg.getBoundingClientRect();
  const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
  if (!inside) closeFlow();
});

// ---- F V2: download as update.bin --------------------------------------------
function setupDrive(dev, entry, body) {
  $(".rev-text", body).innerHTML = DEVICES[dev].rev[entry.variant] ?? "";
  $(".dl", body).href = entry.path;
}

// ---- H / H4: WebUSB DFU ---------------------------------------------------------
function setupDfu(dev, entry, body) {
  const d = DEVICES[dev];
  const q = (s) => $(s, body);
  const btn = (a) => q(`[data-act="${a}"]`);
  const out = (o) => q(`[data-out="${o}"]`);
  const logEl = out("log");
  const s = session = { dfu: null, busy: false, backedUp: false, mismatch: false, custom: null };

  const log = (m) => { logEl.textContent += m + "\n"; logEl.scrollTop = logEl.scrollHeight; };
  const step = (name, cls) => q(`[data-step="${name}"]`).classList.add(cls);
  const fail = (where, err) => {
    out(where).textContent = err.message || String(err);
    out(where).className = "state err";
    log(`ERROR: ${err.message || err}`);
    q("details.log").open = true;
  };

  const isEntryDfu = entry.format === "dfu" || /\.dfu$/i.test(entry.file);
  const defaultFlashText = isEntryDfu
    ? `Writes <code>${esc(entry.file)}</code>. Only the pages each firmware part covers are erased; factory and DipStick calibrations in between and above are left alone. Installing usually takes under a minute, but on some computers (especially Windows 11 over USB-C) it can take several minutes: slow is not the same as stuck.`
    : `Writes <code>${esc(entry.file)}</code>. Only the space the firmware needs is erased; calibrations stored above it are left alone. Installing usually takes under a minute, but on some computers (especially Windows 11 over USB-C) it can take several minutes: slow is not the same as stuck.`;

  q(".mode-text").textContent = d.mode;
  q(".flash-text").innerHTML = defaultFlashText;
  q(".retry-text").innerHTML = d.retry;
  q(".done-text").innerHTML = d.done;
  q(".dl").href = entry.path;
  q(".dl").download = entry.file;
  q(".dl").textContent = isEntryDfu ? "Download the .dfu" : "Download the .bin";
  q(".cmds").textContent =
    `dfu-util -d 0483:df11 -a 0 -s 0x08000000:${d.flashSize} -U ${d.backupName}.bin\n` +
    (isEntryDfu
      ? `dfu-util -d 0483:df11 -a 0 -D ${entry.file}`
      : `dfu-util -d 0483:df11 -a 0 -s 0x08000000:leave -D ${entry.file}`);

  if (!hasUsb) {
    btn("connect").disabled = true;
    out("conn").textContent = "This browser has no WebUSB: use Chrome, Edge or Opera, or dfu-util below.";
    q("details.fallback").open = true;
  }

  const refresh = () => {
    const ready = !!s.dfu && !s.busy;
    btn("backup").disabled = !ready;
    btn("flash").disabled = !(ready && (s.backedUp || btn("skip").checked) && (!s.mismatch || btn("override").checked));
    btn("connect").disabled = s.busy || !hasUsb;
    $(".close-x", dlg).disabled = s.busy;
  };
  const busy = async (fn) => {
    s.busy = true; refresh();
    try { await fn(); } finally { s.busy = false; refresh(); }
  };

  btn("skip").addEventListener("change", refresh);
  btn("override").addEventListener("change", refresh);
  btn("file").addEventListener("change", async (ev) => {
    const f = ev.target.files[0];
    if (!f) {
      s.custom = null;
      q(".flash-text").innerHTML = defaultFlashText;
      return;
    }
    const data = new Uint8Array(await f.arrayBuffer());
    s.custom = { name: f.name, data };
    if (/\.dfu$/i.test(f.name) || isDfuFile(data)) {
      try {
        const parsed = parseDfuFile(data);
        const elems = parsed.targets.filter((t) => t.alt === 0).flatMap((t) => t.elements);
        const bytes = elems.reduce((sum, e) => sum + e.data.length, 0);
        q(".flash-text").innerHTML = `Writes your DfuSe file <code>${esc(f.name)}</code> (${elems.length} ${elems.length === 1 ? "part" : "parts"}, ${(bytes / 1024).toFixed(1)} KB); flash outside those parts is left alone.`;
      } catch (err) {
        q(".flash-text").innerHTML = `Selected <code>${esc(f.name)}</code>, but it does not look like a valid DfuSe file (${esc(err.message)}).`;
      }
    } else if (/\.hex$/i.test(f.name) || isIntelHex(data)) {
      q(".flash-text").innerHTML = `Selected <code>${esc(f.name)}</code>. Intel HEX (.hex) files are not supported here; pick a <code>.dfu</code> or <code>.bin</code> file instead.`;
    } else {
      q(".flash-text").innerHTML = `Writes your file <code>${esc(f.name)}</code> (${(data.length / 1024).toFixed(1)} KB) to the start of flash.`;
    }
  });

  btn("connect").addEventListener("click", () => busy(async () => {
    try {
      if (s.dfu) { await s.dfu.close(); s.dfu = null; }
      const usb = await navigator.usb.requestDevice({ filters: [DFU_FILTER] });
      s.dfu = new DfuSe(usb, log);
      const layout = await s.dfu.open();
      out("conn").textContent = `Connected: ${usb.productName || "STM32 bootloader"}, ${layout.size / 1024} KB flash`;
      out("conn").className = "state ok";
      step("mode", "done"); step("connect", "done");
      s.mismatch = layout.size !== d.flashSize;
      q(".mismatch").hidden = !s.mismatch;
      if (s.mismatch) {
        const other = Object.values(DEVICES).find((x) => x.flashSize === layout.size);
        q(".mismatch-text").innerHTML = `This unit reports <strong>${layout.size / 1024} KB</strong> of flash; a ${d.name} usually reports ${d.flashSize / 1024} KB.` +
          (other ? ` That size matches a <strong>${other.name}</strong>. Check that you picked the right device before going on.` : "");
      }
    } catch (e) {
      if (e.name === "NotFoundError") { out("conn").textContent = "No device chosen."; return; }
      s.dfu = null;
      fail("conn", e.name === "SecurityError" || /access/i.test(e.message)
        ? new Error(`${e.message}. See "Unit not in the list?" below for driver/permission setup.`) : e);
    }
  }));

  btn("backup").addEventListener("click", () => busy(async () => {
    try {
      const size = Math.min(d.flashSize, s.dfu.layout.size);
      const bar = q('[data-step="backup"] .state');
      log(`Reading ${size / 1024} KB backup`);
      const data = await s.dfu.read(size, undefined, (n, t) => { bar.textContent = `Reading… ${Math.round(100 * n / t)}%`; });
      const name = `${d.backupName}-${new Date().toISOString().slice(0, 10)}.bin`;
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob([data])), download: name });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      s.backedUp = true;
      out("backup").textContent = `Saved ${name}. Keep it safe.`;
      out("backup").className = "state ok";
      step("backup", "done");
      log(`Backup saved as ${name}`);
    } catch (e) { fail("backup", e); }
  }));

  btn("flash").addEventListener("click", () => busy(async () => {
    const bar = q('[data-step="flash"] progress');
    try {
      let data, label;
      if (s.custom) { data = s.custom.data; label = s.custom.name; }
      else {
        label = entry.file;
        out("flash").textContent = "Downloading firmware…";
        const r = await fetch(entry.path);
        if (!r.ok) throw new Error(`Download failed (${r.status})`);
        data = new Uint8Array(await r.arrayBuffer());
        const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
          (b) => b.toString(16).padStart(2, "0")).join("");
        if (hash !== entry.sha256) throw new Error("Downloaded file's SHA-256 doesn't match the release. Not flashing.");
        log(`Firmware ${label}: SHA-256 OK`);
      }
      if (/\.hex$/i.test(label) || isIntelHex(data)) {
        throw new Error("Intel HEX (.hex) files are not supported here; pick a .dfu or .bin file instead.");
      }
      const useDfu = /\.dfu$/i.test(label) || isDfuFile(data);
      if (!confirm(`Install ${label} on this ${d.name}?\n\nDon't unplug the unit until it finishes.`)) { out("flash").textContent = ""; return; }
      const phases = { erase: "Erasing", write: "Writing", verify: "Verifying" };
      const hint = q('[data-step="flash"] details.help');
      let lastTick = Date.now(), hinted = false;
      const watchdog = setInterval(() => {
        if (hinted || Date.now() - lastTick < 20000) return;
        hinted = true;
        hint.open = true;
        hint.classList.add("attn");
        log("No progress for 20 seconds. Slow is not the same as stuck: see the help under the progress bar.");
      }, 2000);
      const onProgress = (n, t, ph, detail) => {
        lastTick = Date.now();
        bar.value = n / t;
        const page = ph === "erase" && detail ? ` (page ${detail.done} of ${detail.total})` : "";
        out("flash").textContent = `${phases[ph]}${page}… ${Math.round(100 * n / t)}%`;
      };
      try {
        if (useDfu) await s.dfu.writeDfu(data, onProgress);
        else await s.dfu.write(data, undefined, onProgress);
      } finally { clearInterval(watchdog); }
      log("Starting the new firmware");
      try { await s.dfu.leave(); }
      catch (e) { log(`Leave: ${e.message}. The firmware is written and verified; switch the unit off and on if it doesn't start.`); }
      await s.dfu.close();
      s.dfu = null;
      hint.open = false;
      hint.classList.remove("attn");
      out("flash").textContent = "Installed and verified.";
      out("flash").className = "state ok";
      step("flash", "done"); step("done", "done");
      out("close").hidden = false;
      q('[data-step="done"]').scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (e) { fail("flash", e); }
  }));
  refresh();
}

// ---- wiring --------------------------------------------------------------------
if (!hasUsb) $("#nousb").hidden = false;
for (const card of document.querySelectorAll(".device")) {
  const dev = card.dataset.device;
  card.addEventListener("click", (ev) => {
    if (ev.target.closest("select, label, a")) return;
    openFlow(dev);
  });
}
// A deep link (#install-h4) opens its install steps after the beta notice is dismissed.
Promise.all([loadCatalog(), betaNotice()]).then(() => {
  const m = /^#install-(h4|h|fv2)$/.exec(location.hash);
  if (m) openFlow(m[1]);
});
