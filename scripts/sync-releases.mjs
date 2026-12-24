// Mirror DipStick firmware from GitHub releases into public/firmware/ and write manifest.json.
// GitHub release downloads cannot be fetched cross-origin by a browser, so the site serves copies.
// Usage: node scripts/sync-releases.mjs   (set GITHUB_TOKEN to avoid the anonymous rate limit)
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile, readdir } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "HamRadioDude/NanoVNA-DipStick";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "public", "firmware");

// Device / variant classification by asset file name. First match wins.
// Note: upstream promotes passing test builds to full releases byte-for-byte without renaming
// the asset file, so filenames may keep "-testN" / "-tN" even on stable releases.
// GitHub's `release.prerelease` boolean is the authoritative Stable vs Test classifier.
export const RULES = [
  // Regular NanoVNA-H4 only (excludes NanoVNA-H4_PLUS_* and -debugN single-issue builds).
  // From DT-2.0 onwards H4 ships as a two-part .dfu (no .bin); .bin kept for legacy tags.
  { device: "h4", variant: "h4", label: "NanoVNA-H4", re: /^NanoVNA-H4_(?:DipStick-)?DT-[\d.]+(?:-(?:test|t|rc)\d+)?\.(?:dfu|bin)$/i },
  { device: "h", variant: "h-std", label: "Standard (SD card support)", re: /^NanoVNA-H_DipStick-Lite-[\d.]+(?:-(?:test|t|rc)\d+)?\.bin$/i },
  { device: "h", variant: "h-smith", label: "Smith chart (no SD card)", re: /^NanoVNA-H_DipStick-Lite-[\d.]+(?:(?:-(?:test|t|rc)\d+)?-smith|-smith(?:-(?:test|t|rc)\d+)?)\.bin$/i },
  { device: "fv2", variant: "fv2-revd", label: "F V2 Rev.D", re: /^NanoVNA-FV2_DipStick-V?[\d.]+(?:-(?:test|t|rc)\d+)?\.bin$/i },
  { device: "fv2", variant: "fv2-revc", label: "F V2 Rev.C", re: /^NanoVNA-FV2-RevC_DipStick-V?[\d.]+(?:-(?:test|t|rc)\d+)?\.bin$/i },
  { device: "fv2", variant: "fv3", label: "F V3", re: /^NanoVNA-FV3_DipStick-V?[\d.]+(?:-(?:test|t|rc)\d+)?\.bin$/i },
];

// Single-issue debug builds and hardware probe utilities are not offered on the main installer.
const DIAGNOSTIC_TAG_RE = /(?:^|[-_])(debug\d*|d\d+|hwcheck|lcdtest|probe|start-test|check)(?:[-_]|$)/i;

// Tags belonging to other hardware models or non-firmware releases not yet hosted on the site.
const OTHER_RELEASE_TAG_RE = /^(?:h4plus|litevna64|saa2n|deepvna|f-|third-party-sources)/i;

export function isDiagnosticRelease(rel) {
  return DIAGNOSTIC_TAG_RE.test(rel.tag_name || "");
}

export function classifyAsset(assetName) {
  return RULES.find((r) => r.re.test(assetName)) ?? null;
}

/**
 * Derive a clean user-facing version label from the GitHub release tag and prerelease flag.
 * Full releases (prerelease === false) never show "-testN" even if the byte-identical asset keeps it.
 */
export function deriveVersion(rel, assetName = "") {
  const tag = (rel.tag_name || "").trim();
  const formatTail = (raw) => {
    let s = raw.trim();
    if (!rel.prerelease) {
      return s.replace(/-(?:test|t|rc)\d+$/i, "");
    }
    return s
      .replace(/-(?:test|t)(\d+)$/i, " test $1")
      .replace(/-rc(\d+)$/i, " RC$1");
  };

  let m;
  if ((m = /^DT-(.+)$/i.exec(tag))) return `DT-${formatTail(m[1])}`;
  if ((m = /^lite-(.+)$/i.exec(tag))) return `Lite ${formatTail(m[1])}`;
  if ((m = /^(?:fv2-revc|fv2|fv3)-(.+)$/i.exec(tag))) {
    const tail = formatTail(m[1]);
    return /^V/i.test(tail) ? tail : `V${tail}`;
  }

  // Fallback to asset filename if a future tag uses an unfamiliar prefix.
  let v = assetName
    .replace(/^[^_]+_/, "")
    .replace(/\.(?:dfu|bin)$/i, "")
    .replace(/^DipStick-/i, "")
    .replace(/-smith/i, "")
    .replace(/^Lite-/i, "Lite ");
  return formatTail(v);
}

/**
 * Pick the newest stable build and (if newer than stable) the newest pre-release for each variant.
 * Prefers `.dfu` over `.bin` if a single release ships both for the same variant.
 */
