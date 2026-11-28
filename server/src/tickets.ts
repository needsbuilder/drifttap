/**
 * Two-step write tickets. A preview stores a ticket; execute consumes it.
 * Tickets live in memory only: short TTL, single use, bound to one user.
 */
import { randomBytes } from "node:crypto";
import type { Ticket } from "../../shared/api.ts";
import { AppError } from "./errors.ts";

export const TICKET_TTL_MS = 30_000;

interface Entry {
  userId: string;
  ticket: Ticket;
}

export class TicketBook {
  readonly #entries = new Map<string, Entry>();

  /**
   * Issues a ticket id and expiry for a plan. A user holds at most one live
   * ticket: issuing a new one revokes every earlier ticket of that user, so a
   * plan computed on older balances can never be confirmed after a newer one.
   */
  issue<T extends Ticket>(userId: string, build: (ticketId: string, expiresAt: number) => T, now = Date.now()): T {
    this.#sweep(now);
    this.discardAll(userId);
    const ticketId = randomBytes(8).toString("hex");
    const ticket = build(ticketId, now + TICKET_TTL_MS);
    this.#entries.set(ticketId, { userId, ticket });
    return ticket;
  }

  /**
   * Returns the ticket and removes it, so it can never be used twice.
   * Unknown, expired, foreign or wrong-kind tickets all fail the same way.
   */
  consume<K extends Ticket["kind"]>(
    userId: string,
    ticketId: string,
    kind: K,
    now = Date.now(),
  ): Extract<Ticket, { kind: K }> {
    const entry = this.#entries.get(ticketId);
    if (!entry || entry.userId !== userId || entry.ticket.kind !== kind) {
      throw new AppError("TICKET_EXPIRED", "Ticket not found. Preview again.");
    }
    this.#entries.delete(ticketId);
    if (entry.ticket.expiresAt <= now) {
      throw new AppError("TICKET_EXPIRED", "Ticket expired. Preview again.");
    }
    return entry.ticket as Extract<Ticket, { kind: K }>;
  }

  /** Looks at a ticket without consuming it (Telegram needs the kind to route a confirm). */
  peek(userId: string, ticketId: string): Ticket | null {
    const entry = this.#entries.get(ticketId);
    return entry && entry.userId === userId ? entry.ticket : null;
  }

  discard(userId: string, ticketId: string): void {
    const entry = this.#entries.get(ticketId);
    if (entry && entry.userId === userId) this.#entries.delete(ticketId);
  }

  /** Revokes every ticket of one user (settings changed, an execution ran, unlink). */
  discardAll(userId: string): void {
    for (const [id, entry] of this.#entries) {
      if (entry.userId === userId) this.#entries.delete(id);
    }
  }

  #sweep(now: number): void {
    for (const [id, entry] of this.#entries) {
      if (entry.ticket.expiresAt <= now) this.#entries.delete(id);
    }
  }
}
