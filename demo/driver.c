// Browser driver for the demo page.
//
// scripts/build-demo.sh takes the firmware's own PC simulator (tools/sim/dt_sim.c for the H4,
// tools/sim/dtl_sim.c for Lite) at the release tag, keeps everything above its "Test driver"
// section (the hardware stand-ins, the simulated antenna and cal parts, and the real DipStick
// sources it #includes) and appends this file in place of the test script. So the screens,
// menus and analysis on the demo page are the released firmware code, compiled to WebAssembly.
//
// DEMO_LITE selects the DipStick Lite (2.8" NanoVNA-H, 240 x 320) build. The NanoVNA-F V2 build is the H4
// simulator with -DDT_V2 -DDT_FV2 -DDT_SCALE2=3: it draws at 480 x 798 and takes touches in the
// 320-wide layout the screens are written in.

#ifdef DEMO_LITE
#define DEMO_W 240
#define DEMO_H 320
#define DEMO_TOUCH(v) (v)
#else
#define DEMO_W SIM_DW
#define DEMO_H SIM_DH
#define DEMO_TOUCH(v) ((v) * 2 / DT_SCALE2)   // screen pixels -> the layout's coordinates
#endif

#define EXPORT __attribute__((used, visibility("default")))

// One pass of the firmware's main loop: sweep, then let the UI redraw
static void loop_once(void) { sim_sweep(); dt_ui_draw(REDRAW_PLOT); sim_now += 300; }
static void act(void) { operation_requested |= OP_LEVER; dt_ui_input(); loop_once(); }
static void push(void)      { q_btn = EVT_BUTTON_SINGLE_CLICK; q_release = EVT_BUTTON_SINGLE_CLICK; act(); }
static void long_push(void) { q_btn = EVT_BUTTON_SINGLE_CLICK; q_release = EVT_BUTTON_DOWN_LONG; act(); }
static void jog(int d)      { q_btn = d > 0 ? EVT_UP : EVT_DOWN; act(); }   // d > 0: down the screen
// Portrait screen coordinates -> the panel's landscape touch coordinates, as the simulator does
static void tap(int x, int y) {
  q_touch_x = y; q_touch_y = LCD_HEIGHT - 1 - x; q_touch_phase = 1;
  operation_requested |= OP_TOUCH; dt_ui_input(); loop_once();
}

static uint8_t rgba[DEMO_H * DEMO_W * 4];

EXPORT int demo_width(void)  { return DEMO_W; }
EXPORT int demo_height(void) { return DEMO_H; }

// The screen as RGBA, ready for an ImageData
EXPORT uint8_t *demo_frame(void) {
  const uint8_t *p = &fb[0][0][0];
  for (int i = 0; i < DEMO_W * DEMO_H; i++) {
    rgba[i * 4] = p[i * 3]; rgba[i * 4 + 1] = p[i * 3 + 1]; rgba[i * 4 + 2] = p[i * 3 + 2]; rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

// Power on. The demo unit has already been calibrated on HF (OPEN, SHORT, LOAD with the
// calibration wizard), so Antenna Check reads straight away, then it sits on the main menu.
EXPORT void demo_init(void) {
  dt_ui_start(); loop_once();
#ifdef DEMO_LITE
  L.sel = LM_CAL; push(); push();
  attached = PART_OPEN; push(); attached = PART_SHORT; push(); attached = PART_LOAD; push();
  attached = PART_ANTENNA;
  long_push();
  L.sel = 0; L.dirty = 1;
#else
  dt_go(V_MENU, M_CAL); push(); push();
  attached = PART_OPEN; push(); attached = PART_SHORT; push(); attached = PART_LOAD; push();
  attached = PART_ANTENNA;
  dt_go(V_MENU, 0);
#endif
  loop_once();
}

EXPORT void demo_tick(void)       { loop_once(); }
EXPORT void demo_push(void)       { push(); }
EXPORT void demo_long_push(void)  { long_push(); }
EXPORT void demo_jog(int d)       { jog(d); }
EXPORT void demo_tap(int x, int y) { if (x >= 0 && y >= 0 && x < DEMO_W && y < DEMO_H) tap(DEMO_TOUCH(x), DEMO_TOUCH(y)); }

// What is on PORT 1: 0 antenna, 1 OPEN, 2 SHORT, 3 LOAD, 4 nothing, 5 coax
EXPORT void demo_attach(int part) { if (part >= PART_ANTENNA && part <= PART_CABLE) attached = part; }
// The simulated antenna: one series resonance at fr_hz with radiation resistance rr ohms
EXPORT void demo_antenna(double fr_hz, double rr) { n_res = 1; res[0].fr = fr_hz; res[0].rr = rr; res[0].q = 12; }
// The simulated coax: length in metres, far end +1 open, -1 shorted
EXPORT void demo_cable(double len_m, double end) { cab_len = len_m; cab_end = end; }

// Which screen is showing (the firmware's view number), for the page's notes
EXPORT int demo_view(void) {
#ifdef DEMO_LITE
  return L.view;
#else
  return U.active ? U.view : -1;
#endif
}
