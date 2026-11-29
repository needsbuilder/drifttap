# DriftTap end-to-end verification

Last run on 2026-11-29 (KST), after the review fixes, against the real backend
(`server/`) and the real Binance Spot Testnet (`https://testnet.binance.vision`).
No mock was involved. Every order below is a testnet order.

## Reproduce

```bash
npm run install:all            # once
npm run typecheck && npm test  # server 114 tests in 5 files, app 74 tests in 8 files

# 1. backend on 127.0.0.1:3102 (reads server/.env)
npm run start:server

# 2. session token
#    Real flow: send /start to @drifttap_g2_bot, enter the code + testnet key on the phone page.
#    Dev flow (shell access only, no Telegram needed):
cd server
npx tsx scripts/dev-pair.ts --chat <telegramChatId>   # prints {"token": "..."}; chat 0 = no pushes
#    or create only the code and pair over HTTP:
npx tsx scripts/dev-pair.ts --chat <id> --code-only   # prints {"code": "123456"}
curl -X POST localhost:3102/api/pair -H 'content-type: application/json' \
  -d '{"code":"123456","apiKey":"<testnet key>","apiSecret":"<testnet secret>"}'

# 3. glasses app on :5174 and the simulator on automation port 9899
npm run dev:app
evenhub-simulator "http://localhost:5174/?token=<session token>" --automation-port 9899

# 4. drive the whole flow and save docs/e2e/*.png (places real testnet orders)
DRIFTTAP_TOKEN=<session token> npm run e2e
```

Token injection: in Vite dev mode only, `?token=<value>` stores the session token
under `drifttap.session` before the app boots, and `?token=` clears it
(`app/src/main.ts`). Production builds ignore the parameter; there the token comes
from the phone page after `POST /api/pair`. A token stops working when the same
chat pairs again, on `/unlink`, or after 30 days.

The backend listens on `127.0.0.1` unless `HOST` is set. The production build and
`app/drifttap.ehpk` are a simulator build that calls `http://localhost:3102`
(see `app/README.md`, "Deploying against a hosted backend").

curl equivalents of the taps (`A="Authorization: Bearer <token>"`):

```bash
curl localhost:3102/api/state -H "$A"
curl -X POST localhost:3102/api/rebalance/preview -H "$A"
curl -X POST localhost:3102/api/rebalance/execute -H "$A" -H 'content-type: application/json' -d '{"ticketId":"<id>"}'
curl -X POST localhost:3102/api/guard/preview -H "$A" -H 'content-type: application/json' -d '{}'
curl -X POST localhost:3102/api/guard/execute -H "$A" -H 'content-type: application/json' -d '{"ticketId":"<id>"}'
curl -X POST localhost:3102/api/orders/cancel-all -H "$A"
curl -X POST localhost:3102/api/unpair -H "$A"
```

## Results

| Step | Result | Evidence |
| --- | --- | --- |
| Typecheck and unit tests, both sides | pass | server 73/73, app 74/74 at the time of the run; server 114/114 (5 files), app 74/74 (8 files) after the Telegram handler tests were added |
| `npm run build`, `npm run pack` | pass | `drifttap.ehpk` 52,088 bytes, whitelist `http://localhost:3102` only |
| `GET /api/health` | pass | 200 |
| No token / wrong token | pass | 401 `UNAUTHORIZED` |
| Rebalance preview and execute (HTTP) | pass | real MARKET fills, ids below, BUY spend $1,995.22 under the $2,000 cap |
| Older ticket after a newer preview | pass | 410 `TICKET_EXPIRED` (one live ticket per user) |
| Rebalance ticket reuse | pass | 410 `TICKET_EXPIRED` |
| Guard preview and execute (HTTP) | pass | real OCO accepted, take leg 0.03232 x 61,869.64 = $1,999.63, within the cap |
| Sixth guard order on BTCUSDT | pass | 5 OCOs accepted, the next preview answers 409 `NOTHING_TO_DO` "OCO limit reached for BTCUSDT (5 of 5). Raise /cap or cancel orders." without calling the exchange |
| Default guard preview while BTC is at the limit | pass | falls through to ETH (1.1662 ETH) |
| Rebalance preview while part of BTC is locked in OCOs | pass | sells from the free BTC only, buy funded by the sell proceeds only |
| Cancel all (HTTP) | pass | `cancelled: 10`, `openOrders: []`, `protectedQty` back to 0 |
| Simulator: DRIFT, tap, TICKET, tap, RECEIPT | pass | `e2e/01` to `e2e/04` |
| Simulator: GUARD, tap, tap, real OCO | pass | `e2e/05` to `e2e/08` |
| Simulator: ORDERS, tap, tap, cancel all | pass | `e2e/09` to `e2e/12` |
| Simulator: double tap on root | pass | console shows `shutDownPageContainer(1)`, display blanks (`e2e/13`) |
| Simulator console errors during the run | pass | 0 |
| Unlinked glasses screen and phone form, real bot name | pass | `e2e/14`, `e2e/15` |
| Linked session with the backend down | pass | glasses `e2e/16` (tap to retry), phone `e2e/17` (message, Retry, Unlink) |
| `POST /api/unpair` | pass | 200, then 401 on the old token, store has 0 users and 0 sessions |
| Telegram `/start`, pairing, receipts, commands and inline buttons in a real chat | pass (after the main run) | see "Telegram" below |

