/** Loads server/.env (if present) and exposes typed config. Never log these values. */
import { existsSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { resolve } from "node:path";

// Node tries IPv6 and IPv4 in turn and gives each attempt only 250 ms by
// default. On slow routes (api.telegram.org from some networks) every attempt
// times out and fetch fails, so give each address family a realistic window.
setDefaultAutoSelectFamilyAttemptTimeout(2000);

export const SERVER_ROOT = resolve(import.meta.dirname, "..");

const envFile = resolve(SERVER_ROOT, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const PORT_DEFAULT = 3102;

export const config = {
  port: Number(process.env.PORT) || PORT_DEFAULT,
  host: process.env.HOST || "127.0.0.1",
  telegramToken: process.env.TELEGRAM_BOT_TOKEN ?? "",
  botUsername: (process.env.TELEGRAM_BOT_USERNAME ?? "").replace(/^@/, ""),
  dataDir: process.env.DRIFTTAP_DATA_DIR
    ? resolve(process.env.DRIFTTAP_DATA_DIR)
    : resolve(SERVER_ROOT, "data"),
  dataKey: process.env.DRIFTTAP_DATA_KEY ?? "",
  /** Only used by scripts (smoke, dev-pair). End users pair their own key. */
  devApiKey: process.env.BINANCE_TESTNET_API_KEY ?? "",
  devApiSecret: process.env.BINANCE_TESTNET_API_SECRET ?? "",
};

export function log(scope: string, message: string): void {
  console.log(`${new Date().toISOString()} [${scope}] ${message}`);
}
