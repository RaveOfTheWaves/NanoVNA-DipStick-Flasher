// Exercise src/dfu.js (raw .bin and multi-segment DfuSe .dfu) against a simulated STM32 DfuSe
// bootloader, plus verify release classification and synced manifest integrity.
// Usage: node scripts/test-dfu.mjs [firmware.bin|firmware.dfu]
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { DfuSe, parseMemoryLayout, parseDfuFile, dfuCrc32, isDfuFile, isIntelHex } from "../src/dfu.js";
import { selectReleases, deriveVersion, findUnmappedReleases } from "./sync-releases.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ST = { dfuIDLE: 2, dnSYNC: 3, dnBUSY: 4, dnIDLE: 5, manifest: 7, upIDLE: 9, error: 10 };

// H4 STM32F303 two-part layout boundaries (NANOVNA_STM32_F303/STM32F303xC.ld).
const FLASH_BASE = 0x08000000;
const STOCK_CAL_START = 0x08023800; // Stock firmware calibration slot 0 (18 KB, NEVER WRITTEN)
const PART_B_START = 0x08028000;
const DT_SLOTS_START = 0x0802d800;  // DipStick's own calibration slots (74 KB)

class FakeDfuDevice {
  constructor({ pages = 128, pageSize = 2048, xfer = 2048, name, vendorId = 0x0483, productId = 0xdf11, fill } = {}) {
    this.flashStart = FLASH_BASE; this.pageSize = pageSize; this.xfer = xfer;
    this.vendorId = vendorId; this.productId = productId; this.productName = "STM32 BOOTLOADER";
    this.mem = new Uint8Array(pages * pageSize);
    for (let i = 0; i < this.mem.length; i++) this.mem[i] = fill ? fill(i) : ((i * 31 + 0x5a) & 0xff);
    this.name = name ?? `@Internal Flash  /0x08000000/${String(pages).padStart(3, "0")}*0002Kg`;
    this.state = ST.dfuIDLE; this.status = 0; this.ptr = this.flashStart;
    this.left = false; this.opened = false; this.configuration = null;
    this.erased = new Set();
    this.writtenRanges = [];
    this.corruptVerifyAt = null;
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
      return this.#ok(new Uint8Array([this.status, 1, 0, 0, this.state, 0]));
    }
    if (s.request === 2) { // UPLOAD
      assert.ok(this.state === ST.dfuIDLE || this.state === ST.upIDLE, `UPLOAD in state ${this.state}`);
      assert.ok(s.value >= 2, "UPLOAD block must be >= 2");
      const a = this.ptr + (s.value - 2) * this.xfer - this.flashStart;
      this.state = ST.upIDLE;
      const slice = this.mem.slice(a, Math.min(a + len, this.mem.length));
      if (this.corruptVerifyAt != null) {
        const rel = this.corruptVerifyAt - (this.flashStart + a);
        if (rel >= 0 && rel < slice.length) slice[rel] ^= 0xff;
      }
      return this.#ok(slice);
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
        if (o < 0 || o >= this.mem.length || o % this.pageSize) return this.#fail();
        this.mem.fill(0xff, o, o + this.pageSize); this.erased.add(o / this.pageSize);
      } else return this.#fail();
      return;
    }
    const o = this.ptr + (block - 2) * this.xfer - this.flashStart;
    this.writtenRanges.push([this.flashStart + o, this.flashStart + o + data.length]);
    for (let i = 0; i < data.length; i++) {
      if (this.mem[o + i] !== 0xff) return this.#fail(); // writing unerased flash
      this.mem[o + i] = data[i];
    }
  }
}

