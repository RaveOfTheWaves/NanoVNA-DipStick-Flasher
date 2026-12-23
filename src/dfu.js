// Minimal DfuSe (ST's DFU 1.1a extension) client over WebUSB, modeled on dfu-util's behavior.
// Works with the STM32 system bootloader (0483:df11) used by the NanoVNA-H (F072) and H4 (F303).

const DNLOAD = 1, UPLOAD = 2, GETSTATUS = 3, CLRSTATUS = 4, ABORT = 6;
const S = { appIDLE: 0, dfuIDLE: 2, dnBUSY: 4, dnIDLE: 5, manifestSYNC: 6, manifest: 7, manifestWAIT: 8, upIDLE: 9, error: 10 };
const CMD_SET_ADDRESS = 0x21, CMD_ERASE = 0x41;

export const DFU_FILTER = { vendorId: 0x0483, productId: 0xdf11 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Parse a DfuSe memory string like "@Internal Flash  /0x08000000/064*0002Kg". */
export function parseMemoryLayout(desc) {
  const m = /^@([^/]*)\/\s*(0x[0-9a-fA-F]+)\s*\/(.*)$/.exec((desc || "").trim());
  if (!m) return null;
  let addr = parseInt(m[2], 16);
  const start = addr, sectors = [];
  for (const part of m[3].split(",")) {
    const s = /^\s*(\d+)\s*\*\s*(\d+)\s*([ KMB]?)\s*([a-g])/.exec(part);
    if (!s) continue;
    const mult = s[3] === "K" ? 1024 : s[3] === "M" ? 1048576 : 1;
    const count = parseInt(s[1], 10), size = parseInt(s[2], 10) * mult;
    const flags = s[4].charCodeAt(0) - 0x60; // a=1 ... g=7: bit0 readable, bit1 erasable, bit2 writable
    for (let i = 0; i < count; i++) { sectors.push({ start: addr, size, flags }); addr += size; }
  }
  return { name: m[1].trim(), start, end: addr, size: addr - start, sectors };
}

export class DfuSe {
  constructor(device, log = () => {}) {
    this.dev = device; this.log = log;
    this.intf = 0; this.alt = 0; this.xfer = 2048; this.layout = null;
  }

  async open() {
    const d = this.dev;
    if (!d.opened) await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    // Find the alt setting that describes internal flash (alt 0 on STM32 bootloaders).
    let altName = null;
    for (const i of d.configuration.interfaces) {
      for (const a of i.alternates) {
        if (a.interfaceClass === 0xfe && a.interfaceSubclass === 0x01 && /flash/i.test(a.interfaceName || "")) {
          this.intf = i.interfaceNumber; this.alt = a.alternateSetting; altName = a.interfaceName; break;
        }
      }
      if (altName) break;
    }
    const desc = await this.#readConfigDescriptor();
    if (!altName) altName = await this.#altNameFromDescriptor(desc);
    await d.claimInterface(this.intf);
    await d.selectAlternateInterface(this.intf, this.alt);
    const fd = this.#findFunctional(desc);
    if (fd) this.xfer = fd.transferSize;
    this.layout = parseMemoryLayout(altName);
    if (!this.layout) throw new Error(`Not a DfuSe flash interface (descriptor: ${altName ?? "none"})`);
    this.log(`DFU interface ${this.intf} alt ${this.alt}: ${altName}`);
    const hex = (n) => (n ?? 0).toString(16).padStart(4, "0");
    this.log(`USB device ${hex(d.vendorId)}:${hex(d.productId)}, bootloader version ${d.deviceVersionMajor ?? "?"}.${d.deviceVersionMinor ?? 0}${d.deviceVersionSubminor ?? 0}, product "${d.productName ?? "?"}"`);
    this.log(`Browser: ${globalThis.navigator?.userAgent ?? "unknown"}`);
    this.log(`Flash ${this.layout.size / 1024} KB at 0x${this.layout.start.toString(16)}, transfer size ${this.xfer}`);
    await this.#toIdle();
    return this.layout;
  }

  async close() { try { await this.dev.close(); } catch { /* already gone */ } }

  // ---- low-level -------------------------------------------------------
  #setup(request, value = 0) {
    return { requestType: "class", recipient: "interface", request, value, index: this.intf };
  }
  async #out(request, value, data) {
    const r = await this.dev.controlTransferOut(this.#setup(request, value), data);
    if (r.status !== "ok") throw new Error(`USB OUT request ${request} failed: ${r.status}`);
    return r;
  }
  async #in(request, value, length) {
    const r = await this.dev.controlTransferIn(this.#setup(request, value), length);
    if (r.status !== "ok") throw new Error(`USB IN request ${request} failed: ${r.status}`);
    return r.data;
  }
  async getStatus() {
    const v = await this.#in(GETSTATUS, 0, 6);
    return { status: v.getUint8(0), poll: v.getUint8(1) | (v.getUint8(2) << 8) | (v.getUint8(3) << 16), state: v.getUint8(4) };
  }
  async #toIdle() {
    let st = await this.getStatus();
    if (st.state === S.error) { await this.#out(CLRSTATUS, 0); st = await this.getStatus(); }
    if (st.state !== S.dfuIDLE) { await this.#out(ABORT, 0); st = await this.getStatus(); }
    if (st.state !== S.dfuIDLE) throw new Error(`Device not idle (state ${st.state}, status ${st.status})`);
  }
  /** Poll GETSTATUS until the download finished (dfuDNLOAD_IDLE) or failed. */
  async #waitDnload() {
    for (;;) {
      const st = await this.getStatus();
      if (st.status !== 0) {
        await this.#out(CLRSTATUS, 0).catch(() => {});
        throw new Error(`DFU error status ${st.status} (state ${st.state})`);
      }
      if (st.state === S.dnIDLE || st.state === S.dfuIDLE) return st;
      if (st.state === S.manifest || st.state === S.manifestSYNC || st.state === S.manifestWAIT) return st;
      await sleep(Math.max(st.poll, 1));
    }
  }
  async #command(cmd, addr) {
    const b = new Uint8Array(5);
    b[0] = cmd; new DataView(b.buffer).setUint32(1, addr, true);
    await this.#out(DNLOAD, 0, b);
    await this.#waitDnload();
  }

  // ---- descriptors -----------------------------------------------------
  async #readConfigDescriptor() {
    const get = async (len) => {
      const r = await this.dev.controlTransferIn(
        { requestType: "standard", recipient: "device", request: 6, value: 0x0200, index: 0 }, len);
      if (r.status !== "ok") throw new Error("Could not read configuration descriptor");
      return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
    };
    const head = await get(9);
    const total = head[2] | (head[3] << 8);
    return get(total);
  }
  #findFunctional(d) {
    for (let i = 0; i + 1 < d.length && d[i] > 0; i += d[i]) {
      if (d[i + 1] === 0x21 && d[i] >= 7) return { attributes: d[i + 2], transferSize: d[i + 5] | (d[i + 6] << 8) };
    }
    return null;
  }
  async #altNameFromDescriptor(d) {
    for (let i = 0; i + 1 < d.length && d[i] > 0; i += d[i]) {
      if (d[i + 1] === 0x04 && d[i + 2] === this.intf && d[i + 3] === this.alt && d[i + 8]) {
        const r = await this.dev.controlTransferIn(
          { requestType: "standard", recipient: "device", request: 6, value: 0x0300 | d[i + 8], index: 0x0409 }, 255);
        if (r.status !== "ok") return null;
        let s = "";
        for (let j = 2; j + 1 < r.data.byteLength; j += 2) s += String.fromCharCode(r.data.getUint16(j, true));
        return s;
      }
    }
    return null;
  }

  // ---- high-level ------------------------------------------------------
  /** Read `size` bytes from `addr` (defaults to start of flash). */
  async read(size, addr = this.layout.start, onProgress = () => {}) {
    await this.#toIdle();
    await this.#command(CMD_SET_ADDRESS, addr);
    await this.#toIdle(); // UPLOAD must start from dfuIDLE; the address pointer is kept
    const out = new Uint8Array(size);
    let done = 0, block = 2;
    while (done < size) {
      const want = Math.min(this.xfer, size - done);
      const v = await this.#in(UPLOAD, block++, this.xfer);
      const chunk = new Uint8Array(v.buffer, v.byteOffset, Math.min(v.byteLength, want));
      if (chunk.length === 0) throw new Error(`Read stopped early at ${done} bytes`);
      out.set(chunk, done); done += chunk.length;
      onProgress(done, size);
    }
    await this.#toIdle();
    return out;
  }

  /** Erase the pages that `data` covers, write it at `addr`, then read back and compare. */
  async write(data, addr = this.layout.start, onProgress = () => {}) {
    const end = addr + data.length;
    if (addr < this.layout.start || end > this.layout.end) {
      throw new Error(`Image (${data.length} bytes) does not fit in flash (${this.layout.size} bytes)`);
    }
    const pages = this.layout.sectors.filter((s) => s.start < end && s.start + s.size > addr);
    if (pages.some((p) => !(p.flags & 2) || !(p.flags & 4))) throw new Error("Target area is not erasable/writable");
    // Each erased page counts as ERASE_WEIGHT units so the bar moves during erase (it is
    // the slow, quiet phase); write and verify count one unit per byte.
    const ERASE_WEIGHT = 1024;
    const total = pages.length * ERASE_WEIGHT + 2 * data.length;
    let progress = 0;
    const tick = (n, phase, detail) => { progress += n; onProgress(progress, total, phase, detail); };

    await this.#toIdle();
    this.log(`Erasing ${pages.length} pages (0x${addr.toString(16)}–0x${(pages.at(-1).start + pages.at(-1).size - 1).toString(16)}); the rest of flash is left as it is`);
    let erased = 0;
    for (const p of pages) {
      await this.#command(CMD_ERASE, p.start);
      erased++;
      tick(ERASE_WEIGHT, "erase", { done: erased, total: pages.length });
      if (erased % 10 === 0 && erased < pages.length) this.log(`Erased ${erased} of ${pages.length} pages`);
    }
    this.log(`Erase done (${pages.length} pages)`);

    this.log(`Writing ${data.length} bytes`);
    for (let off = 0; off < data.length; off += this.xfer) {
      const chunk = data.subarray(off, Math.min(off + this.xfer, data.length));
      await this.#command(CMD_SET_ADDRESS, addr + off);
      await this.#out(DNLOAD, 2, chunk);
      await this.#waitDnload();
      tick(chunk.length, "write");
    }

    this.log("Verifying");
    const back = await this.read(data.length, addr, (n) => onProgress(progress + n, total, "verify"));
    for (let i = 0; i < data.length; i++) {
      if (back[i] !== data[i]) throw new Error(`Verify failed at 0x${(addr + i).toString(16)}`);
    }
    progress += data.length; onProgress(total, total, "verify");
    this.log("Verify OK");
  }

  /** Jump to the new firmware: set address to the start of flash and send an empty download (dfu-util ":leave"). */
  async leave(addr = this.layout.start) {
    await this.#toIdle();
    await this.#command(CMD_SET_ADDRESS, addr);
    await this.#out(DNLOAD, 2, new Uint8Array(0));
    try { await this.getStatus(); } catch { /* the device resets and drops off the bus */ }
    await this.close();
  }
}