## Real order ids (this run)

| Run | Orders | Ids |
| --- | --- | --- |
| HTTP rebalance | SOLD 0.03361 BTC @ 59,490 = $1,999.46; BOUGHT 1.21 ETH @ 1,649 = $1,995.22 | 18739681 (BTCUSDT), 12937322 (ETHUSDT) |
| HTTP guard | SELL OCO 0.03232 BTC, stop 58,300.23 (limit 58,183.62), take 61,869.64 | orderListId 638927, orders 18739682, 18739683 |
| HTTP guard x4 (limit test) | four more SELL OCOs on BTC | orderListIds 638928 to 638931, orders 18739684 to 18739691 |
| HTTP cancel all | cancelled all 10 legs | 18739682 to 18739691 |
| simulator rebalance | SOLD 0.03361 BTC @ 59,505 = $1,999.98; BOUGHT 1.2102 ETH @ 1,649 = $1,995.79 | 18739839 (BTCUSDT), 12937403 (ETHUSDT) |
| simulator guard | SELL OCO 0.03232 BTC, stop 58,310 / take 61,880 | orderListId 638938, orders 18739889, 18739890 |
| simulator cancel all | cancelled both legs of 638938 | 18739889, 18739890 |

Max drift went 27.99 to 25.18 (HTTP) to about 22.4 (simulator). The account ended
at about 0.86539 BTC, 5.8648 ETH and 9,989 USDT with no open orders (BTC and ETH
read from the last state, USDT computed from the last fills).

Order ids from the earlier integration run (before the fixes): 18736129, 12935230,
18736136, 18736137, 18736283, 12935306, 18736337, 18736338.

## Screenshots (`docs/e2e/`)

All were regenerated in this run. 12 of the 18 were read afterwards (01, 02, 03,
05, 06, 07, 09, 10, 11, 15, 16, 17): text is legible, the
numbers match the backend, and right-aligned values now stop 8 px inside the edge.

- `00-phone-linked.png` phone page, connected state
- `01-drift.png`, `02-rebalance-ticket.png`, `03-rebalance-receipt.png`, `04-drift-after-rebalance.png`
- `05-guard.png`, `06-guard-ticket.png`, `07-guard-receipt.png`, `08-guard-after.png`
- `09-orders.png`, `10-cancel-all-confirm.png`, `11-cancel-all-receipt.png`, `12-orders-empty.png`
- `13-after-root-exit.png` blank by design after the exit call
- `14-unlinked.png`, `15-phone-unlinked.png`
- `16-no-connection.png`, `17-phone-cannot-load.png` linked session, backend stopped
- `run.log` assertions printed by `app/scripts/e2e.mjs`

`docs/screens/` (mock screenshots) predates these fixes and still shows the old
receipt footer and edge alignment. Regenerate with `npm --prefix app run shots`.

## What changed after the review

Execution safety (server):
- MARKET buys are sent with `quoteOrderQty`, so the exchange enforces the cap. The
  amount is also bounded by the USDT that is really free after the sells.
- Order status is checked. An unfilled or partly filled order gives a receipt with
  `ok: false` ("NOT FILLED" / "PARTIAL of ...") and later legs are not sent.
- Every write carries a client order id. If the request gets no answer, the order
  is looked up once by that id. If that cannot settle it either, the receipt says
  "status unknown" instead of "failed".
- One live ticket per user. A new preview, any execution, cancel-all, `/target`,
  `/guard`, `/cap` and unlink revoke earlier tickets. Previews run under the same
  per-user lock as executions.
- Guard quantity is sized on the take-profit price, so both OCO legs stay within
  the cap. The planner reads `MAX_NUM_ALGO_ORDERS` and refuses with a clear message
  at the limit, and tries the next position when the largest one cannot take an order.
- Rebalance buys are funded by sell proceeds plus the USDT surplus over its own
  target, never by USDT the target says to keep.
- Open orders are read for the whole account, so cancel-all also covers a symbol
  that `/target` removed.
- Binance requests refuse redirects. Sessions are replaced on re-pair and expire
  after 30 days. The pairing limiter counts failures per address with no shared
  ceiling, and a code burns after 5 rejected keys. The server binds to loopback by
  default and warns when the encryption key is the dev fallback file.

Telegram:
- Confirm uses the returned receipt ("confirmed" or "not fully executed"). A second
  tap on Confirm no longer rewrites the message. The ticket kind is carried in the
  button. The watcher has a 0.5 point re-arm margin and marks an alert as sent only
  after delivery.

Glasses and phone:
- A ticket or confirm screen ignores taps for its first 1.2 s.
- Requests time out (10 s reads, 40 s writes). A double tap abandons a preview that
  is still loading and still exits while the first load hangs.
- The receipt footer shows the exchange order ids instead of a Telegram delivery claim.
- The phone page shows a message with Retry and Unlink when a linked session cannot load.

