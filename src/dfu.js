// Minimal DfuSe (ST's DFU 1.1a extension) client over WebUSB, modeled on dfu-util's behavior.
// Works with the STM32 system bootloader (0483:df11) used by the NanoVNA-H (F072) and H4 (F303).

const DNLOAD = 1, UPLOAD = 2, GETSTATUS = 3, CLRSTATUS = 4, ABORT = 6;
const S = { appIDLE: 0, dfuIDLE: 2, dnBUSY: 4, dnIDLE: 5, manifestSYNC: 6, manifest: 7, manifestWAIT: 8, upIDLE: 9, error: 10 };
const CMD_SET_ADDRESS = 0x21, CMD_ERASE = 0x41;

export const DFU_FILTER = { vendorId: 0x0483, productId: 0xdf11 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Standard IEEE 802.3 CRC-32 table used by USB DFU / ST DfuSe (UM0391).
// DfuSe stores the un-inverted register (same as ~zlib.crc32(data) & 0xffffffff).
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    t[i] = c >>> 0;
  }
  return t;
})();

/** Compute the USB DFU / DfuSe CRC-32 (initial 0xffffffff, no final XOR). */
export function dfuCrc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

function ascii(bytes, start, len) {
  let s = "";
  for (let i = 0; i < len; i++) {
    const b = bytes[start + i];
    if (b === 0) break;
    s += String.fromCharCode(b);
  }
  return s;
}

/** True if `bytes` begins with the 5-byte DfuSe file signature ("DfuSe"). */
export function isDfuFile(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= 5 &&
    bytes[0] === 0x44 && bytes[1] === 0x66 && bytes[2] === 0x75 && bytes[3] === 0x53 && bytes[4] === 0x65;
}

/** True if `bytes` looks like an Intel HEX (.hex) text file. */
export function isIntelHex(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 11 || bytes[0] !== 0x3a) return false;
  for (let i = 1; i < 11; i++) {
    const c = bytes[i];
    const hex = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
    if (!hex) return false;
  }
  return true;
}

/**
 * Parse and validate an ST DfuSe (.dfu) file (UM0391).
 * Checks signature, format version, suffix, length and CRC-32, then returns
 * `{ version, bcdDFU, vid, pid, bcdDevice, targets: [{ alt, name, elements: [{ address, data }] }] }`.
 */
