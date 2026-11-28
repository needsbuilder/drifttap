// Typed client for the DriftTap backend (contract: shared/api.ts).

import type {
  ApiError,
  ApiErrorCode,
  CancelAllResponse,
  ExecuteResponse,
  GuardPreviewRequest,
  GuardTicket,
  HealthResponse,
  OkResponse,
  PairRequest,
  PairResponse,
  RebalanceTicket,
  StateResponse,
} from "../../shared/api";
import { READ_TIMEOUT_MS, WRITE_TIMEOUT_MS } from "./config";

export type FailureCode = ApiErrorCode | "NETWORK";

export class ApiFailure extends Error {
  constructor(
    readonly code: FailureCode,
    message: string,
    readonly status = 0,
  ) {
    super(message);
    this.name = "ApiFailure";
  }
}

export function toFailure(err: unknown): ApiFailure {
  if (err instanceof ApiFailure) return err;
  return new ApiFailure("INTERNAL", err instanceof Error ? err.message : "Unexpected error");
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface Api {
  health(): Promise<HealthResponse>;
  pair(body: PairRequest): Promise<PairResponse>;
  unpair(): Promise<OkResponse>;
  state(): Promise<StateResponse>;
  previewRebalance(): Promise<RebalanceTicket>;
  executeRebalance(ticketId: string): Promise<ExecuteResponse>;
  previewGuard(body?: GuardPreviewRequest): Promise<GuardTicket>;
  executeGuard(ticketId: string): Promise<ExecuteResponse>;
  cancelAll(): Promise<CancelAllResponse>;
}

export interface ApiTimeouts {
  read: number;
  write: number;
}

export function createApi(
  base: string,
  getToken: () => string | null,
  fetchImpl: FetchLike = (i, o) => fetch(i, o),
  timeouts: ApiTimeouts = { read: READ_TIMEOUT_MS, write: WRITE_TIMEOUT_MS },
): Api {
  /** `write` marks the calls that can place or cancel orders. */
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown, auth = true, write = false): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth) {
      const token = getToken();
      if (!token) throw new ApiFailure("UNAUTHORIZED", "Not linked", 401);
      headers.Authorization = `Bearer ${token}`;
    }
    // Every request has a deadline: a stalled connection must never leave the
    // glasses stuck on PREVIEWING... or SENDING...
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), write ? timeouts.write : timeouts.read);
    let res: Response;
    let json: unknown = null;
    try {
      res = await fetchImpl(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: abort.signal,
      });
      try {
        json = await res.json();
      } catch (err) {
        if (abort.signal.aborted) throw err;
        /* not JSON: handled below */
      }
    } catch {
      throw new ApiFailure(
        "NETWORK",
        write
          ? "No answer from the backend. The order may or may not have been sent. Check Orders."
          : "Cannot reach the DriftTap backend",
      );
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const e = (json as ApiError | null)?.error;
      throw new ApiFailure(e?.code ?? "INTERNAL", e?.message ?? `HTTP ${res.status}`, res.status);
    }
    if (json === null) throw new ApiFailure("INTERNAL", "Empty response", res.status);
    return json as T;
  }

  return {
    health: () => call("GET", "/api/health", undefined, false),
    pair: (body) => call("POST", "/api/pair", body, false),
    unpair: () => call("POST", "/api/unpair"),
    state: () => call("GET", "/api/state"),
    previewRebalance: () => call("POST", "/api/rebalance/preview"),
    executeRebalance: (ticketId) => call("POST", "/api/rebalance/execute", { ticketId }, true, true),
    previewGuard: (body = {}) => call("POST", "/api/guard/preview", body),
    executeGuard: (ticketId) => call("POST", "/api/guard/execute", { ticketId }, true, true),
    cancelAll: () => call("POST", "/api/orders/cancel-all", undefined, true, true),
  };
}
