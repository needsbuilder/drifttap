# DriftTap glasses app

Web app for the Even Realities G2 (Even Hub WebView, `@evenrealities/even_hub_sdk@0.0.16`).
It renders the HUD, handles tap / double tap / scroll, and talks to the DriftTap
backend defined in `../shared/api.ts`. The same page is the phone-side setup page.

## Run

```bash
npm install
npm run mock        # mock backend on :3102 (skip when the real server/ is running)
npm run dev         # Vite on :5174 (strict)
npm run simulate    # evenhub-simulator http://localhost:5174 --automation-port 9899
```

- Backend URL: `VITE_API_BASE` (default `http://localhost:3102`).
- The mock accepts any 6-digit pairing code except `000000`, plus any key and secret.
- Dev only: `http://localhost:5174/?token=mock-token` presets a session against the
  mock, `?token=` clears it, `?ramp=1` draws a 16-step brightness ramp.
- Opened in a plain browser (no Even host), the page shows a canvas preview of the
  glasses. Keys: Enter = tap, Escape = double tap, arrows = scroll.

## Scripts

| Script | What it does |
| --- | --- |
| `npm test` | vitest, 74 tests in 8 files: raster, widgets, screens, PNG encoder, display driver, input mapping, number formatting, store flows |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | typecheck + Vite build into `dist/` |
| `npm run pack` | sync whitelist, build, `evenhub pack app.json dist -o drifttap.ehpk` |
| `npm run shots` | drive every screen through the simulator and save `../docs/screens/*.png` |
| `npm run e2e` | drive the simulator against the real backend and save `../docs/e2e/*.png` (places real testnet orders, needs `DRIFTTAP_TOKEN`) |
| `npm run demo` | paced demo driver: scrolls and taps in the simulator with pauses for recording (places real testnet orders, needs `DRIFTTAP_TOKEN`; options in the header of `scripts/demo.mjs`) |
| `npm run keys` | keyboard remote for the simulator: Space tap, `d` double tap, arrows scroll, `m` menu; no token needed |
| `npm run capture -- <dir>` | save the simulator glasses framebuffer as numbered PNGs, optionally an mp4 through ffmpeg (options in the header of `scripts/capture.mjs`) |
| `npm run manifest` | write the `app.json` network whitelist from `deploy.config.json` |

`npm run shots` needs a freshly launched simulator on
`http://localhost:5174/?token=mock-token` and the mock backend (`MOCK_URL` if it
is not on :3102).

## Deploying against a hosted backend

`deploy.config.json` is the one place that names the deployed backend origin.
It ships empty, so `npm run build` and the `drifttap.ehpk` from `npm run pack`
are a **simulator build**: they call `http://localhost:3102` and the manifest
whitelists only that origin. On a real phone that address is the phone itself,
so this package cannot link an account there.

For a real device: host `server/` behind HTTPS (set `HOST` and
`DRIFTTAP_DATA_KEY`, see `server/.env.example`), put that `https://` origin in
`deploy.config.json`, and run `npm run pack` again. The script refuses a plain
`http://` origin because the pairing form posts the API key and secret.
The backend must answer CORS preflights for `Authorization` and `Content-Type`.

## Layout

```
src/api.ts               typed API client
src/store.ts             view state machine (inputs, two-step confirm, polling, timers)
src/model.ts             View types
src/format.ts            number formatting
src/render/gfx.ts        4-bit raster + 5x7 bitmap font
src/render/widgets.ts    weight bar, sparkline, shield, price ladder
src/render/screens.ts    pure View -> Frame layouts
src/render/png.ts        greyscale PNG encoder for image containers
src/glasses/display.ts   fixed page layout, in-place text and tile updates
src/glasses/evenPort.ts  Even Hub SDK bridge
src/glasses/events.ts    raw Even Hub event -> tap / double tap / scroll / menu
src/glasses/browserPort.ts  canvas fallback for plain browsers
src/phone/               phone-side setup page
mock/server.mjs          in-memory backend with the same routes
scripts/                 e2e, demo, capture, shots, sync-manifest (lib/sim.mjs: simulator automation helpers)
tests/                   vitest
```

## Display model

One page is created once: a full-screen text container that captures input,
four 288x104 image containers that tile a 576x208 canvas, and three firmware
text lines (header left, header right, footer). Screens never rebuild the page.
Text changes go through `textContainerUpgrade`, and only image tiles whose
pixels changed are re-sent, one at a time.

## Input

- Tap: primary action. A ticket or confirm screen ignores taps for its first
  1.2 s (so a slow double tap cannot confirm an unread ticket), and the
  confirming tap is then held for 320 ms so a double tap can still cancel it.
- Double tap: back from a sub screen, `shutDownPageContainer(1)` on a root
  screen. While a preview is loading it abandons that preview.
- Every request has a timeout (10 s reads, 40 s writes), so the glasses never
  stay on PREVIEWING... or SENDING... forever.
- Scroll: DRIFT, GUARD, ORDERS (wraps around).
- Context menu: Refresh, Cancel all orders, Unlink account (both destructive
  items still ask for a second tap).
