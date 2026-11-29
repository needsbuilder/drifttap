# DriftTap demo runbook

## How the submitted video was made

The video in the v0.1.1 release is one live take ("take 2"), recorded on
2026-11-29 KST; an earlier take is in v0.1.0. Three sources were captured at the
same time with timestamps: the glasses framebuffer and the phone page through the
simulator automation API, and the Telegram desktop window with `screencapture -l`.
The take was then cut and composed into 1920x1080 (`demo/edit.py`); parts where the
clock had to run (setup, glasses polling, the watcher interval) are sped up, and the
video says so on screen ("Sped up 1.6x"). The API key field is blurred; the secret
field is masked by the page itself. In the connect shot the page shows "Paste both
the testnet API key and the secret.": the first paste of the key did not land, the
form said so, and the take went on. The voiceover is AI generated with ElevenLabs
(`eleven_v4`). Every order, receipt and alert in it is real testnet activity (ids in
`docs/E2E.md`).

Submitted video: 2:14 (hard limit 3:00). Everything on screen is live: the Even Hub
simulator, the real backend, the real Binance Spot Testnet and a real Telegram chat.
AI voiceover is fine; the run itself must be real.

Organiser checklist and where each item is covered:

| Requirement | Shot |
| --- | --- |
| One everyday moment, start to finish | 01, then 04 to 09 |
| Live run with real data in the simulator | 04 to 08 |
| Account connection shown step by step | 03 |
| What it does that built-in Even AI cannot, in one sentence | 02 |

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

2. Shape the starting portfolio from the linked Telegram chat, using the product
   itself:

   ```
   /target BTC 57 ETH 24 USDT 19
   /cap 5000
   ```

   then **Rebalance** and **Confirm** (repeat until the bot says the portfolio is in
   band). Measured against the default 50/30/20 this leaves BTC about 7 points over
   and ETH about 6 under, and one tap at the default $2,000 cap brings it back in
   band (in the submitted take: max drift 7.0 before, 4.2 after, band 5).

3. Press **Panic Cancel All** so the ORDERS screen starts empty.

4. Optional check while the chat is still linked (read only, places nothing):

   ```bash
   cd server && DRIFTTAP_TOKEN=<any live session of that chat> npx tsx scripts/whatif.ts --target "BTC 50 ETH 30 USDT 20" --cap 2000
   ```

   You want "Taps 1 (ends in band)" and a max drift between 5 and about 7.5.

5. Send `/unlink`. The take starts with pairing, and a new pairing starts from the
   default rules: targets 50/30/20, guard -2% / +4%, cap $2,000 per order. Those are
   the rules the take uses, so nothing has to be set off camera.

6. Switch the Telegram app to English for the take (open `tg://setlanguage?lang=en`
   and press Apply), and back afterwards.

7. Start the simulator **without** a session so it opens on the connect screen:

   ```bash
   evenhub-simulator "http://localhost:5174/?token=" --automation-port 9899
   ```

   Then `npm --prefix app run keys` in another terminal.

8. Have the Binance Spot Testnet API key and secret ready to paste from your
   password manager. The secret field masks its value; the key field does not, so
   blur it in the edit or keep it out of the crop.

## Shots (as in the submitted video, 2:14)

| # | Time | On screen | Voiceover |
| --- | --- | --- | --- |
| 01 | 0:00 | Cold open: the DRIFT screen alone, live account data, REBALANCE READY at 7.0 points | "I keep a simple rule for my crypto. Half Bitcoin, thirty percent Ether, twenty percent cash. Then the market moves while I'm away from my desk." |
| 02 | 0:10 | The same live glasses view with the Even AI sentence | "Built-in Even AI can only read out public market prices, whereas DriftTap connects to your own exchange account, calculates rule-based rebalance and protective OCO tickets with hard safety caps, executes them on Binance Spot Testnet in two taps, and syncs live receipts and panic controls to Telegram." |
| 03 | 0:29 | Telegram /start gives a pairing code; on the phone page in the simulator the code, the testnet key (blurred) and the secret (masked) are pasted; Connect; the glasses switch from the connect screen to DRIFT (sped up 1.6x) | "Setup takes a minute. I send start to the DriftTap bot and get a pairing code. On the phone page, I enter the code and a Binance testnet key. The key goes to the backend once, and never lives on the glasses. Now the glasses are linked." |
| 04 | 0:45 | DRIFT glance with the default rules | "One glance. Bitcoin is well above its fifty percent target, and Ether is below. This is live balance data from my testnet account." |
| 05 | 0:55 | Tap: rebalance ticket (SELL BTC, BUY ETH, $2,000 per order, 7.0 to 4.2 points, LAST STEP); tap again: receipt; the Telegram receipt arrives; DRIFT shows IN BAND | "One tap builds the ticket on the server. Exact sizes, rounded to the exchange's lot rules, and no order above my two thousand dollar cap. Nothing is sent yet. A second tap sends it. Filled on Binance testnet, back in band, and the receipt is already in Telegram." |
| 06 | 1:13 | Scroll to GUARD; tap: OCO ticket (stop -2%, take +4%, CAPPED BY ORDER CAP); tap again: OCO placed; Telegram receipt | "Next screen: positions without a protective order. One tap prepares a stop-loss and take-profit pair from my rule, minus two and plus four percent, sized under the same cap. The second tap places it on the exchange." |
| 07a | 1:28 | Telegram /target BTC 48 ETH 32 USDT 20; the glasses show REBALANCE READY at 6.2; the watcher's drift alert arrives in Telegram | "Rules live in Telegram. When I change my targets, the glasses update by themselves. The backend keeps watching, even with the app closed, and alerts me in Telegram." |
| 07t | 1:40 | Rebalance under the alert: Telegram preview (6.2 to 3.4 points, capped at $2,000); Confirm; receipt; the glasses show IN BAND (sped up 1.4x) | "Away from the glasses, Telegram runs the same two steps. Rebalance shows the exact orders, Confirm sends them, and the glasses are back in band." |
| 08 | 1:52 | Scroll to ORDERS (one OCO open); Panic Cancel All in Telegram; the ORDERS screen empties (sped up 1.7x) | "And if anything feels wrong, one button in Telegram cancels every open order on the account." |
| 09 | 2:01 | Back to DRIFT, then the end card with the repository URL | "DriftTap. Glance, tap, tap. Testnet only, hard caps, single-use tickets, and no predictions. It only applies the rules you set." |

The voiceover files are generated from `demo/vo/lines.json`; `demo/edit.py` maps each shot to time ranges of the take.

## Reset between takes

After a take the portfolio is in band and the chat is linked with the take's rules.
Pair the phone page again if needed, then repeat pre-flight steps 2 to 5 (shape,
Panic Cancel All, `/unlink`). Close the simulator (quit the "Glasses Display" app
window, or kill the `sim-darwin-arm64/bin/evenhub-simulator` process: killing only
the `node` wrapper leaves the simulator holding port 9899) and start it again with
`?token=` as in pre-flight step 7.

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
