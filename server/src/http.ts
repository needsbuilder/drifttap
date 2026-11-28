/** HTTP API, exactly per shared/api.ts. */
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import type {
  ExecuteRequest,
  GuardPreviewRequest,
  HealthResponse,
  OkResponse,
  PairRequest,
} from "../../shared/api.ts";
import type { Core } from "./core.ts";
import { log } from "./env.ts";
import { AppError, toAppError } from "./errors.ts";
import type { UserRecord } from "./store.ts";

const PAIR_WINDOW_MS = 10 * 60_000;
const PAIR_MAX_FAILS_PER_IP = 8;

/**
 * Sliding-window limiter for /api/pair. Only FAILED attempts count, per client
 * address. There is no global ceiling on purpose: a shared counter would let
 * one client lock everybody out. Guessing is bounded per address here and per
 * code in the store (a code burns after a few rejected keys).
 *
 * The address is the socket peer. Behind a reverse proxy or tunnel every user
 * shares that one address, so put the per-client limit on the proxy there.
 */
export class PairLimiter {
  readonly #fails = new Map<string, number[]>();

  #recent(ip: string, now: number): number[] {
    return (this.#fails.get(ip) ?? []).filter((t) => now - t < PAIR_WINDOW_MS);
  }

  /** True when this address may try again. */
  allowed(ip: string, now = Date.now()): boolean {
    const mine = this.#recent(ip, now);
    if (mine.length === 0) this.#fails.delete(ip);
    else this.#fails.set(ip, mine);
    return mine.length < PAIR_MAX_FAILS_PER_IP;
  }

  fail(ip: string, now = Date.now()): void {
    this.#fails.set(ip, [...this.#recent(ip, now), now]);
  }
}

type Env = { Variables: { user: UserRecord } };

async function readJson<T>(c: Context): Promise<Partial<T>> {
  const body: unknown = await c.req.json().catch(() => ({}));
  return body && typeof body === "object" ? (body as Partial<T>) : {};
}

export function createApp(core: Core, botUsername: string): Hono<Env> {
  const app = new Hono<Env>();
  const limiter = new PairLimiter();

  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Authorization", "Content-Type"],
      maxAge: 600,
    }),
  );

  app.onError((error, c) => {
    const appError = toAppError(error);
    if (appError.code === "INTERNAL") log("http", `${c.req.method} ${c.req.path}: ${(error as Error).name}`);
    return c.json(appError.toBody(), appError.status as 400);
  });
  app.notFound((c) => c.json(new AppError("BAD_REQUEST", "Unknown route").toBody(), 404));

  app.get("/api/health", (c) => {
    const body: HealthResponse = { ok: true, exchange: "binance-spot-testnet", botUsername };
    return c.json(body);
  });

  app.post("/api/pair", async (c) => {
    let ip = "unknown";
    try {
      ip = getConnInfo(c).remote.address ?? "unknown";
    } catch {
      // No socket info (tests): fall back to one shared bucket.
    }
    if (!limiter.allowed(ip)) {
      throw new AppError("BAD_REQUEST", "Too many pairing attempts. Wait a few minutes.", 429);
    }
    try {
      const body = await readJson<PairRequest>(c);
      const code = typeof body.code === "string" ? body.code.trim() : "";
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      const apiSecret = typeof body.apiSecret === "string" ? body.apiSecret.trim() : "";
      if (!code || !apiKey || !apiSecret) throw new AppError("BAD_REQUEST", "code, apiKey and apiSecret are required");
      return c.json(await core.pair(code, apiKey, apiSecret));
    } catch (error) {
      // Exchange outages are not the client's fault and do not count.
      const code = toAppError(error).code;
      if (code !== "EXCHANGE_ERROR" && code !== "INTERNAL") limiter.fail(ip);
      throw error;
    }
  });

  // Everything below requires a session token.
  app.use("/api/*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const user = core.store.userForToken(token);
    if (!user) throw new AppError("UNAUTHORIZED", "Missing or invalid session token");
    c.set("user", user);
    await next();
  });

  app.post("/api/unpair", (c) => {
    core.unpair(c.get("user"));
    const body: OkResponse = { ok: true };
    return c.json(body);
  });

  app.get("/api/state", async (c) => c.json(await core.state(c.get("user"))));

  app.post("/api/rebalance/preview", async (c) => c.json(await core.previewRebalance(c.get("user"))));

  app.post("/api/guard/preview", async (c) => {
    const body = await readJson<GuardPreviewRequest>(c);
    if (body.asset !== undefined && typeof body.asset !== "string") {
      throw new AppError("BAD_REQUEST", "asset must be a string");
    }
    return c.json(await core.previewGuard(c.get("user"), body.asset));
  });

  const ticketIdOf = async (c: Context): Promise<string> => {
    const body = await readJson<ExecuteRequest>(c);
    if (typeof body.ticketId !== "string" || body.ticketId.length === 0) {
      throw new AppError("BAD_REQUEST", "ticketId is required");
    }
    return body.ticketId;
  };

  app.post("/api/rebalance/execute", async (c) =>
    c.json(await core.executeRebalance(c.get("user"), await ticketIdOf(c), "GLASSES")),
  );

  app.post("/api/guard/execute", async (c) =>
    c.json(await core.executeGuard(c.get("user"), await ticketIdOf(c), "GLASSES")),
  );

  app.post("/api/orders/cancel-all", async (c) => c.json(await core.cancelAll(c.get("user"), "GLASSES")));

  return app;
}
