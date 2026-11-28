/** DriftTap backend entry point: HTTP API + Telegram bot + background watcher. */
import { serve } from "@hono/node-server";
import { BINANCE_BASE, syncTime } from "./binance.ts";
import { Core } from "./core.ts";
import { config, log } from "./env.ts";
import { createApp } from "./http.ts";
import { Store } from "./store.ts";
import { TelegramBot } from "./telegram.ts";
import { TicketBook } from "./tickets.ts";
import { Watcher } from "./watcher.ts";

const store = new Store(config.dataDir, config.dataKey);
const core = new Core(store, new TicketBook());
const bot = new TelegramBot(config.telegramToken, core);
const watcher = new Watcher(core, (user, html) => bot.alert(user, html));

core.onReceipt = (user, receipt) => bot.pushReceipt(user, receipt);

const app = createApp(core, config.botUsername);
if (store.usesFileKey) {
  log("store", "DRIFTTAP_DATA_KEY is not set: using the dev fallback key file in the data directory. Set it for any hosted deployment.");
}
// Loopback only by default. Set HOST (for example 0.0.0.0) behind an HTTPS proxy.
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  log("http", `listening on http://${config.host}:${info.port} (exchange: ${BINANCE_BASE})`);
});

void syncTime().catch(() => log("binance", "initial time sync failed, will retry on first request"));
void bot.start();
watcher.start();

function shutdown(): void {
  watcher.stop();
  bot.stop();
  server.close();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
