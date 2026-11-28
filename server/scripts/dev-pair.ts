/**
 * DEV ONLY. Never deploy or expose this.
 *
 * Pairs a local test user without talking to Telegram, by writing a pairing
 * code straight into the data store and then running the same pairing function
 * the API uses (the key is still validated against the Binance Spot Testnet and
 * encrypted at rest). The server API itself has no way to skip Telegram: this
 * only works for someone with shell access to server/data and server/.env.
 *
 *   npx tsx scripts/dev-pair.ts                    pair chat id 0 (no Telegram pushes)
 *   npx tsx scripts/dev-pair.ts --chat 123456789   pair a real chat id (receipts are pushed there)
 *   npx tsx scripts/dev-pair.ts --code-only        only create the code, then POST /api/pair yourself
 *
 * A running server picks up the change on its next request (it reloads the
 * store file when another process wrote it).
 */
import { Core, PAIR_CODE_TTL_MS } from "../src/core.ts";
import { config } from "../src/env.ts";
import { Store } from "../src/store.ts";
import { TicketBook } from "../src/tickets.ts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production") throw new Error("dev-pair is disabled in production");
  const chatId = Number(arg("--chat") ?? 0);
  if (!Number.isSafeInteger(chatId)) throw new Error("--chat must be a numeric Telegram chat id");

  const store = new Store(config.dataDir, config.dataKey);
  const code = store.createPairCode({ chatId, username: "dev", firstName: "Dev" }, PAIR_CODE_TTL_MS);
  if (process.argv.includes("--code-only")) {
    console.log(JSON.stringify({ devOnly: true, chatId, code }));
    return;
  }
  if (!config.devApiKey || !config.devApiSecret) {
    throw new Error("Set BINANCE_TESTNET_API_KEY and BINANCE_TESTNET_API_SECRET in server/.env");
  }
  const core = new Core(store, new TicketBook());
  const result = await core.pair(code, config.devApiKey, config.devApiSecret);
  // The session token is a local dev credential; printing it is the point of this script.
  console.log(JSON.stringify({ devOnly: true, chatId, token: result.token }));
}

main().catch((error: Error) => {
  console.error(`dev-pair failed: ${error.message}`);
  process.exit(1);
});
