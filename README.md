# DriftTap

DriftTap is an Even Realities G2 app that shows how far your exchange portfolio has drifted from the target weights you set, and lets you act on it with two taps. You glance up and see each asset's current weight against its target and one number for the worst drift. If it is outside your band, one tap asks the backend for a ticket (the exact orders, sizes and prices), and a second tap sends it to Binance Spot Testnet. A second screen does the same for protection: one tap previews a stop and take-profit OCO sized by your rule, the next tap places it. After the one-time pairing the phone stays in your pocket, and there is nothing to dictate: you never speak or type an order, because the server computes every symbol, quantity and price from rules you set once in Telegram. Input is taps and scrolls only; DriftTap has no voice input. Every execution also lands in your Telegram chat as a receipt with buttons, including a Panic Cancel All.

**Demo video (2:06):** [YouTube](https://youtu.be/GywB31VtNkY), or [the mp4 file](https://cdn.jsdelivr.net/gh/needsbuilder/drifttap@70a9d8a/docs/media/drifttap-demo.mp4) (also in the [v0.1.0 release](https://github.com/needsbuilder/drifttap/releases/tag/v0.1.0)), a live take on the simulator with the real Binance Spot Testnet and a real Telegram chat. Runbook: [docs/DEMO.md](docs/DEMO.md). The release also carries `drifttap.ehpk` (a simulator build that talks to a backend on `http://localhost:3102`; see `app/README.md` to point it at a hosted HTTPS backend).

**What it does that built-in Even AI cannot:** Built-in Even AI can only read out public market prices, whereas DriftTap connects to your real exchange balances, calculates rule-based rebalance and protective OCO tickets with hard safety caps, executes them on Binance Spot Testnet in two taps, and syncs live receipts and panic controls to Telegram.

## Tracks

- **Main: 03 Exchanges & Stocks.** Signed Binance Spot Testnet REST calls: account balances, open orders, MARKET orders, SELL OCO order lists, cancel.
- **Also: Best Telegram Integration.** The bot is the account link (pairing code), the settings surface (`/target`, `/guard`, `/cap`), the receipt feed, the alert channel of the background watcher, and a second place to run the same two-step tickets.

## Screenshots

All of these come from one real run against the Binance Spot Testnet (see [docs/E2E.md](docs/E2E.md)); the full set is in [docs/e2e/](docs/e2e/).

| Drift at a glance | Rebalance ticket (first tap) |
| --- | --- |
| ![Drift screen](docs/e2e/01-drift.png) | ![Rebalance ticket](docs/e2e/02-rebalance-ticket.png) |

| Receipt (second tap) | Guard ticket |
| --- | --- |
| ![Rebalance receipt](docs/e2e/03-rebalance-receipt.png) | ![Guard ticket](docs/e2e/06-guard-ticket.png) |

| Guard receipt | Open orders |
| --- | --- |
| ![Guard receipt](docs/e2e/07-guard-receipt.png) | ![Open orders](docs/e2e/09-orders.png) |

Phone-side setup page (the WebView inside the Even app):

<img src="docs/e2e/15-phone-unlinked.png" alt="Phone setup page" width="360" />

## How it works

```
 G2 glasses (576x288)            Phone: Even app WebView            Telegram chat
 HUD: DRIFT / GUARD / ORDERS     app/ (Vite, TypeScript)            @your_bot
 tap, double tap, scroll   <-->  Even Hub SDK bridge                /start /status /target
                                 setup page: code + testnet key     /guard /cap /unlink
                                        |                           buttons, receipts, alerts
                                        | HTTP + Bearer session token       ^
                                        v                                   | long polling
                         +-----------------------------------------------------------+
                         | server/ (Node, Hono) on 127.0.0.1:3102                    |
                         |  http.ts      routes of shared/api.ts                     |
                         |  core.ts      preview -> ticket -> execute, per-user lock |
                         |  domain.ts    pure planner: drift, rebalance, guard       |
                         |  tickets.ts   single-use tickets, 30 s                    |
                         |  store.ts     JSON store, AES-256-GCM for API keys        |
                         |  telegram.ts  bot (getUpdates), receipts, buttons         |
                         |  watcher.ts   60 s drift and guard checks -> alerts       |
                         +-----------------------------------------------------------+
                                        | signed REST (HMAC-SHA256), host pinned
                                        v
                         https://testnet.binance.vision
```

**Read loop.** On a main screen the glasses app calls `GET /api/state` every 10 seconds. The server reads the account balances, last prices, symbol filters and all open orders from Binance in parallel, then computes each target asset's value, weight and drift in percentage points (`server/src/domain.ts`, `computePortfolio`). The DRIFT screen draws a weight bar with a target marker per asset, the largest drift, and a sparkline of up to 48 recent samples. If a poll fails, the last good numbers stay on screen and the header says `OFFLINE`.

**Write loop (two-step ticket).**

1. Tap on DRIFT or GUARD. The app calls `POST /api/rebalance/preview` or `POST /api/guard/preview` with no order parameters.
2. The server plans the orders from live balances, rounds them to the exchange's lot and tick sizes, applies the per-order cap, and stores the plan as a ticket: single use, 30 seconds, one live ticket per user. Only the ticket id and a description go back.
3. The glasses show the ticket with a countdown. Taps are ignored for the first 1.2 s so an unread ticket cannot be confirmed by accident. Double tap goes back without sending; the unsent ticket simply expires on the server.
4. Tap again. The app sends only `{ ticketId }`. The server consumes the ticket, re-reads prices, refuses if a price moved more than 0.5% since the preview, and sends the orders. A rebalance sends MARKET orders, sells first; a guard sends one SELL OCO (take-profit `LIMIT_MAKER` above, `STOP_LOSS_LIMIT` below).
5. The response carries a receipt (fills and exchange order ids) and fresh state. The same receipt is pushed to Telegram.

**Telegram pairing and controls.** `/start` creates a 6-digit code (valid 10 minutes) tied to the chat. The phone page posts the code with a testnet API key and secret; the server validates the key against the testnet, encrypts it, and returns a session token. From then on the chat is the place to change rules, read status, and run the same previews with Confirm and Dismiss buttons. Tickets created from Telegram go through the same code path as the glasses (`Core.previewRebalance`, `Core.executeRebalance`).

**Background watcher.** Every 60 seconds the server samples every linked account, with or without the glasses app open. It sends one Telegram alert when drift crosses the band (re-arming only after drift falls 0.5 points back inside it) and one when a position becomes unprotected. An alert counts as sent only after Telegram accepted it, so a failed send is retried on the next pass.

## Connecting your account

1. In Telegram, open the bot and send `/start`. It replies with a 6-digit pairing code.
2. Create an API key at [testnet.binance.vision](https://testnet.binance.vision) (see Quick start). Testnet accounts come with test balances.
3. Open DriftTap in the Even app. The glasses show the same three steps; the phone page shows the form in the screenshot above.
4. Enter the code, the testnet API key and the secret, then press Connect.
5. The server checks that the code is live, calls the testnet with the key, and rejects keys that fail or cannot trade. On success it stores the key encrypted and returns a session token. The form fields are wiped.
6. The glasses switch to the DRIFT screen. The phone page shows the connected summary (Telegram user, portfolio total, targets, guard rule, cap, drift band).

The key and secret never reach the glasses and are not kept on the phone. The phone keeps one session token, which stops working when the same chat pairs again, on unlink, or after 30 days. To unlink: `/unlink` in Telegram, the Unlink button on the phone page, or the glasses context menu.

## G2 controls

Three main screens: DRIFT, GUARD, ORDERS.

| Screen | Tap | Double tap | Scroll |
| --- | --- | --- | --- |
| DRIFT | Preview a rebalance ticket | Exit (system exit dialog) | Next or previous main screen (wraps around) |
| GUARD | Preview a guard (OCO) ticket for the largest unprotected position | Exit | Next or previous main screen |
| ORDERS | Open the cancel-all confirm (when orders are open) | Exit | Next or previous main screen |
| Rebalance or guard ticket | Send the ticket (ignored for the first 1.2 s) | Back, nothing is sent | none |
| Cancel-all or unlink confirm | Confirm (10 s window) | Back | none |
| Receipt | Back (also returns by itself after 6 s) | Back | none |
| Error | Preview again after `PRICE_MOVED` or `TICKET_EXPIRED`, reload when the first load failed, otherwise back | Back (exit when nothing is loaded) | none |
| Not linked | none | Exit | none |

- While a preview is loading, a double tap abandons it. A write that is already on its way cannot be recalled.
- A confirming tap is held for 320 ms, so a double tap still cancels instead of confirming.
- Context menu: Refresh, Cancel all orders, Unlink account. Both destructive items still ask for a confirming tap.

## Telegram commands and buttons

| Command | What it does |
| --- | --- |
| `/start` | Sends a 6-digit pairing code, or the status if already linked |
| `/status` | Balances, current and target weights, drift, guard status, open order count |
| `/target BTC 50 ETH 30 USDT 20` | Sets target weights (must sum to 100, up to 8 assets, each must trade against USDT on the testnet) |
| `/guard 2 4` | Sets the guard rule: stop 2% below, take profit 4% above (stop 1 to 15, take 1 to 50) |
| `/cap 2000` | Sets the cap for any single order in USDT (10 to 5000) |
| `/unlink` | Deletes the stored key and all sessions |
| `/help` | Short description of the above |

| Button | Where | What it does |
| --- | --- | --- |
| Rebalance | Under status, receipts, alerts and the `/guard` and `/cap` replies | Sends a rebalance preview with Confirm and Dismiss |
| Guard | Same | Sends a guard preview with Confirm and Dismiss |
| Confirm | Under a preview | Executes that ticket. Buttons are removed first, and a second press answers "Already handled or expired" |
| Dismiss | Under a preview | Discards the ticket, nothing is sent |
| Panic Cancel All | Under status, receipts, alerts and the `/guard` and `/cap` replies | Cancels every open order of the account right away. Cancelling is the safe direction, so it has no second step |
| Refresh | Same as Panic Cancel All | Fresh status: a status message is rewritten in place, under a receipt or alert the status comes as a new message |

Defaults for a new account: targets BTC 50 / ETH 30 / USDT 20, guard stop 2% and take 4%, cap $2,000 per order, drift band 5 percentage points. The drift band has no command yet. Changing targets, guard rule or cap revokes any ticket previewed under the old values. The bot only works in a private chat; a command sent in a group gets a one-line pointer back to the private chat.

## Safety model

| Rule | How it is enforced | Where |
| --- | --- | --- |
| Testnet only | The exchange origin is one constant. Every request passes `assertTestnetUrl`, and redirects are refused so the key header cannot follow a 3xx elsewhere | `server/src/binance.ts` |
| The client cannot shape an order | `execute` accepts only a ticket id. Symbols, sides, quantities and prices are built by the server from live balances and the stored rules | `shared/api.ts`, `server/src/http.ts`, `server/src/core.ts` |
| Hard cap per order | Planner sizes every leg within `capUsd`. MARKET buys are sent as `quoteOrderQty`, so the exchange enforces the spend. Sells are re-clamped at the fresh price. Guard quantity is sized on the take-profit price, the larger leg. The cap itself is limited to 10..5000 USDT | `server/src/domain.ts` (`sizeLeg`, `clampQtyToCap`, `guardCapQty`, `LIMITS`), `server/src/core.ts` |
| Single-use, 30 s tickets | Consuming deletes the ticket. One live ticket per user. A new preview, any execution, cancel-all, a settings change or unlink revokes earlier tickets | `server/src/tickets.ts`, `server/src/core.ts` |
| No stale prices | Execution is refused with `PRICE_MOVED` when the price differs more than 0.5% from the preview | `server/src/domain.ts` (`priceMoved`), `server/src/core.ts` |
| No interleaved writes | Previews and executions of one user run under one lock | `server/src/core.ts` (`#locked`) |
| Honest receipts | Order status is checked. Partial or unfilled legs give `ok: false` and later legs are not sent. A write that got no answer is looked up once by client order id, and otherwise reported as "status unknown" | `server/src/binance.ts` (`#write`), `server/src/core.ts` |
| Encrypted secrets | API key and secret are stored with AES-256-GCM. Session tokens are stored as SHA-256 hashes. The key is never returned by any route | `server/src/store.ts` |
| Pairing abuse | Failed attempts are limited per address (8 per 10 minutes). A pairing code is deleted after 5 rejected keys and expires after 10 minutes | `server/src/http.ts` (`PairLimiter`), `server/src/store.ts` |
| Not exposed by default | The server binds to 127.0.0.1. The packaging script refuses a plain `http://` backend origin | `server/src/env.ts`, `app/scripts/sync-manifest.mjs` |
| No accidental confirm on the glasses | 1.2 s dwell on ticket and confirm screens, 320 ms hold on the confirming tap, request timeouts (10 s reads, 40 s writes) | `app/src/store.ts`, `app/src/config.ts`, `app/src/api.ts` |
| No advice | DriftTap suggests nothing. It applies the targets, guard rule and cap the user typed, with a deterministic planner that has no I/O | `server/src/domain.ts` |
| No secrets in the repo | `.env`, `data/` and `*.ehpk` are ignored | `.gitignore` |

DriftTap does not hold funds. Orders go from the user's own testnet account to the testnet order book.

## Quick start

Prerequisites:

- Node.js 22 or newer
- `npm install -g @evenrealities/evenhub-simulator` (and `@evenrealities/evenhub-cli` if you want to build the `.ehpk`)
- A Telegram account and a GitHub account (the Binance Spot Testnet signs in with GitHub)

```bash
git clone https://github.com/needsbuilder/drifttap.git && cd drifttap
npm run install:all
cp server/.env.example server/.env
```

Fill `server/.env`:

1. **Telegram bot.** In Telegram, open `@BotFather`, send `/newbot`, choose a name and a username. Copy the token into `TELEGRAM_BOT_TOKEN` and the username into `TELEGRAM_BOT_USERNAME`. The server uses long polling, so no webhook or public URL is needed.
2. **Binance Spot Testnet key.** Sign in at [testnet.binance.vision](https://testnet.binance.vision) with GitHub and generate an HMAC-SHA256 key. You paste it into the pairing form later. Putting it in `BINANCE_TESTNET_API_KEY` and `BINANCE_TESTNET_API_SECRET` is optional and only used by the dev scripts below.
3. Leave `PORT=3102`. `HOST`, `DRIFTTAP_DATA_KEY` and `DRIFTTAP_DATA_DIR` can stay empty for local use.

Without a bot token the server still starts, with the bot disabled; pairing then needs the dev-pair shortcut below.

Run it in three terminals:

```bash
npm run start:server      # backend on http://127.0.0.1:3102
npm run dev:app           # glasses app (Vite) on http://localhost:5174
npm run simulate          # evenhub-simulator http://localhost:5174 --automation-port 9899
```

Pair: send `/start` to your bot, then enter the code, key and secret on the DriftTap page shown by the simulator and press Connect. The glasses view switches to DRIFT. Then tap on DRIFT and tap again on the ticket.

**Dev-pair shortcut** (skips the Telegram step; needs the two optional `BINANCE_TESTNET_*` values in `server/.env`):

```bash
npm run dev:pair                           # prints {"devOnly":true,"chatId":0,"token":"..."}; chat id 0, no Telegram pushes
npm run dev:pair -- --chat <telegram id>   # receipts and alerts go to that chat
evenhub-simulator "http://localhost:5174/?token=<token>" --automation-port 9899
```

`?token=` works in Vite dev mode only (`app/src/main.ts`); production builds ignore it. The script writes to `server/data` directly and still validates the key against the testnet, so it only works with shell access to the server. The HTTP API has no way to skip Telegram.

Other ways to look at it:

- No keys at all: `npm --prefix app run mock` starts an in-memory backend with the same routes on port 3102 (instead of the real server), and `http://localhost:5174/?token=mock-token` opens a session against it.
- No simulator: open `http://localhost:5174` in a desktop browser for a canvas preview of the glasses. Enter is tap, Escape is double tap, the arrow keys scroll.
- Package: `npm run pack` writes `app/drifttap.ehpk` (see Limitations).

## Tests and E2E evidence

```bash
npm run typecheck
npm test
```

- Server: 114 tests in 5 files (decimal rounding, planner, ticket book, store and crypto, pairing limiter, HTTP routes, execution paths against a scripted exchange, and in `server/test/telegram.test.ts` the Telegram commands, buttons, receipts, watcher alerts and polling loop against a scripted Bot API). These are unit tests: no real Telegram chat is involved.
- App: 74 tests in 8 files (raster, widgets, screen layouts, PNG encoder, display driver, input mapping, number formatting, store flows).
- End to end: [docs/E2E.md](docs/E2E.md) records a run against the real backend and the real Binance Spot Testnet, first over HTTP and then through the simulator, with exchange order ids for every step. `npm run e2e` (`app/scripts/e2e.mjs`) drives the simulator, checks 8 assertions (`docs/e2e/run.log`) and saves the 18 screenshots in `docs/e2e/`.

What that run did not cover is listed in the same document and under Limitations.

## Project layout

```
shared/api.ts          API contract (types only), used by both sides
server/
  src/binance.ts       testnet-pinned signed REST client
  src/domain.ts        pure planner: drift, rebalance legs, guard OCO, settings parsing
  src/core.ts          preview, execute, cancel-all, pairing; the only place that sends orders
  src/tickets.ts       two-step ticket book
  src/store.ts         JSON persistence, AES-256-GCM, sessions, pairing codes
  src/http.ts          Hono routes, auth, pairing limiter
  src/telegram.ts      bot commands, inline buttons, receipts
  src/watcher.ts       background drift and guard alerts
  scripts/dev-pair.ts  dev-only pairing without Telegram
  scripts/smoke.ts     dev smoke script against the testnet (read only unless --execute)
  scripts/whatif.ts    read-only pre-flight: how many taps a rebalance would take under given rules
  test/                vitest, with a scripted exchange and a scripted Telegram Bot API
app/
  src/store.ts         view state machine: inputs, two-step confirm, polling, timers
  src/render/          4-bit raster, 5x7 font, widgets, screen layouts, PNG encoder
  src/glasses/         Even Hub SDK bridge, event mapping, display driver, browser canvas fallback
  src/phone/           phone-side setup page
  mock/server.mjs      in-memory backend with the same routes
  scripts/e2e.mjs      simulator run against the real backend (npm run e2e)
  scripts/demo.mjs     paced demo driver: scrolls and taps in the simulator (npm --prefix app run demo)
  scripts/keys.mjs     keyboard remote: Space tap, d double tap, arrows scroll (npm --prefix app run keys)
  scripts/capture.mjs  saves simulator glasses frames as PNGs, optional mp4 (npm --prefix app run capture)
  scripts/shots.mjs    screenshots of every screen against the mock backend (npm --prefix app run shots)
  scripts/sync-manifest.mjs  writes the app.json whitelist from deploy.config.json
  tests/               vitest
  app.json             Even Hub manifest (network whitelist)
docs/E2E.md            verification log
docs/DEMO.md           demo video runbook
docs/e2e/              screenshots and run log of the real run
docs/screens/          older screenshots from the mock backend
docs/SUBMISSION.md     short project description
```

More detail on the glasses side (display model, input handling, deploying against a hosted backend) is in [app/README.md](app/README.md).

## Limitations

- **Simulator only.** Everything was built and verified on `evenhub-simulator` 0.9.5. No real G2 hardware was used.
- **No hosted backend.** The backend runs on your machine. The `.ehpk` from `npm run pack` is a simulator build that calls `http://localhost:3102` and whitelists only that origin, so it cannot link an account on a real phone. For a device, host `server/` behind HTTPS, set that origin in `app/deploy.config.json` and pack again.
- **The cap applies per order, so a large drift takes several taps.** The ticket shows the estimated number of further steps. In the recorded run one tap moved the worst drift from 25.2 to about 22.4 points at the default $2,000 cap.
- **Market sells are sized in base quantity** at the latest price, so the proceeds of one sell can pass the cap by that order's slippage. Only buys have an exchange-enforced spend limit.
- **5 open OCOs per symbol.** The exchange limit (`MAX_NUM_ALGO_ORDERS`, 5 for BTCUSDT on the testnet) means five guard taps cover about $10,000 of one asset at the default cap. Beyond that the position stays "unprotected" and the preview says so. Raise the cap (up to $5,000) or use a smaller account.
- Only assets quoted in USDT are supported, and the drift band (5 points) cannot be changed from Telegram yet.
- No voice input. All actions are taps and scrolls; rules are typed once in Telegram.
- Storage is a single JSON file and tickets live in memory, which fits one backend process and a demo, not a multi-instance deployment.

## Pre-existing code

None. All code in this repository was written during the hackathon window (after 2026-11-23).

## API feature requests

Friction we hit while building, with the workaround that is in the code today.

1. **Even Hub SDK: always send `eventType` for taps, and settle single versus double tap on the host.** `OsEventTypeList.CLICK_EVENT` is 0, and on simulator 0.9.5 with a text capture container we observed a tap arriving as a `sysEvent` with no `eventType` field at all, so the app has to treat "missing" as a click (`app/src/glasses/events.ts`). To stay safe if the first half of a double tap is reported as a click, the app also holds every confirming tap for 320 ms before acting (`app/src/store.ts`, `armConfirmTap`). For an app where a tap sends an order, an explicit click event that the host only emits once it knows it is not a double tap would remove both workarounds.
2. **Even Hub SDK: a full-screen image container, or a raw 4-bit frame update with dirty rectangles.** An image container is limited to 288x144 (SDK 0.0.16 type definitions), so the 576x208 canvas is cut into four 288x104 tiles. Each tile is encoded as a PNG in the WebView, passed over the bridge as a `number[]`, and converted to 4-bit grey by the host. The app diffs tiles itself and sends them strictly one at a time (`app/src/glasses/display.ts`, `app/src/render/png.ts`). One full-size container that accepts packed 4-bit pixels (or binary data) plus a rectangle would make custom HUD drawing simpler and faster.
3. **Even Hub SDK and simulator: a way to ask whether a start-up page already exists, and WebView input in the automation API.** `createStartUpPageContainer` returns only success, invalid, oversize or outOfMemory, and there is no call that reports whether the host already has a page for this app. The app therefore handles a WebView reload by guessing: when create does not return success it falls back to `rebuildPageContainer` (`app/src/glasses/evenPort.ts`). An idempotent create or a "current page" query would make this deterministic. Separately, the simulator automation API sends touchpad actions and takes glasses and WebView screenshots but has no way to type into the WebView, so the phone-side pairing form could not be covered by the automated run (`docs/E2E.md`, "Other gaps").
4. **Binance Spot API: a test endpoint for order lists that applies every filter, including `MAX_NUM_ALGO_ORDERS`.** A two-step ticket is only worth showing if the exchange would accept it. The REST docs list `POST /api/v3/order/test` and `POST /api/v3/sor/order/test` for single orders, but we found no test call for `POST /api/v3/orderList/oco`. So the planner applies its own copy of `LOT_SIZE`, `PRICE_FILTER`, `NOTIONAL` and `PERCENT_PRICE_BY_SIDE` (against the last price) and counts open algo orders to predict the 5-per-symbol limit (`server/src/domain.ts`, `planGuardFor`, `openAlgoOrders`). A validate-only call for OCO, or a "remaining algo order slots" field in the account or open-orders response, would let the preview be checked by the exchange instead of by a copy of its rules.
5. **Telegram Bot API: single-use and expiring inline buttons.** A Confirm button under a 30-second ticket stays pressable until the bot edits the message, and nothing stops a quick double press from producing two callback queries. The bot therefore edits the message to remove the keyboard before executing, checks the ticket again on every press, and answers late presses with "Already handled or expired" (`server/src/telegram.ts`, `cxr` and `cxg` handlers). The ticket kind is also packed into the `callback_data` prefix so a confirm can be routed after the ticket is gone. A `single_use` flag and an `expires_in` on `InlineKeyboardButton`, enforced by Telegram clients, would make confirm buttons for time-limited actions safer by default.

## License

MIT. See [LICENSE](LICENSE).

Testnet only. DriftTap applies the rules you set and does not give investment advice.
