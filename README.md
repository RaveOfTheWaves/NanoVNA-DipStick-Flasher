# NanoVNA DipStick Flasher

A static site (nanovna-dipstick.com) that installs [DipStick](https://github.com/HamRadioDude/NanoVNA-DipStick)
firmware by Ham Radio Dude on a NanoVNA, from the browser.

> **Use a USB-A cable, or a USB 2.0 port or hub, while flashing.** Because of the MCU in these units, a
> USB-C to USB-C connection can make flashing very slow (and on some Windows 11 machines it can stall or
> time out). Plug the unit into a USB-A port with an A-to-C cable, or put a USB 2.0 hub between the
> computer and the unit. Installing usually takes under a minute, but on some computers (especially
> Windows 11 over USB-C) it can take several minutes: slow is not the same as stuck. If it stalls, switch to a
> USB-A or USB 2.0 connection and try again (an interrupted install won't harm the unit).

| Device | Chip | How the site installs it |
|---|---|---|
| NanoVNA-H4 (primary) | STM32F303 | WebUSB DFU (DfuSe): backup 256 KB → parse two-part `.dfu` (or `.bin`) → erase only covered pages (leaving stock calibration at `0x08023800` and DipStick slots untouched) → write → verify → leave |
| NanoVNA-H (DipStick Lite) | STM32F072 | Same, 128 KB backup; Standard (SD) or Smith file |
| NanoVNA-F V2 / F V3 | — | No USB flashing protocol: the file downloads as `update.bin`, then guided copy to the unit's update drive |

WebUSB works in **Chrome, Edge and Opera on desktop** only (not Firefox, Zen or Safari). Other browsers get a
banner, a plain download and the equivalent `dfu-util` commands. Windows needs the WinUSB driver (Zadig);
Linux needs a udev rule for `0483:df11`. Both are explained in the install dialog.

## Layout
- `src/dfu.js`: a dependency-free DfuSe client (`.dfu` multi-element parser with CRC-32 check, set-address 0x21, page erase 0x41, DNLOAD/UPLOAD
  blocks ≥ 2, `:leave`). Partial-page erase keeps both the stock calibration slot (`0x08023800` between H4 Part A and Part B) and DipStick's calibration slots untouched, as dfu-util does.
- `src/main.js`: the UI. Device cards, build dropdowns from the manifest, and the install dialog.
  Deep links are `/#install-h4`, `/#install-h` and `/#install-fv2`.
- `public/`: `index.html`, `style.css`, `img/` (WebP device art and the dark-topo background), `fonts/`
  (self-hosted Big Shoulders Display, Atkinson Hyperlegible Next and Martian Mono, all OFL-1.1; the CSP allows only same-origin fonts),
  `_headers` (CSP, `Permissions-Policy: usb=(self)`, caching) and `firmware/` (generated).
- `scripts/sync-releases.mjs`: mirrors firmware from GitHub releases into `public/firmware/<tag>/`.
  It checks every file against the release asset's SHA-256 and writes `manifest.json`. For each variant
  it classifies Stable vs Test using GitHub's `release.prerelease` flag (not `-test` in the filename,
  since promoted releases keep their test filename byte-for-byte), keeping the newest stable build plus
  any newer pre-release ("test"). A variant with no stable release keeps its newest build as "experimental".
  Zip kits, single-issue debug builds and probe/check/LCD-test tools are skipped.
  Classification is by file-name regex in `RULES`, so a new naming scheme upstream means editing `RULES`.
- `scripts/test-dfu.mjs`: runs `dfu.js` against a simulated STM32 DfuSe bootloader. It checks the
  backup, erasing only the pages needed, that the calibration area is untouched, verify, and leave.
  Run `node scripts/test-dfu.mjs path/to/firmware.bin` to test a real image.
- `public/demo/`: the demo page (`/demo/`). It runs the firmware's own code in the browser:
  `dt-h4.wasm`, `dt-lite.wasm` and `dt-fv2.wasm` are the firmware's PC simulators (`tools/sim/dt_sim.c`, `dtl_sim.c`,
  and `dt_sim.c` built for the F V2) at the release tags (the Lite one is the Smith chart build, `DT_LITE_SMITH`, rather than the SD card one) (stable; the F V2's newest experimental build until it has
  a stable one), with their test script swapped for `demo/driver.c` and compiled with Emscripten. The units are
  drawn with the same `img/` device art as the install cards, the live screen placed in each drawing's screen window. `versions.json`
  records the tags and the firmware's screen names. `src/demo.js` is the page (jog, touch, and what's on PORT 1).
- `scripts/build-demo.sh`: rebuilds those from the stable tags in the manifest (needs Docker; `FIRMWARE_SRC=` to
  use a local clone). The deploy workflow runs it with `--if-stale` after a sync brings in a new stable release.
- `web-assets/`: source art (not deployed).

## Commands
```
npm run sync     # refresh public/firmware from GitHub (set GITHUB_TOKEN to avoid rate limits)
npm test         # DfuSe simulation test
npm run build:demo  # rebuild the demo's WebAssembly from the stable firmware tags (Docker)
npm run dev      # build + cf dev
npm run deploy   # sync + test + build + cf deploy (sign in first with `npx cf auth login`)
```

## Continuous deployment
`.github/workflows/deploy.yml` runs every 2 hours. It mirrors the firmware from DipStick's releases, and if the
builds changed it deploys the site and commits the new firmware to `main`. A push to `main` that touches the site
deploys it, and the workflow can also be run by hand from the Actions tab. It needs two repository secrets:
`CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (made with Cloudflare's "Edit Cloudflare Workers" template).

## Hosting
Cloudflare Workers Static Assets with no Worker script, deployed with Cloudflare's `cf` CLI (a dev dependency;
run it as `npx cf`). The Worker is configured in `cloudflare.config.ts`. The assets directory is in `wrangler.config.ts`,
because the project uses Wrangler as its bundler. Static asset requests
are free and unlimited, and files may be up to 25 MiB each. The custom domain nanovna-dipstick.com is
attached through `domains` in `cloudflare.config.ts`.

## Status
Stable. If the H4 bootloader reports a different flash size than expected (256 KB on H4, 128 KB on H), the page
warns and needs an explicit override.

Report problems on the [issue tracker](https://github.com/RaveOfTheWaves/NanoVNA-DipStick-Flasher/issues).
For install stalls, include the install dialog's Log: it records the USB IDs, bootloader version and browser.
