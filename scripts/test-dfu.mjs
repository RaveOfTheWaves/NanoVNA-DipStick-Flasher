// Exercise src/dfu.js against a simulated STM32 DfuSe bootloader (WebUSB-shaped object).
// Usage: node scripts/test-dfu.mjs [firmware.bin]
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { DfuSe, parseMemoryLayout } from "../src/dfu.js";

const ST = { dfuIDLE: 2, dnSYNC: 3, dnBUSY: 4, dnIDLE: 5, manifest: 7, upIDLE: 9, error: 10 };

class FakeDfuDevice {
  constructor({ pages = 128, pageSize = 2048, xfer = 2048, name } = {}) {
    this.flashStart = 0x08000000; this.pageSize = pageSize; this.xfer = xfer;
    this.mem = new Uint8Array(pages * pageSize).fill(0x5a); // "old firmware + calibration"
    this.name = name ?? `@Internal Flash  /0x08000000/${String(pages).padStart(3, "0")}*0002Kg`;
    this.state = ST.dfuIDLE; this.status = 0; this.ptr = this.flashStart;
    this.left = false; this.opened = false; this.configuration = null;
    this.erased = new Set();
  }
  async open() { this.opened = true; }
  async close() { this.opened = false; }
  async selectConfiguration() {
    this.configuration = { interfaces: [{ interfaceNumber: 0, alternates: [
      { alternateSetting: 0, interfaceClass: 0xfe, interfaceSubclass: 1, interfaceName: this.name },
      { alternateSetting: 1, interfaceClass: 0xfe, interfaceSubclass: 1, interfaceName: "@Option Bytes  /0x1FFFF800/01*016 e" },
    ] }] };
  }
  async claimInterface() {}
  async selectAlternateInterface() {}
  #ok(data) { return { status: "ok", data: data && new DataView(data.buffer, data.byteOffset, data.byteLength) }; }
  async controlTransferIn(s, len) {
    if (s.requestType === "standard") {
      // config descriptor: config(9) + interface(9) + DFU functional(9)
      const d = new Uint8Array([9, 2, 27, 0, 1, 1, 0, 0x80, 50, 9, 4, 0, 0, 0, 0xfe, 1, 2, 4,
        9, 0x21, 0x0b, 0xff, 0, this.xfer & 0xff, this.xfer >> 8, 0x1a, 0x01]);
      return this.#ok(d.subarray(0, len));
    }
    if (s.request === 3) { // GETSTATUS
      // STM32: DNLOAD-SYNC -> (execute) dnBUSY -> dnIDLE, or dfuERROR on failure
      if (this.state === ST.dnSYNC) { this.#execute(); }
      else if (this.state === ST.dnBUSY) { this.state = this.failed ? ST.error : ST.dnIDLE; }
      return this.#ok(new Uint8Array([this.status, 5, 0, 0, this.state, 0]));
    }
    if (s.request === 2) { // UPLOAD
      assert.ok(this.state === ST.dfuIDLE || this.state === ST.upIDLE, `UPLOAD in state ${this.state}`);
      assert.ok(s.value >= 2, "UPLOAD block must be >= 2");
      const a = this.ptr + (s.value - 2) * this.xfer - this.flashStart;
      this.state = ST.upIDLE;
      return this.#ok(this.mem.slice(a, Math.min(a + len, this.mem.length)));
    }
    throw new Error(`unexpected IN ${s.request}`);
  }
  async controlTransferOut(s, data) {
    const d = data ? new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength) : new Uint8Array(0);
    switch (s.request) {
      case 4: this.status = 0; this.failed = false; this.state = ST.dfuIDLE; break; // CLRSTATUS
      case 6: assert.notEqual(this.state, ST.error); this.state = ST.dfuIDLE; break; // ABORT
      case 1: // DNLOAD
        assert.ok(this.state === ST.dfuIDLE || this.state === ST.dnIDLE, `DNLOAD in state ${this.state}`);
        if (d.length === 0) { this.state = ST.manifest; this.left = this.ptr === this.flashStart; break; }
        this.job = { block: s.value, data: d.slice() }; this.state = ST.dnSYNC; break;
      default: throw new Error(`unexpected OUT ${s.request}`);
    }
    return { status: "ok", bytesWritten: d.length };
  }
  #fail() { this.status = 0x0a; this.failed = true; }
  #execute() {
    const { block, data } = this.job;
    this.state = ST.dnBUSY; this.failed = false;
    if (block === 0) {
      const addr = new DataView(data.buffer).getUint32(1, true);
      if (data[0] === 0x21) this.ptr = addr;
      else if (data[0] === 0x41) {
        const o = addr - this.flashStart;
        if (o % this.pageSize) return this.#fail();
        this.mem.fill(0xff, o, o + this.pageSize); this.erased.add(o / this.pageSize);
      } else return this.#fail();
      return;
    }
    const o = this.ptr + (block - 2) * this.xfer - this.flashStart;
    for (let i = 0; i < data.length; i++) {
      if (this.mem[o + i] !== 0xff) return this.#fail(); // writing unerased flash
      this.mem[o + i] = data[i];
    }
  }
}

assert.deepEqual(parseMemoryLayout("@Internal Flash  /0x08000000/064*0002Kg").size, 128 * 1024);
assert.equal(parseMemoryLayout("@Internal Flash /0x08000000/04*016Kg,01*064Kg,07*128Kg").size, 1024 * 1024);

const image = process.argv[2] ? new Uint8Array(await readFile(process.argv[2]))
  : Uint8Array.from({ length: 145388 }, (_, i) => (i * 7) & 0xff);

const dev = new FakeDfuDevice();
const original = dev.mem.slice();
const dfu = new DfuSe(dev, () => {});
const layout = await dfu.open();
assert.equal(layout.size, 256 * 1024);
assert.equal(dfu.xfer, 2048);

const backup = await dfu.read(layout.size);
assert.deepEqual(backup, original, "backup equals flash");

let lastPct = 0;
await dfu.write(image, undefined, (n, t) => { lastPct = n / t; });
assert.equal(lastPct, 1);
const pagesNeeded = Math.ceil(image.length / 2048);
assert.equal(dev.erased.size, pagesNeeded, "only covered pages erased");
assert.deepEqual(dev.mem.subarray(0, image.length), image, "image written");
assert.ok(dev.mem.subarray(pagesNeeded * 2048).every((b) => b === 0x5a), "pages above image untouched (calibration kept)");

await dfu.leave();
assert.ok(dev.left, "leave sent at start of flash");

// An image bigger than flash is refused.
const small = new FakeDfuDevice({ pages: 64 });
const d2 = new DfuSe(small); await d2.open();
await assert.rejects(d2.write(new Uint8Array(200 * 1024)), /does not fit/);

console.log(`ok: ${image.length}-byte image, ${pagesNeeded} pages erased, backup/verify/leave checked`);
