# DriftTap demo runbook

## How the submitted video was made

The video in the v0.1.0 release is one live take, recorded on 2026-11-29 KST. Three
sources were captured at the same time with timestamps: the glasses framebuffer and
the phone page through the simulator automation API, and the Telegram desktop window
with `screencapture -l`. The take was then cut and composed into 1920x1080; parts
where the clock had to run (glasses polling, the watcher interval) are sped up, and
the video says so on screen ("Sped up 1.8x"). The API key field is blurred; the
secret field is masked by the page itself. The voiceover is AI generated with
ElevenLabs (`eleven_v4`). Every order, receipt and alert in it is real testnet
activity (ids in `docs/E2E.md`).


Target length 2:40 (hard limit 3:00). Everything on screen is live: the Even Hub
simulator, the real backend, the real Binance Spot Testnet and a real Telegram chat.
AI voiceover is fine; the run itself must be real.

Organiser checklist and where each item is covered:

| Requirement | Shot |
| --- | --- |
| One everyday moment, start to finish | 1, then 4 to 8 |
| Live run with real data in the simulator | 4 to 8 |
| Account connection shown step by step | 3 |
| What it does that built-in Even AI cannot, in one sentence | 2 |

## Screen layout to record

Record one screen with three windows side by side:

- left: the simulator **Browser** window (the phone page),
- middle: the simulator **Glasses Display** window,
- right: the **Telegram** desktop app on the chat with `@drifttap_g2_bot`.

Keep a small terminal running `npm --prefix app run keys` out of frame (or
minimised). Its keys drive the glasses: Space tap, `d` double tap, Up and Down
scroll. Click the terminal before pressing keys.

Recording options: QuickTime (File > New Screen Recording) or

```bash
ffmpeg -f avfoundation -framerate 30 -capture_cursor 1 -i "1:none" -c:v libx264 -crf 18 -pix_fmt yuv420p raw-take.mp4
```

(`ffmpeg -f avfoundation -list_devices true -i ""` lists the screen index.)
For a pixel-sharp HUD insert, run `npm --prefix app run capture -- <dir outside the repo> --seconds 180 --mp4 hud.mp4`
at the same time: it saves the glasses framebuffer at 10 fps and writes a 2x mp4
(1152x576, nearest neighbour).

## Pre-flight (about 5 minutes, off camera)

1. Start the stack, each in its own terminal:

   ```bash
   npm run start:server
   npm run dev:app
   ```

2. The Telegram chat must already be linked once (it is: chat `@ybgwon96`).
   Do **not** send `/unlink` before a take: unlinking deletes the user and resets
   the rules to defaults. Pairing again from the same chat keeps the rules.

3. Set the demo rules in Telegram:

   ```
   /target BTC 50 ETH 30 USDT 20
   /guard 2 4
   /cap 5000
   ```

   Why `/cap 5000`: with the default $2,000 cap the current account needs four
   taps to get back in band. At $5,000 one tap does it (measured 2026-11-29: max
   drift 11.1 pts before, 4.0 pts projected after, band 5). The cap is still a
   hard per-order limit, which the ticket shows.

4. Press **Panic Cancel All** in Telegram so the ORDERS screen starts empty.

5. Check the starting point (read only, places nothing):

   ```bash
   cd server && DRIFTTAP_TOKEN=<any live session of that chat> npx tsx scripts/whatif.ts
   ```

   You want "Taps 1 (ends in band)" and a max drift above 8. If the portfolio is
   already in band, run the reset below first. (Without a CLI token, look at the
   DRIFT screen: it must say REBALANCE READY with a drift above 8.)

6. Start the simulator **without** a session so it opens on the connect screen:

   ```bash
   evenhub-simulator "http://localhost:5174/?token=" --automation-port 9899
   ```

   Then `npm --prefix app run keys` in another terminal.

7. Have the Binance Spot Testnet API key and secret ready to paste (Bitwarden
   item "DriftTap hackathon"). Do not show them on screen: paste into the fields,
   which mask the secret, and keep the key field out of the zoomed crop.

## Shots