export function parseDfuFile(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 27) throw new Error("File is too short to be a DfuSe (.dfu) file");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (!isDfuFile(bytes)) throw new Error("Not a DfuSe (.dfu) file (missing DfuSe header)");
  const version = bytes[5];
  if (version !== 1) throw new Error(`Unsupported DfuSe format version ${version}`);

  const suffixLen = bytes[bytes.length - 5];
  if (suffixLen !== 16 || bytes.length < 11 + suffixLen) {
    throw new Error(`Invalid DfuSe suffix length (${suffixLen})`);
  }
  const suf = bytes.length - suffixLen;
  if (ascii(bytes, suf + 8, 3) !== "UFD") throw new Error("Invalid DfuSe suffix signature");
  const bcdDFU = dv.getUint16(suf + 6, true);
  if (bcdDFU !== 0x011a) throw new Error(`Unsupported DFU suffix version 0x${bcdDFU.toString(16)}`);

  const storedCrc = dv.getUint32(bytes.length - 4, true);
  const calcCrc = dfuCrc32(bytes.subarray(0, bytes.length - 4));
  if (storedCrc !== calcCrc) {
    throw new Error(`DfuSe file CRC check failed (expected 0x${storedCrc.toString(16)}, got 0x${calcCrc.toString(16)})`);
  }

  const imageSize = dv.getUint32(6, true);
  if (imageSize !== suf) throw new Error(`DfuSe size mismatch (header ${imageSize}, actual ${suf})`);
  const numTargets = bytes[10];
  if (numTargets < 1) throw new Error("DfuSe file contains no targets");

  const bcdDevice = dv.getUint16(suf, true);
  const pid = dv.getUint16(suf + 2, true);
  const vid = dv.getUint16(suf + 4, true);

  let at = 11;
  const targets = [];
  for (let t = 0; t < numTargets; t++) {
    if (at + 274 > suf) throw new Error("DfuSe target prefix truncated");
    if (ascii(bytes, at, 6) !== "Target") throw new Error(`Damaged DfuSe target ${t}`);
    const alt = bytes[at + 6];
    const named = dv.getUint32(at + 7, true);
    const name = named ? ascii(bytes, at + 11, 255) : "";
    const targetSize = dv.getUint32(at + 266, true);
    const numElements = dv.getUint32(at + 270, true);
    at += 274;
    const targetEnd = at + targetSize;
    if (targetEnd > suf) throw new Error(`DfuSe target ${t} extends past end of file`);

    const elements = [];
    for (let e = 0; e < numElements; e++) {
      if (at + 8 > targetEnd) throw new Error(`DfuSe element ${e} header truncated`);
      const address = dv.getUint32(at, true);
      const size = dv.getUint32(at + 4, true);
      at += 8;
      if (at + size > targetEnd) throw new Error(`DfuSe element ${e} data truncated`);
      if (size > 0) elements.push({ address, data: bytes.subarray(at, at + size) });
      at += size;
    }
    if (at !== targetEnd) throw new Error(`DfuSe target ${t} size does not match its elements`);

    const byAddr = [...elements].sort((a, b) => a.address - b.address);
    for (let i = 1; i < byAddr.length; i++) {
      if (byAddr[i - 1].address + byAddr[i - 1].data.length > byAddr[i].address) {
        throw new Error(`DfuSe target ${t} has overlapping elements`);
      }
    }
    targets.push({ alt, name, elements });
  }
  if (at !== suf) throw new Error("DfuSe file has unexpected bytes before suffix");

  return { version, bcdDFU, vid, pid, bcdDevice, targets };
}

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
    return this.writeSegments([{ address: addr, data }], onProgress);
  }

  /**
   * Erase only the flash pages covered by `segments` (`[{ address, data }]`), write each
   * segment at its address, and verify every segment byte-for-byte. Flash between and above
   * segments (such as the stock calibration slot at 0x08023800 on the H4) is never touched.
   */
  async writeSegments(segments, onProgress = () => {}) {
    if (!segments || !segments.length) throw new Error("Firmware image has no segments");
    const sorted = [...segments].sort((a, b) => a.address - b.address);
    for (let i = 0; i < sorted.length; i++) {
      const { address, data } = sorted[i];
      if (!data || data.length === 0) throw new Error("Firmware image contains an empty segment");
      const end = address + data.length;
      if (address < this.layout.start || end > this.layout.end) {
        throw new Error(`Image (${data.length} bytes at 0x${address.toString(16)}) does not fit in flash (${this.layout.size} bytes)`);
      }
      if (i > 0 && sorted[i - 1].address + sorted[i - 1].data.length > address) {
        throw new Error("Firmware segments overlap");
      }
    }

    const pages = this.layout.sectors.filter((s) =>
      sorted.some((seg) => s.start < seg.address + seg.data.length && s.start + s.size > seg.address)
    );
    if (!pages.length) throw new Error("No flash pages matched firmware segments");
    if (pages.some((p) => !(p.flags & 2) || !(p.flags & 4))) throw new Error("Target area is not erasable/writable");

    const ranges = [];
    for (const p of pages) {
      const prev = ranges.at(-1);
      if (prev && prev.end === p.start) prev.end = p.start + p.size;
      else ranges.push({ start: p.start, end: p.start + p.size });
    }
    const rangeText = ranges.map((r) => `0x${r.start.toString(16)}–0x${(r.end - 1).toString(16)}`).join(", ");

    // Each erased page counts as ERASE_WEIGHT units so the bar moves during erase (it is
    // the slow, quiet phase); write and verify count one unit per byte.
    const ERASE_WEIGHT = 1024;
    const totalBytes = sorted.reduce((sum, seg) => sum + seg.data.length, 0);
    const total = pages.length * ERASE_WEIGHT + 2 * totalBytes;
    let progress = 0;
    const tick = (n, phase, detail) => { progress += n; onProgress(progress, total, phase, detail); };

    await this.#toIdle();
    this.log(`Erasing ${pages.length} pages (${rangeText}); the rest of flash is left as it is`);
    let erased = 0;
    for (const p of pages) {
      await this.#command(CMD_ERASE, p.start);
      erased++;
      tick(ERASE_WEIGHT, "erase", { done: erased, total: pages.length });
      if (erased % 10 === 0 && erased < pages.length) this.log(`Erased ${erased} of ${pages.length} pages`);
    }
    this.log(`Erase done (${pages.length} pages)`);

    for (let idx = 0; idx < sorted.length; idx++) {
      const { address, data } = sorted[idx];
      const partTag = sorted.length > 1 ? ` (part ${idx + 1} of ${sorted.length})` : "";
      this.log(`Writing ${data.length} bytes at 0x${address.toString(16)}${partTag}`);
      for (let off = 0; off < data.length; off += this.xfer) {
        const chunk = data.subarray(off, Math.min(off + this.xfer, data.length));
        await this.#command(CMD_SET_ADDRESS, address + off);
        await this.#out(DNLOAD, 2, chunk);
        await this.#waitDnload();
        tick(chunk.length, "write");
      }
    }

    this.log(sorted.length > 1 ? `Verifying ${sorted.length} parts` : "Verifying");
    for (let idx = 0; idx < sorted.length; idx++) {
      const { address, data } = sorted[idx];
      const back = await this.read(data.length, address, (n) => onProgress(progress + n, total, "verify"));
      for (let i = 0; i < data.length; i++) {
        if (back[i] !== data[i]) throw new Error(`Verify failed at 0x${(address + i).toString(16)}`);
      }
      progress += data.length;
      onProgress(progress, total, "verify");
    }
    onProgress(total, total, "verify");
    this.log("Verify OK");
  }

  /** Parse a DfuSe (.dfu) file, check VID/PID and CRC, then flash and verify all elements for this flash interface. */
  async writeDfu(dfuBytes, onProgress = () => {}) {
    const parsed = parseDfuFile(dfuBytes);
    const wild = (v) => v === 0x0000 || v === 0xffff;
    if (this.dev.vendorId != null && !wild(parsed.vid) && parsed.vid !== this.dev.vendorId) {
      throw new Error(`DfuSe file is for USB vendor 0x${parsed.vid.toString(16)}, not this device`);
    }
    if (this.dev.productId != null && !wild(parsed.pid) && parsed.pid !== this.dev.productId) {
      throw new Error(`DfuSe file is for USB product 0x${parsed.pid.toString(16)}, not this device`);
    }
    const elements = parsed.targets.filter((t) => t.alt === this.alt).flatMap((t) => t.elements);
    if (!elements.length) throw new Error(`DfuSe file has no elements for flash interface alt ${this.alt}`);
    const desc = elements.map((e) => `0x${e.address.toString(16)} (${e.data.length} B)`).join(", ");
    this.log(`DfuSe OK: ${elements.length} ${elements.length === 1 ? "part" : "parts"} — ${desc}`);
    await this.writeSegments(elements, onProgress);
    return { ...parsed, elements };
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
