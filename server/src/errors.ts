import type { ApiError, ApiErrorCode } from "../../shared/api.ts";
import { BinanceError } from "./binance.ts";

const STATUS: Record<ApiErrorCode, number> = {
  UNAUTHORIZED: 401,
  BAD_REQUEST: 400,
  PAIR_CODE_INVALID: 400,
  BINANCE_KEY_INVALID: 400,
  TICKET_EXPIRED: 410,
  PRICE_MOVED: 409,
  NOTHING_TO_DO: 409,
  CAP_EXCEEDED: 409,
  EXCHANGE_ERROR: 502,
  INTERNAL: 500,
};

export class AppError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  constructor(code: ApiErrorCode, message: string, status?: number) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status ?? STATUS[code];
  }
  toBody(): ApiError {
    return { error: { code: this.code, message: this.message } };
  }
}

/** Normalizes anything thrown into an AppError. Messages never contain credentials. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof BinanceError) {
    if (error.isAuth) {
      return new AppError("BINANCE_KEY_INVALID", "Binance testnet rejected the API key. Pair again.");
    }
    return new AppError("EXCHANGE_ERROR", `Binance: ${error.message}`);
  }
  return new AppError("INTERNAL", "Internal error");
}
