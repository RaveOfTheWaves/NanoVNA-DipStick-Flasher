#!/usr/bin/env bash
# Builds the demo page's simulated units from the firmware's own source, at the stable release
# tags in public/firmware/manifest.json, as WebAssembly:
#   public/demo/dt-h4.wasm    DipStick (DT) for the NanoVNA-H4, from tools/sim/dt_sim.c
#   public/demo/dt-lite.wasm  DipStick Lite for the NanoVNA-H, from tools/sim/dtl_sim.c: the Smith chart build
#                             (DT_LITE_SMITH, as `make SMITH=1`), not the SD card one, so the demo shows the Smith chart
#   public/demo/dt-fv2.wasm   DipStick for the NanoVNA-F V2 (Rev.D), from tools/sim/dt_sim.c built for the F V2.
#                             It has no stable release yet, so this one uses its newest experimental build.
#   public/demo/versions.json the tags they were built from (the page shows them and links the source)
#
# Each simulator is cut at its "// Test driver" section and demo/driver.c is appended, so the
# screens are the released UI code running against the simulator's antenna, cal parts and coax.
#
# --if-stale: do nothing when versions.json already names the manifest's stable tags (used by CI).
#
# Needs git, node and Docker (emscripten/emsdk image). FIRMWARE_SRC=/path/to/NanoVNA-DipStick
# uses a local clone (it must have the tags) instead of cloning from GitHub.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
REPO=https://github.com/HamRadioDude/NanoVNA-DipStick
EMSDK_IMAGE=${EMSDK_IMAGE:-emscripten/emsdk:4.0.10}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

stable_tag() {   # variant id in the manifest -> its stable tag, or its experimental one when it has no stable build
  node -e 'const m = require(process.argv[1]); const v = m.firmware.filter(x => x.variant === process.argv[2]);
    const f = v.find(x => x.channel === "stable") || v.find(x => x.channel === "experimental"); if (!f) process.exit(1); console.log(f.tag)' \
    "$ROOT/public/firmware/manifest.json" "$1"
}

fetch() {   # tag -> source tree in $WORK/<tag>
  local tag=$1 dir=$WORK/$1
  [ -d "$dir" ] && return
  mkdir -p "$dir"
  if [ -n "${FIRMWARE_SRC:-}" ]; then
    git -C "$FIRMWARE_SRC" archive "$tag" | tar -x -C "$dir"
  else
    git clone -q --depth 1 --branch "$tag" "$REPO" "$dir"
  fi
}

assemble() {   # tag, simulator file, output name, [extra define]
  local sim=$WORK/$1/tools/sim line
  line=$(grep -n '^// Test driver' "$sim/$2" | cut -d: -f1) || { echo "no Test driver section in $1 $2" >&2; exit 1; }
  { [ -n "${4:-}" ] && echo "#define $4"; head -n $((line - 2)) "$sim/$2"; cat "$ROOT/demo/driver.c"; } > "$sim/$3.c"
}

views() {   # source file, enum prefix -> JSON array of the screen names, in the firmware's order
  node -e '
    const fs = require("node:fs");
    const src = fs.readFileSync(process.argv[1], "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
    const pfx = process.argv[2];
    const re = new RegExp(`enum\\s*\\{\\s*(${pfx}MENU[^}]*)\\}`);
    const m = re.exec(src);
    if (!m) { console.error(`could not find ${pfx}MENU enum in ${process.argv[1]}`); process.exit(1); }
    const names = m[1].split(",").map((s) => s.trim().replace(new RegExp(`^${pfx}`), "")).filter(Boolean);
    console.log(JSON.stringify(names));
  ' "$1" "$2"
}

H4_TAG=$(stable_tag h4)
LITE_TAG=$(stable_tag h-smith)
FV2_TAG=$(stable_tag fv2-revd)
echo "H4: $H4_TAG  Lite: $LITE_TAG  F V2: $FV2_TAG"
if [ "${1:-}" = "--if-stale" ] && [ -f public/demo/versions.json ] &&
   node -e 'const v = require(process.argv[1]); process.exit(v.h4?.tag === process.argv[2] && v.lite?.tag === process.argv[3] && v.lite?.build === "smith" && v.fv2?.tag === process.argv[4] ? 0 : 1)' \
     "$ROOT/public/demo/versions.json" "$H4_TAG" "$LITE_TAG" "$FV2_TAG"; then
  echo "Demo already built from these tags."; exit 0
fi
fetch "$H4_TAG"; fetch "$LITE_TAG"; fetch "$FV2_TAG"
assemble "$H4_TAG" dt_sim.c demo_h4
assemble "$LITE_TAG" dtl_sim.c demo_lite DEMO_LITE
assemble "$FV2_TAG" dt_sim.c demo_fv2

EXPORTS=_demo_init,_demo_tick,_demo_push,_demo_long_push,_demo_jog,_demo_tap,_demo_attach,_demo_antenna,_demo_cable,_demo_view,_demo_frame,_demo_width,_demo_height
FLAGS="-O2 -w -sSTANDALONE_WASM --no-entry -sFILESYSTEM=0 -sEXPORTED_FUNCTIONS=$EXPORTS"
mkdir -p "$WORK/out" "$WORK/.emcache"
docker run --rm -u "$(id -u):$(id -g)" -e EM_CACHE=/w/.emcache -v "$WORK:/w" "$EMSDK_IMAGE" bash -c "
  set -e
  cd /w/$H4_TAG/tools/sim && emcc $FLAGS -I../.. -I../../vna_modules demo_h4.c ../../vna_modules/dt_screens.c ../../vna_modules/dt_gfx.c ../../vna_modules/dt_fonts.c -o /w/out/dt-h4.wasm
  cd /w/$LITE_TAG/tools/sim && emcc $FLAGS -DDT_LITE_SMITH demo_lite.c -o /w/out/dt-lite.wasm
  cd /w/$FV2_TAG/tools/sim && emcc $FLAGS -DDT_V2 -DDT_FV2 -DDT_SCALE2=3 -I../.. -I../../vna_modules demo_fv2.c ../../vna_modules/dt_screens.c ../../vna_modules/dt_gfx.c ../../NANOVNA_F_V2/dt_fonts_x15.c -o /w/out/dt-fv2.wasm
"

mkdir -p "$ROOT/public/demo"
install -m 644 "$WORK/out/dt-h4.wasm" "$WORK/out/dt-lite.wasm" "$WORK/out/dt-fv2.wasm" "$ROOT/public/demo/"
cat > "$ROOT/public/demo/versions.json" <<EOF
{
  "h4": { "tag": "$H4_TAG", "sourceUrl": "$REPO/tree/$H4_TAG", "views": $(views "$WORK/$H4_TAG/vna_modules/dt_ui.c" V_) },
  "lite": { "tag": "$LITE_TAG", "build": "smith", "sourceUrl": "$REPO/tree/$LITE_TAG", "views": $(views "$WORK/$LITE_TAG/vna_modules/dtl_ui.c" LV_) },
  "fv2": { "tag": "$FV2_TAG", "sourceUrl": "$REPO/tree/$FV2_TAG", "views": $(views "$WORK/$FV2_TAG/vna_modules/dt_ui.c" V_) }
}
EOF
ls -l "$ROOT/public/demo"