/** Build a valid ST DfuSe (.dfu) buffer in memory for synthetic tests. */
function buildDfu(elements, { vid = 0x0483, pid = 0xdf11, alt = 0, name = "ST..." } = {}) {
  const elemBytes = elements.reduce((s, e) => s + 8 + e.data.length, 0);
  const targetLen = 274 + elemBytes;
  const bodyLen = 11 + targetLen + 12; // prefix + target + suffix-without-CRC
  const out = new Uint8Array(bodyLen + 4);
  const dv = new DataView(out.buffer);
  const putAscii = (off, str) => { for (let i = 0; i < str.length; i++) out[off + i] = str.charCodeAt(i); };

  putAscii(0, "DfuSe");
  out[5] = 1;
  dv.setUint32(6, 11 + targetLen, true);
  out[10] = 1;

  putAscii(11, "Target");
  out[17] = alt;
  dv.setUint32(18, 1, true);
  putAscii(22, name);
  dv.setUint32(277, elemBytes, true);
  dv.setUint32(281, elements.length, true);

  let at = 285;
  for (const { address, data } of elements) {
    dv.setUint32(at, address, true);
    dv.setUint32(at + 4, data.length, true);
    out.set(data, at + 8);
    at += 8 + data.length;
  }

  dv.setUint16(at, 0, true);
  dv.setUint16(at + 2, pid, true);
  dv.setUint16(at + 4, vid, true);
  dv.setUint16(at + 6, 0x011a, true);
  putAscii(at + 8, "UFD");
  out[at + 11] = 16;
  dv.setUint32(at + 12, dfuCrc32(out.subarray(0, at + 12)), true);
  return out;
}

// ---- 1. Memory layout parsing ----------------------------------------------
assert.deepEqual(parseMemoryLayout("@Internal Flash  /0x08000000/064*0002Kg").size, 128 * 1024);
assert.equal(parseMemoryLayout("@Internal Flash /0x08000000/04*016Kg,01*064Kg,07*128Kg").size, 1024 * 1024);

// ---- 2. Optional CLI image smoke test (raw .bin or .dfu) -------------------
if (process.argv[2]) {
  const cliImage = new Uint8Array(await readFile(process.argv[2]));
  const dev = new FakeDfuDevice();
  const dfu = new DfuSe(dev, () => {});
  await dfu.open();
  if (/\.dfu$/i.test(process.argv[2]) || isDfuFile(cliImage)) await dfu.writeDfu(cliImage);
  else await dfu.write(cliImage);
  await dfu.leave();
  assert.ok(dev.left);
  console.log(`ok (CLI image): ${process.argv[2]} (${cliImage.length} bytes, ${dev.erased.size} pages erased)`);
}

// ---- 3. DfuSe parsing, CRC validation & negative cases ---------------------
{
  const segA = Uint8Array.from({ length: 5000 }, (_, i) => (i * 3) & 0xff);
  const segB = Uint8Array.from({ length: 3000 }, (_, i) => (i * 11 + 7) & 0xff);
  const dfuBuf = buildDfu([
    { address: FLASH_BASE, data: segA },
    { address: PART_B_START, data: segB },
  ]);
  assert.ok(isDfuFile(dfuBuf));
  assert.ok(!isIntelHex(dfuBuf));
  assert.ok(isIntelHex(new TextEncoder().encode(":020000040800F2\r\n")));

  const parsed = parseDfuFile(dfuBuf);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.bcdDFU, 0x011a);
  assert.equal(parsed.vid, 0x0483);
  assert.equal(parsed.pid, 0xdf11);
  assert.equal(parsed.targets.length, 1);
  assert.equal(parsed.targets[0].elements.length, 2);
  assert.equal(parsed.targets[0].elements[0].address, FLASH_BASE);
  assert.deepEqual(parsed.targets[0].elements[0].data, segA);
  assert.equal(parsed.targets[0].elements[1].address, PART_B_START);
  assert.deepEqual(parsed.targets[0].elements[1].data, segB);

  // Corrupted byte fails CRC check.
  const badCrc = dfuBuf.slice();
  badCrc[300] ^= 0x01;
  assert.throws(() => parseDfuFile(badCrc), /CRC check failed/);

  // Truncated file fails.
  assert.throws(() => parseDfuFile(dfuBuf.subarray(0, 20)), /too short/);

  // Wrong header signature fails.
  const badSig = dfuBuf.slice();
  badSig[0] = 0x58;
  assert.throws(() => parseDfuFile(badSig), /Not a DfuSe/);

  // Overlapping elements fail.
  const overlap = buildDfu([
    { address: FLASH_BASE, data: new Uint8Array(4096) },
    { address: FLASH_BASE + 2048, data: new Uint8Array(2048) },
  ]);
  assert.throws(() => parseDfuFile(overlap), /overlapping elements/);

  // Wrong VID/PID is rejected by writeDfu without erasing anything.
  const wrongPid = buildDfu([{ address: FLASH_BASE, data: segA }], { vid: 0x0483, pid: 0x1234 });
  const dev = new FakeDfuDevice();
  const dfu = new DfuSe(dev);
  await dfu.open();
  await assert.rejects(dfu.writeDfu(wrongPid), /USB product/);
  assert.equal(dev.erased.size, 0, "no pages erased on PID mismatch");
}