| # | Time | On screen | Voiceover |
| --- | --- | --- | --- |
| 1 | 0:00 to 0:12 | Glasses window on the connect screen; title "DriftTap" | "I keep a simple rule for my crypto: half Bitcoin, thirty percent Ether, twenty percent cash. Then the market moves while I'm away from my desk." |
| 2 | 0:12 to 0:24 | Text card with the sentence | "Built-in Even AI can only read out public market prices, whereas DriftTap connects to your real exchange balances, calculates rule-based rebalance and protective OCO tickets with hard safety caps, executes them on Binance Spot Testnet in two taps, and syncs live receipts and panic controls to Telegram." |
| 3 | 0:24 to 0:55 | Telegram: send `/start`, the bot answers with a 6-digit code. Phone page: type the code, paste the testnet key and secret, press Connect. Phone page switches to "Connected"; the glasses switch from the connect screen to DRIFT | "Setup takes one minute. I send start to the DriftTap bot and get a pairing code. On the phone page I enter the code and a Binance testnet key. The key goes to the backend once and never lives on the glasses. Now the glasses are linked." |
| 4 | 0:55 to 1:07 | Glasses: DRIFT. Bars with target ticks, max drift above the band, REBALANCE READY | "One glance: Bitcoin is well above its fifty percent target, Ether is below. That is real balance data from my exchange account." |
| 5 | 1:07 to 1:35 | Space: rebalance ticket (SELL BTC, BUY ETH, cap $5,000 per order, drift before and after, countdown). Pause 3 s. Space again: receipt with fills and order ids. Telegram: receipt message arrives. Glasses return to DRIFT, now IN BAND | "One tap builds the ticket on the server: exact sizes, rounded to the exchange's lot rules, every order under my cap. Nothing is sent yet. A second tap sends it. Filled on Binance testnet, and the receipt is already in Telegram." |
| 6 | 1:35 to 1:58 | Down: GUARD shows BTC and ETH as UNPROTECTED with stop and take prices from the rule. Space: OCO ticket (stop -2%, take +4%). Space again: receipt "OCO placed". Telegram receipt | "Next screen: positions without a protective order. One tap prepares a stop-loss and take-profit pair from my rule, minus two and plus four percent. Second tap places it on the exchange." |
| 7 | 1:58 to 2:12 | Telegram: send `/guard 3 6`. Glasses GUARD rule line changes to STOP -3% TAKE +6% within 10 s | "Rules live in Telegram. I widen the guard to three and six percent, and the glasses pick it up on their own." |
| 8 | 2:12 to 2:35 | Telegram: send `/target BTC 45 ETH 35 USDT 20`; the glasses DRIFT screen shows REBALANCE READY again and the bot posts a drift alert with buttons (cut the wait, up to 60 s). Down to ORDERS on the glasses, showing the open OCO. Telegram: press **Panic Cancel All**; receipt arrives and the ORDERS screen empties | "When the app is closed, the backend keeps watching and alerts me in Telegram. And if anything feels wrong, one button cancels every open order on the account." |
| 9 | 2:35 to 2:48 | Glasses DRIFT; end card with the repo URL `github.com/needsbuilder/drifttap` and "Binance Spot Testnet only. Rule-based, no investment advice." | "DriftTap. Glance, tap, tap. Testnet only, hard caps, single-use tickets, and no predictions: it only applies the rules you set." |

Measured on 2026-11-29 with `app/scripts/demo.mjs --auto`: a ticket appears
under a second after the first tap, the second tap to receipt took 0.7 s for both
the rebalance and the guard, and Telegram receipts were sent without errors.
The glasses poll the backend every 10 s, so a rule change from Telegram shows up
within about 11 s (shot 7). The watcher runs every 60 s, so the alert in shot 8
can take up to a minute: keep recording and cut.

## Reset between takes

After a take the portfolio is in band and holds an OCO. To get back to the
starting point (BTC heavy, drift above 8) using the product itself:

1. Telegram: **Panic Cancel All**.
2. Telegram: `/target BTC 62 ETH 24 USDT 14`, then **Rebalance**, then **Confirm**
   (repeat Rebalance and Confirm until the bot says the portfolio is in band).
3. Telegram: `/target BTC 50 ETH 30 USDT 20` and `/guard 2 4`.
4. Close the simulator (quit the "Glasses Display" app window, or kill the
   `sim-darwin-arm64/bin/evenhub-simulator` process: killing only the `node`
   wrapper leaves the simulator holding port 9899) and start it again with
   `?token=` as in pre-flight step 6.

## Scripted alternative

`app/scripts/demo.mjs` performs the glasses side with human pacing and logs the
measured timings. It reads `GET /api/state` to know when a receipt landed, so it
needs a session token, which means the simulator must have been started with
`?token=<that session>` (dev builds only). Use it for rehearsals and for the
glasses-only inserts; for the take with the on-camera connection, use the
keyboard remote (`npm --prefix app run keys`).

```bash
DRIFTTAP_TOKEN=<session> npm --prefix app run demo -- --acts glance,rebalance,guard,rule,panic
```
