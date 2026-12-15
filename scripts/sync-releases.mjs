// Mirror DipStick firmware from GitHub releases into public/firmware/ and write manifest.json.
// GitHub release downloads cannot be fetched cross-origin by a browser, so the site serves copies.
// Usage: node scripts/sync-releases.mjs   (set GITHUB_TOKEN to avoid the anonymous rate limit)
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "HamRadioDude/NanoVNA-DipStick";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "public", "firmware");

// device / variant classification by asset file name. First match wins.
const RULES = [
  { device: "h4", variant: "h4", label: "NanoVNA-H4", re: /^NanoVNA-H4_.*\.bin$/ },
  { device: "h", variant: "h-std", label: "Standard (SD card support)", re: /^NanoVNA-H_DipStick-Lite-[\d.]+(-test\d+)?\.bin$/ },
  { device: "h", variant: "h-smith", label: "Smith chart (no SD card)", re: /^NanoVNA-H_DipStick-Lite-[\d.]+(-test\d+)?-smith\.bin$/ },
  { device: "fv2", variant: "fv2-revd", label: "F V2 Rev.D", re: /^NanoVNA-FV2_DipStick-V[\d.]+\.bin$/ },
  { device: "fv2", variant: "fv2-revc", label: "F V2 Rev.C", re: /^NanoVNA-FV2-RevC_DipStick-V[\d.]+\.bin$/ },
  { device: "fv2", variant: "fv3", label: "F V3", re: /^NanoVNA-FV3_DipStick-V[\d.]+\.bin$/ },
];

const headers = { Accept: "application/vnd.github+json", "User-Agent": "dipstick-flasher-sync" };
if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

async function getReleases() {
  const all = [];
  for (let page = 1; ; page++) {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=100&page=${page}`, { headers });
    if (!r.ok) throw new Error(`GitHub API ${r.status}: ${await r.text()}`);
    const batch = await r.json();
    all.push(...batch);
    if (batch.length < 100) return all.filter((x) => !x.draft);
  }
}

const releases = await getReleases();
// candidates[variant] = [{release, asset}] newest first
const candidates = {};
for (const rel of releases) {
  for (const asset of rel.assets) {
    const rule = RULES.find((r) => r.re.test(asset.name));
    if (!rule) continue;
    (candidates[rule.variant] ??= []).push({ rule, rel, asset });
  }
}

const picked = [];
for (const rule of RULES) {
  const list = (candidates[rule.variant] ?? []).sort(
    (a, b) => new Date(b.rel.published_at) - new Date(a.rel.published_at));
  const stable = list.find((c) => !c.rel.prerelease);
  const test = list.find((c) => c.rel.prerelease &&
    (!stable || new Date(c.rel.published_at) > new Date(stable.rel.published_at)));
  if (stable) picked.push({ ...stable, channel: "stable" });
  // Without any stable release the newest build is "experimental" rather than a test of a coming release.
  if (test) picked.push({ ...test, channel: stable ? "test" : "experimental" });
}

// Fresh copy every run so withdrawn builds disappear.
for (const e of await readdir(OUT).catch(() => [])) {
  if (e !== "manifest.json") await rm(join(OUT, e), { recursive: true, force: true });
}

const firmware = [];
for (const { rule, rel, asset, channel } of picked) {
  const res = await fetch(asset.browser_download_url, { headers: { "User-Agent": headers["User-Agent"] } });
  if (!res.ok) throw new Error(`download ${asset.name}: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const sha256 = createHash("sha256").update(buf).digest("hex");
  if (asset.digest && asset.digest !== `sha256:${sha256}`) throw new Error(`digest mismatch for ${asset.name}`);
  if (buf.length !== asset.size) throw new Error(`size mismatch for ${asset.name}`);
  const dir = join(OUT, rel.tag_name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, asset.name), buf);
  firmware.push({
    device: rule.device, variant: rule.variant, variantLabel: rule.label, channel,
    tag: rel.tag_name, title: rel.name, date: rel.published_at,
    file: asset.name, path: `/firmware/${rel.tag_name}/${asset.name}`,
    size: buf.length, sha256, releaseUrl: rel.html_url,
    sourceUrl: `https://github.com/${REPO}/tree/${rel.tag_name}`,
  });
  console.log(`${channel.padEnd(12)} ${rule.variant.padEnd(9)} ${rel.tag_name.padEnd(16)} ${asset.name}`);
}

await mkdir(OUT, { recursive: true });
await writeFile(join(OUT, "manifest.json"),
  JSON.stringify({ repo: REPO, generated: new Date().toISOString(), firmware }, null, 2) + "\n");
console.log(`wrote ${firmware.length} entries to public/firmware/manifest.json`);