// ---- 4. Real DT-2.01 two-part H4 .dfu: zero overlap with 0x08023800 --------
const manifestPath = join(ROOT, "public", "firmware", "manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const h4Entry = manifest.firmware.find((e) => e.variant === "h4" && e.channel === "stable");
assert.ok(h4Entry, "manifest must contain an H4 stable entry");
assert.equal(h4Entry.format, "dfu", "H4 stable entry must be a .dfu");
const h4DfuBytes = new Uint8Array(await readFile(join(ROOT, "public", h4Entry.path)));

{
  const parsed = parseDfuFile(h4DfuBytes);
  const elems = parsed.targets.filter((t) => t.alt === 0).flatMap((t) => t.elements);
  assert.equal(elems.length, 2, "H4 DT-2.x .dfu must have exactly 2 parts (Part A + Part B)");
  const [partA, partB] = elems;
  assert.equal(partA.address, FLASH_BASE, "Part A starts at 0x08000000");
  assert.ok(partA.address + partA.data.length <= STOCK_CAL_START, "Part A ends before stock cal slot 0x08023800");
  assert.equal(partB.address, PART_B_START, "Part B starts at 0x08028000");
  assert.ok(partB.address + partB.data.length <= DT_SLOTS_START, "Part B ends before DipStick slots 0x0802D800");

  // Check Part B head & tail DT2B marks.
  const bDv = new DataView(partB.data.buffer, partB.data.byteOffset, partB.data.byteLength);
  assert.equal(bDv.getUint32(0, true), 0x42325444, "Part B head magic DT2B");
  assert.equal(bDv.getUint32(partB.data.length - 8, true), (~0x42325444) >>> 0, "Part B tail magic ~DT2B");

  // Flash onto a simulated 256 KB H4 pre-populated with unique bytes everywhere.
  const dev = new FakeDfuDevice({ pages: 128, pageSize: 2048 });
  const original = dev.mem.slice();
  const logs = [];
  const dfu = new DfuSe(dev, (m) => logs.push(m));
  const layout = await dfu.open();
  assert.equal(layout.size, 256 * 1024);

  // Full backup before flashing.
  const backup = await dfu.read(layout.size);
  assert.deepEqual(backup, original, "256 KB H4 backup equals flash");

  let lastPct = 0;
  const phasesSeen = new Set();
  await dfu.writeDfu(h4DfuBytes, (n, t, ph) => {
    const pct = n / t;
    assert.ok(pct >= lastPct, `progress must be monotonic (${pct} < ${lastPct})`);
    lastPct = pct;
    if (ph) phasesSeen.add(ph);
  });
  assert.equal(lastPct, 1);
  assert.deepEqual([...phasesSeen].sort(), ["erase", "verify", "write"]);

  // Exact page counts & zero overlap with stock calibration slot [0x08023800, 0x08028000).
  const pagesA = Math.ceil(partA.data.length / 2048);
  const pagesB = Math.ceil(partB.data.length / 2048);
  assert.equal(dev.erased.size, pagesA + pagesB, "only pages covered by Part A and Part B erased");

  const calStartPage = (STOCK_CAL_START - FLASH_BASE) / 2048; // page 71 (0x08023800)
  const partBStartPage = (PART_B_START - FLASH_BASE) / 2048;  // page 80 (0x08028000)
  const dtSlotsStartPage = (DT_SLOTS_START - FLASH_BASE) / 2048; // page 91 (0x0802D800)
  for (let p = pagesA; p < partBStartPage; p++) {
    assert.ok(!dev.erased.has(p), `gap/stock-cal page ${p} (0x${(FLASH_BASE + p * 2048).toString(16)}) must NOT be erased`);
  }
  for (let p = dtSlotsStartPage; p < 128; p++) {
    assert.ok(!dev.erased.has(p), `DipStick cal page ${p} must NOT be erased`);
  }
  for (const [lo, hi] of dev.writtenRanges) {
    assert.ok(hi <= STOCK_CAL_START || lo >= PART_B_START,
      `write [0x${lo.toString(16)}, 0x${hi.toString(16)}) overlapped stock cal slot 0x08023800–0x08028000`);
    assert.ok(hi <= DT_SLOTS_START,
      `write [0x${lo.toString(16)}, 0x${hi.toString(16)}) overlapped DipStick slots >= 0x0802D800`);
  }

  // Verify Part A and Part B bytes written accurately.
  assert.deepEqual(dev.mem.subarray(0, partA.data.length), partA.data, "Part A written byte-for-byte");
  assert.deepEqual(
    dev.mem.subarray(PART_B_START - FLASH_BASE, PART_B_START - FLASH_BASE + partB.data.length),
    partB.data,
    "Part B written byte-for-byte",
  );

  // Verify EVERY byte of stock calibration slot [0x08023800, 0x08028000) and DipStick slots [0x0802D800, 0x08040000) untouched.
  const stockCalOff = STOCK_CAL_START - FLASH_BASE;
  const partBOff = PART_B_START - FLASH_BASE;
  const dtSlotsOff = DT_SLOTS_START - FLASH_BASE;
  assert.deepEqual(dev.mem.subarray(stockCalOff, partBOff), original.subarray(stockCalOff, partBOff),
    "stock calibration slot 0x08023800–0x08027FFF untouched byte-for-byte");
  assert.deepEqual(dev.mem.subarray(dtSlotsOff), original.subarray(dtSlotsOff),
    "DipStick calibration slots 0x0802D800–0x0803FFFF untouched byte-for-byte");

  await dfu.leave();
  assert.ok(dev.left, "leave sent at 0x08000000");

  // Full 256 KB raw .bin backup restore brings flash back byte-for-byte (including calibrations).
  const dfuRestore = new DfuSe(dev, () => {});
  await dfuRestore.open();
  await dfuRestore.write(backup);
  assert.deepEqual(dev.mem, original, "full 256 KB .bin backup restore matches original flash byte-for-byte");
  await dfuRestore.leave();

  // Verify readback mismatch in Part B is caught!
  const devBad = new FakeDfuDevice({ pages: 128, pageSize: 2048 });
  devBad.corruptVerifyAt = PART_B_START + 16;
  const dfuBad = new DfuSe(devBad);
  await dfuBad.open();
  await assert.rejects(dfuBad.writeDfu(h4DfuBytes), /Verify failed at 0x8028010/);

  // Flashing H4 .dfu onto a 128 KB (2.8" H) unit is refused BEFORE erasing any page!
  const small = new FakeDfuDevice({ pages: 64, pageSize: 2048 });
  const dfuSmall = new DfuSe(small);
  await dfuSmall.open();
  await assert.rejects(dfuSmall.writeDfu(h4DfuBytes), /does not fit/);
  assert.equal(small.erased.size, 0, "refused H4 .dfu on 128 KB H without erasing any page");
}

// ---- 5. Raw .bin flashing on 128 KB 2.8" NanoVNA-H (DipStick Lite) ---------
{
  const hEntry = manifest.firmware.find((e) => e.variant === "h-std" && e.channel === "stable");
  assert.ok(hEntry, "manifest must contain an h-std stable entry");
  const image = new Uint8Array(await readFile(join(ROOT, "public", hEntry.path)));
  const dev = new FakeDfuDevice({ pages: 64, pageSize: 2048 });
  const original = dev.mem.slice();
  const dfu = new DfuSe(dev, () => {});
  const layout = await dfu.open();
  assert.equal(layout.size, 128 * 1024);

  await dfu.write(image);
  const pagesNeeded = Math.ceil(image.length / 2048);
  assert.equal(dev.erased.size, pagesNeeded, "only covered pages erased on H");
  assert.deepEqual(dev.mem.subarray(0, image.length), image, "Lite .bin written");
  assert.deepEqual(dev.mem.subarray(pagesNeeded * 2048), original.subarray(pagesNeeded * 2048), "pages above Lite image untouched");
  await dfu.leave();
  assert.ok(dev.left);

  // Oversized raw .bin is refused before erasing.
  const devSmall = new FakeDfuDevice({ pages: 64 });
  const d2 = new DfuSe(devSmall);
  await d2.open();
  await assert.rejects(d2.write(new Uint8Array(200 * 1024)), /does not fit/);
  assert.equal(devSmall.erased.size, 0);
}

// ---- 6. Release sync classification & version labeling ---------------------
{
  const mkRel = (tag_name, prerelease, published_at, assetNames) => ({
    tag_name, name: tag_name, prerelease, draft: false, published_at,
    html_url: `https://example.com/${tag_name}`,
    assets: assetNames.map((name) => ({ name, size: 100, browser_download_url: `https://example.com/${name}` })),
  });

  const sample = [
    // H4: DT-2.01 stable (.dfu), DT-2.01-debug3 (excluded), h4plus (excluded), legacy DT-1.17 (.bin)
    mkRel("DT-2.01", false, "2026-12-20T12:57:51Z", [
      "DipStick-H4-DT-2.01-Windows-kit.zip",
      "NanoVNA-H4_DipStick-DT-2.01.dfu",
      "NanoVNA-H4_DipStick-DT-2.01.hex",
    ]),
    mkRel("DT-2.01-debug3", true, "2026-12-21T09:41:18Z", ["NanoVNA-H4_DipStick-DT-2.01-debug3.dfu"]),
    mkRel("h4plus-2.01-test1", true, "2026-12-23T16:02:44Z", ["NanoVNA-H4_PLUS_DipStick-DT-2.01-test1.dfu"]),
    mkRel("DT-1.17", false, "2026-12-15T09:21:39Z", ["NanoVNA-H4_DT-1.17.bin"]),
    // F V2 Rev.D: full release whose asset filename keeps "-test8"
    mkRel("fv2-2.0", false, "2026-12-22T10:28:47Z", ["NanoVNA-FV2_DipStick-V2.0-test8.bin"]),
    mkRel("fv2-2.0-test8", true, "2026-12-21T10:59:29Z", ["NanoVNA-FV2_DipStick-V2.0-test8.bin"]),
    // F V2 Rev.C: full release keeping "-test3", PLUS newer "-t1" prerelease
    mkRel("fv2-revc-2.0", false, "2026-12-22T09:30:21Z", ["NanoVNA-FV2-RevC_DipStick-V2.0-test3.bin"]),
    mkRel("fv2-revc-2.1-test1", true, "2026-12-22T15:58:58Z", ["NanoVNA-FV2-RevC_DipStick-V2.1-t1.bin"]),
    // F V3: full release keeping "-test2"
    mkRel("fv3-2.0", false, "2026-12-21T16:49:45Z", ["NanoVNA-FV3_DipStick-V2.0-test2.bin"]),
    mkRel("fv3-2.0-test2", true, "2026-12-20T19:48:14Z", ["NanoVNA-FV3_DipStick-V2.0-test2.bin"]),
    // 2.8" H Lite: stable 0.18 + test 0.19-test1
    mkRel("lite-0.18", false, "2026-12-23T11:35:53Z", [
      "NanoVNA-H_DipStick-Lite-0.18.bin",
      "NanoVNA-H_DipStick-Lite-0.18-smith.bin",
    ]),
    mkRel("lite-0.19-test1", true, "2026-12-23T20:28:32Z", [
      "NanoVNA-H_DipStick-Lite-0.19-test1.bin",
      "NanoVNA-H_DipStick-Lite-0.19-test1-smith.bin",
    ]),
    // Known non-site model release (must not trigger unmapped warning)
    mkRel("deepvna-0.5-test6", true, "2026-12-24T10:27:17Z", ["DeepVNA-101_DipStick-V0.5-test6.bin"]),
  ];

  const picked = selectReleases(sample);
  const byKey = Object.fromEntries(picked.map((p) => [`${p.rule.variant}:${p.channel}`, p]));

  assert.equal(byKey["h4:stable"].rel.tag_name, "DT-2.01");
  assert.equal(byKey["h4:stable"].version, "DT-2.01");
  assert.equal(byKey["h4:stable"].asset.name, "NanoVNA-H4_DipStick-DT-2.01.dfu");
  assert.equal(byKey["h4:test"], undefined, "debug3 and h4plus must not be offered as H4 test builds");

  assert.equal(byKey["fv2-revd:stable"].rel.tag_name, "fv2-2.0");
  assert.equal(byKey["fv2-revd:stable"].version, "V2.0", "stable -test8 asset gets clean V2.0 label");
  assert.equal(byKey["fv2-revd:test"], undefined);

  assert.equal(byKey["fv2-revc:stable"].rel.tag_name, "fv2-revc-2.0");
  assert.equal(byKey["fv2-revc:stable"].version, "V2.0");
  assert.equal(byKey["fv2-revc:test"].rel.tag_name, "fv2-revc-2.1-test1");
  assert.equal(byKey["fv2-revc:test"].version, "V2.1 test 1");
  assert.equal(byKey["fv2-revc:test"].asset.name, "NanoVNA-FV2-RevC_DipStick-V2.1-t1.bin");

  assert.equal(byKey["fv3:stable"].rel.tag_name, "fv3-2.0");
  assert.equal(byKey["fv3:stable"].version, "V2.0");
  assert.equal(byKey["fv3:test"], undefined);

  assert.equal(byKey["h-std:stable"].version, "Lite 0.18");
  assert.equal(byKey["h-std:test"].version, "Lite 0.19 test 1");
  assert.equal(byKey["h-smith:stable"].version, "Lite 0.18");
  assert.equal(byKey["h-smith:test"].version, "Lite 0.19 test 1");

  // Prefer .dfu over .bin if a single H4 release ever contains both.
  const dual = selectReleases([
    mkRel("DT-2.02", false, "2026-12-24T00:00:00Z", [
      "NanoVNA-H4_DipStick-DT-2.02.bin",
      "NanoVNA-H4_DipStick-DT-2.02.dfu",
    ]),
  ]);
  assert.equal(dual.length, 1);
  assert.equal(dual[0].asset.name, "NanoVNA-H4_DipStick-DT-2.02.dfu");

  // Unmapped release detector ignores known other devices, catches new unmapped release!
  const now = Date.parse("2026-12-24T12:00:00Z");
  assert.deepEqual(findUnmappedReleases(sample, picked, { now }), []);
  const withMystery = [
    ...sample,
    mkRel("DT-3.0", false, "2026-12-24T11:00:00Z", ["NanoVNA-H4-v3.uf2"]),
  ];
  const unmapped = findUnmappedReleases(withMystery, picked, { now });
  assert.equal(unmapped.length, 1);
  assert.equal(unmapped[0].tag, "DT-3.0");

  assert.equal(deriveVersion({ tag_name: "fv2-2.0", prerelease: false }, "NanoVNA-FV2_DipStick-V2.0-test8.bin"), "V2.0");
  assert.equal(deriveVersion({ tag_name: "fv2-revc-2.1-test1", prerelease: true }, "NanoVNA-FV2-RevC_DipStick-V2.1-t1.bin"), "V2.1 test 1");
}

// ---- 7. Synced manifest.json on-disk integrity check -----------------------
for (const entry of manifest.firmware) {
  const buf = new Uint8Array(await readFile(join(ROOT, "public", entry.path)));
  assert.equal(buf.length, entry.size, `size mismatch for ${entry.file}`);
  const sha = createHash("sha256").update(buf).digest("hex");
  assert.equal(sha, entry.sha256, `SHA-256 mismatch for ${entry.file}`);
  if (entry.format === "dfu" || /\.dfu$/i.test(entry.file)) {
    const parsed = parseDfuFile(buf);
    const elems = parsed.targets.filter((t) => t.alt === 0).flatMap((t) => t.elements);
    assert.ok(elems.length >= 1, `${entry.file} has flash elements`);
    for (const el of elems) {
      const firstPage = Math.floor(el.address / 2048) * 2048;
      const lastPageEnd = Math.ceil((el.address + el.data.length) / 2048) * 2048;
      assert.ok(lastPageEnd <= STOCK_CAL_START || firstPage >= PART_B_START,
        `${entry.file} would erase inside H4 stock calibration slot 0x08023800–0x08028000`);
    }
  }
}

console.log(`ok: DfuSe multi-segment (.dfu) + raw (.bin) + backup restore + release sync + ${manifest.firmware.length} manifest files verified`);