## Telegram

### Real chat, 2026-11-29 (after the main run)

- `/start` sent from a real Telegram account to `@drifttap_g2_bot`. The bot issued
  a 6-digit pairing code bound to that chat (`server/data/store.json`, `pairCodes`).
- `POST /api/pair` with that code and the testnet key returned a session for the
  real Telegram user (username and first name taken from the `/start` update).
- With that session, from the glasses path (`source: GLASSES`):
  - rebalance: SOLD 0.03371 BTC = $1,999.97, BOUGHT 1.2126 ETH = $1,995.81, ids 18749311 and 12943187
  - guard: OCO #639284 on 0.03241 BTC, orders 18749341 and 18749342
- `app/scripts/demo.mjs --auto` through the simulator with the same chat linked:
  - rebalance ids 18749473 and 12943273, second tap to receipt 0.7 s
  - guard OCO #639294, orders 18749573 and 18749574, second tap to receipt 0.7 s
- Every receipt was pushed to the real chat: the server logs every failed
  `sendMessage` (`server/src/telegram.ts`, `send`), and the log has none.
- Phone page form: opened `http://localhost:5174/?token=` (the same page and
  origin the simulator loads), entered a fresh code plus the testnet key and secret,
  pressed Connect. The page switched to "Connected" with the live portfolio total
  and stored only the session token. The simulator was then started with that
  token and showed the DRIFT screen with live data.

Inline buttons and commands, pressed by hand in the Telegram app (2026-11-29):

- Rebalance under a drift alert: preview with Confirm and Dismiss. Confirm pressed
  twice in a row: one execution only (REBALANCE via TELEGRAM, ids 18753436 and
  12945716), the preview message turned into "Rebalance: confirmed. Receipt below."
- `/cap 5000`, `/status`, `/guard 3 6`, `/target BTC 45 ETH 35 USDT 20`, `/unlink`
  and `/start` (new pairing code after unlink): all answered as documented.
- Panic Cancel All: "CANCELLED 4 open orders" (18749341, 18749342, 18749573,
  18749574), and in the demo take "CANCELLED 2" (18755386, 18755387).
- Watcher drift alerts arrived on their own after rule changes (05:18 and 05:20 KST).

Demo take 2, the submitted video (`docs/DEMO.md`), 2026-11-29 15:11 to 15:16 KST:

- on-camera pairing: `/start` in the real chat, then the code, the testnet key and
  the secret pasted into the phone page inside the simulator with real mouse and
  keyboard input, Connect
- rebalance from the glasses at the default $2,000 cap: SOLD 0.03361 BTC = $1,999.86,
  BOUGHT 1.2087 ETH = $1,995.65, ids 18875833 and 13009721 (max drift 7.0 to 4.2)
- guard OCO #643724 on 0.03231 BTC, orders 18875928 and 18875929 (CAPPED BY ORDER CAP)
- `/target BTC 48 ETH 32 USDT 20`, then the watcher's drift alert (6.2 pts)
- Rebalance under that alert, Confirm in Telegram: REBALANCE via TELEGRAM, SOLD
  0.0336 BTC = $2,000.00, BOUGHT 1.2083 ETH = $1,995.76, ids 18876322 and 13010058
  (6.2 to 3.4)
- Panic Cancel All: CANCELLED 2 (18875928, 18875929)

Demo take 1 (v0.1.0 video): rebalance from the glasses (ids 18755349, 12946991),
guard OCO #639551 (orders 18755386, 18755387), rule changes from Telegram, and Panic
Cancel All.

Guard preview followed by Dismiss was not pressed by hand; it is covered by
`server/test/telegram.test.ts`.

### Main run

The bot started and registered its commands; no chat was linked during that run
(the test user had chat id 0, which sends no pushes).

## Other gaps

- The simulator automation API has no WebView text input, and the WebView ignores
  accessibility value changes, so scripted runs submit the phone pairing form in a
  browser on the same origin. In both demo takes the form inside the simulator was
  filled with real mouse clicks and paste.
- Not forced against the live exchange, covered by unit tests with a scripted
  exchange (`server/test/core.test.ts`): unfilled and partial fills, and request
  timeouts with and without a successful lookup. `PRICE_MOVED` and natural ticket
  expiry are covered by the pure-function and ticket-book tests only.
- The tap dwell, request timeouts and preview abandon are covered by app unit tests
  only. The simulator run taps 1.5 to 2.5 s after each screen appears.
- MARKET sells are sized in base quantity at the latest price, so sell proceeds can
  pass the cap by the slippage of that one order. Only buys have an exchange-enforced limit.
- Binance allows 5 open OCOs per symbol. At the default $2,000 cap that covers about
  $10,000 of one asset; this account holds about $51,000 of BTC, so BTC stays
  "unprotected" after five guard taps. To protect more of one asset, raise the cap
  (up to `/cap 5000`) or use a smaller account.
- The packed `.ehpk` is a simulator build (`http://localhost:3102`). No HTTPS
  backend is deployed, so it cannot link an account on a real phone.
- Real G2 hardware was not used.
