# DriftTap: DoraHacks submission text

## Tagline

Glance at your portfolio drift on G2, fix it in two taps, and get the receipt in Telegram.

## Description

**Problem.** A portfolio drifts away from its target weights while you are busy. Fixing it means taking out a phone, working out sizes and typing numbers. Speaking quantities aloud to glasses is slow and error-prone.

**Who it is for.** People who keep a rule-based allocation on an exchange (for example BTC 50 / ETH 30 / USDT 20).

**How it works.** You link once: send `/start` to the Telegram bot, then enter the pairing code and a Binance Spot Testnet API key on the phone page. The G2 HUD shows each asset's weight against its target and the largest drift. One tap asks the backend for a ticket: the exact orders, built on the server from live balances and your rules. A second tap sends it. A second screen places a stop and take-profit OCO the same way. Every order is capped (default $2,000), tickets are single use and expire in 30 seconds, and the client never sends a symbol, quantity or price. Receipts go to Telegram with Rebalance, Guard and Panic Cancel All buttons, and a background watcher sends an alert when drift leaves your band. Rules are set with `/target`, `/guard` and `/cap`.

Built-in Even AI can only read out public market prices. DriftTap reads your own balances and executes capped, rule-based tickets.

**Tracks.** Main: 03 Exchanges & Stocks (Binance Spot Testnet). Also: Best Telegram Integration.

Testnet only. No funds are held and nothing here is investment advice.