export function selectReleases(releases) {
  const candidates = {};
  for (const rel of releases) {
    if (rel.draft || isDiagnosticRelease(rel)) continue;
    const perVariant = new Map();
    for (const asset of rel.assets ?? []) {
      const rule = classifyAsset(asset.name);
      if (!rule) continue;
      const prev = perVariant.get(rule.variant);
      // Prefer .dfu over .bin when both exist in the same release.
      if (!prev || (/\.dfu$/i.test(asset.name) && !/\.dfu$/i.test(prev.asset.name))) {
        perVariant.set(rule.variant, { rule, rel, asset });
      }
    }
    for (const [variant, entry] of perVariant) {
      (candidates[variant] ??= []).push(entry);
    }
  }

  const picked = [];
  for (const rule of RULES) {
    const list = (candidates[rule.variant] ?? []).sort(
      (a, b) => new Date(b.rel.published_at) - new Date(a.rel.published_at)
    );
    const stable = list.find((c) => !c.rel.prerelease);
    const test = list.find((c) => c.rel.prerelease &&
      (!stable || new Date(c.rel.published_at) > new Date(stable.rel.published_at)));
    if (stable) picked.push({ ...stable, channel: "stable", version: deriveVersion(stable.rel, stable.asset.name) });
    // Without any stable release the newest build is "experimental" rather than a test of a coming release.
    if (test) picked.push({ ...test, channel: stable ? "test" : "experimental", version: deriveVersion(test.rel, test.asset.name) });
  }
  return picked;
}

// Map supported release tag prefixes to their representative variant in RULES.
function familyForTag(tag) {
  if (/^DT-/i.test(tag)) return "h4";
  if (/^lite-/i.test(tag)) return "h-std";
  if (/^fv2-revc-/i.test(tag)) return "fv2-revc";
  if (/^fv2-/i.test(tag)) return "fv2-revd";
  if (/^fv3-/i.test(tag)) return "fv3";
  return null;
}

/**
 * Find published non-draft releases that were not matched by RULES and are either:
 * - newer than the newest picked build in a supported device family, or
 * - from an unrecognized tag prefix published within `sinceDays`.
 */
export function findUnmappedReleases(releases, picked = [], { sinceDays = 30, now = Date.now() } = {}) {
  const cutoff = now - sinceDays * 86400 * 1000;
  const newestByVariant = {};
  for (const p of picked) {
    const t = new Date(p.rel.published_at).getTime();
    if (!newestByVariant[p.rule.variant] || t > newestByVariant[p.rule.variant]) {
      newestByVariant[p.rule.variant] = t;
    }
  }
  const unmapped = [];
  for (const rel of releases) {
    if (rel.draft || isDiagnosticRelease(rel)) continue;
    const pub = new Date(rel.published_at).getTime();
    if (pub < cutoff) continue;
    if (OTHER_RELEASE_TAG_RE.test(rel.tag_name || "")) continue;
    const matched = (rel.assets ?? []).some((a) => classifyAsset(a.name));
    if (matched) continue;
    const fam = familyForTag(rel.tag_name || "");
    if (fam && newestByVariant[fam] && pub <= newestByVariant[fam]) continue;
    unmapped.push({
      tag: rel.tag_name,
      title: rel.name,
      prerelease: rel.prerelease,
      date: rel.published_at,
      assets: (rel.assets ?? []).map((a) => a.name),
    });
  }
  return unmapped;
}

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

async function main() {
  const releases = await getReleases();
  const picked = selectReleases(releases);

  const unmapped = findUnmappedReleases(releases, picked);
  for (const u of unmapped) {
    console.warn(`WARN unmapped release ${u.tag} (${u.prerelease ? "pre" : "stable"}): assets=[${u.assets.join(", ")}]`);
  }

  // Fresh copy every run so withdrawn builds disappear.
  for (const e of await readdir(OUT).catch(() => [])) {
    if (e !== "manifest.json") await rm(join(OUT, e), { recursive: true, force: true });
  }

  const firmware = [];
  for (const { rule, rel, asset, channel, version } of picked) {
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
      version, format: /\.dfu$/i.test(asset.name) ? "dfu" : "bin",
      tag: rel.tag_name, title: rel.name, date: rel.published_at,
      file: asset.name, path: `/firmware/${rel.tag_name}/${asset.name}`,
      size: buf.length, sha256, releaseUrl: rel.html_url,
      sourceUrl: `https://github.com/${REPO}/tree/${rel.tag_name}`,
    });
    console.log(`${channel.padEnd(12)} ${rule.variant.padEnd(9)} ${version.padEnd(16)} ${rel.tag_name.padEnd(20)} ${asset.name}`);
  }

  await mkdir(OUT, { recursive: true });
  await writeFile(join(OUT, "manifest.json"),
    JSON.stringify({ repo: REPO, generated: new Date().toISOString(), firmware }, null, 2) + "\n");
  console.log(`wrote ${firmware.length} entries to public/firmware/manifest.json`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
