/**
 * JSON file persistence for users, sessions, pairing codes, receipts and
 * drift history. API credentials are encrypted at rest with AES-256-GCM.
 * Writes are synchronous and atomic (temp file + rename); the file is small.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Receipt, Settings } from "../../shared/api.ts";

export const MAX_RECEIPTS = 20;
export const MAX_DRIFT_SAMPLES = 48;
/** Session tokens stop working after this long; the user pairs again. */
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** A pairing code is deleted after this many failed key checks against it. */
export const PAIR_CODE_MAX_MISSES = 5;

export interface UserRecord {
  /** Telegram chat id as a string. One DriftTap user per Telegram chat. */
  id: string;
  chatId: number;
  username: string | null;
  firstName: string | null;
  apiKeyEnc: string;
  apiSecretEnc: string;
  settings: Settings;
  receipts: Receipt[];
  driftHistory: number[];
  /** Watcher de-duplication state. */
  alert: { driftAbove: boolean; unprotected: string[] };
  createdAt: number;
}

export interface PairCode {
  chatId: number;
  username: string | null;
  firstName: string | null;
  expiresAt: number;
  /** Failed pairing attempts that named this code. */
  misses?: number;
}

interface StoreData {
  version: 1;
  users: Record<string, UserRecord>;
  /** sha256(token) -> session. Raw tokens are never stored. */
  sessions: Record<string, { userId: string; createdAt: number }>;
  pairCodes: Record<string, PairCode>;
  telegramOffset: number;
}

function emptyData(): StoreData {
  return { version: 1, users: {}, sessions: {}, pairCodes: {}, telegramOffset: 0 };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class Store {
  readonly #dir: string;
  readonly #file: string;
  readonly #key: Buffer;
  /** True when the AES key is the dev fallback file next to the data, not DRIFTTAP_DATA_KEY. */
  readonly usesFileKey: boolean;
  #data: StoreData = emptyData();
  #mtimeMs = 0;

  constructor(dir: string, envKey = "") {
    this.#dir = dir;
    this.#file = join(dir, "store.json");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.usesFileKey = !envKey;
    this.#key = this.#loadKey(envKey);
    this.#load();
  }

  #loadKey(envKey: string): Buffer {
    if (envKey) return createHash("sha256").update(envKey).digest();
    const keyFile = join(this.#dir, ".key");
    if (existsSync(keyFile)) {
      const key = Buffer.from(readFileSync(keyFile, "utf8").trim(), "hex");
      if (key.length !== 32) throw new Error("server/data/.key is corrupt (expected 32 bytes hex)");
      return key;
    }
    const key = randomBytes(32);
    writeFileSync(keyFile, key.toString("hex"), { mode: 0o600 });
    chmodSync(keyFile, 0o600);
    return key;
  }

  #load(): void {
    if (!existsSync(this.#file)) {
      this.#data = emptyData();
      this.#mtimeMs = 0;
      return;
    }
    this.#data = { ...emptyData(), ...(JSON.parse(readFileSync(this.#file, "utf8")) as StoreData) };
    this.#mtimeMs = statSync(this.#file).mtimeMs;
  }

  #save(): void {
    const tmp = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.#data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.#file);
    this.#mtimeMs = statSync(this.#file).mtimeMs;
  }

  /** Picks up changes written by another process (the dev-only CLI). */
  reloadIfChanged(): void {
    if (!existsSync(this.#file)) return;
    if (statSync(this.#file).mtimeMs !== this.#mtimeMs) this.#load();
  }

  #mutate<T>(fn: (data: StoreData) => T): T {
    this.reloadIfChanged();
    const result = fn(this.#data);
    this.#save();
    return result;
  }

  /* ---------- crypto ---------- */

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(":");
  }

  decrypt(packed: string): string {
    const [version, iv, tag, body] = packed.split(":");
    if (version !== "v1" || !iv || !tag || body === undefined) throw new Error("Unknown ciphertext format");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
  }

  /* ---------- pairing codes ---------- */

  createPairCode(entry: Omit<PairCode, "expiresAt">, ttlMs: number, now = Date.now()): string {
    return this.#mutate((data) => {
      for (const [code, value] of Object.entries(data.pairCodes)) {
        if (value.expiresAt <= now || value.chatId === entry.chatId) delete data.pairCodes[code];
      }
      let code: string;
      do {
        code = String(randomBytes(4).readUInt32BE() % 1_000_000).padStart(6, "0");
      } while (data.pairCodes[code]);
      data.pairCodes[code] = { ...entry, expiresAt: now + ttlMs };
      return code;
    });
  }

  peekPairCode(code: string, now = Date.now()): PairCode | null {
    this.reloadIfChanged();
    const entry = this.#data.pairCodes[code];
    return entry && entry.expiresAt > now ? entry : null;
  }

  /** Counts a failed attempt against a live code and burns the code after too many. */
  missPairCode(code: string): void {
    this.#mutate((data) => {
      const entry = data.pairCodes[code];
      if (!entry) return;
      entry.misses = (entry.misses ?? 0) + 1;
      if (entry.misses >= PAIR_CODE_MAX_MISSES) delete data.pairCodes[code];
    });
  }

  deletePairCode(code: string): void {
    this.#mutate((data) => {
      delete data.pairCodes[code];
    });
  }

  /* ---------- users and sessions ---------- */

  listUsers(): UserRecord[] {
    this.reloadIfChanged();
    return Object.values(this.#data.users);
  }

  getUser(id: string): UserRecord | null {
    this.reloadIfChanged();
    return this.#data.users[id] ?? null;
  }

  getUserByChat(chatId: number): UserRecord | null {
    return this.getUser(String(chatId));
  }

  upsertUser(user: UserRecord): void {
    this.#mutate((data) => {
      data.users[user.id] = user;
    });
  }

  updateUser(id: string, fn: (user: UserRecord) => void): UserRecord | null {
    return this.#mutate((data) => {
      const user = data.users[id];
      if (!user) return null;
      fn(user);
      return user;
    });
  }

  /** Deletes the user, the stored key and every session. */
  deleteUser(id: string): void {
    this.#mutate((data) => {
      delete data.users[id];
      for (const [hash, session] of Object.entries(data.sessions)) {
        if (session.userId === id) delete data.sessions[hash];
      }
    });
  }

  /** Creates the session of a user. Every earlier session of that user stops working. */
  createSession(userId: string, now = Date.now()): string {
    const token = randomBytes(32).toString("base64url");
    this.#mutate((data) => {
      for (const [hash, session] of Object.entries(data.sessions)) {
        if (session.userId === userId || now - session.createdAt > SESSION_MAX_AGE_MS) delete data.sessions[hash];
      }
      data.sessions[hashToken(token)] = { userId, createdAt: now };
    });
    return token;
  }

  userForToken(token: string, now = Date.now()): UserRecord | null {
    if (!token) return null;
    this.reloadIfChanged();
    const session = this.#data.sessions[hashToken(token)];
    if (!session || now - session.createdAt > SESSION_MAX_AGE_MS) return null;
    return this.#data.users[session.userId] ?? null;
  }

  /* ---------- receipts and drift history ---------- */

  addReceipt(userId: string, receipt: Receipt): void {
    this.updateUser(userId, (user) => {
      user.receipts.push(receipt);
      if (user.receipts.length > MAX_RECEIPTS) user.receipts.splice(0, user.receipts.length - MAX_RECEIPTS);
    });
  }

  addDriftSample(userId: string, maxDriftPct: number): void {
    this.updateUser(userId, (user) => {
      user.driftHistory.push(maxDriftPct);
      if (user.driftHistory.length > MAX_DRIFT_SAMPLES) {
        user.driftHistory.splice(0, user.driftHistory.length - MAX_DRIFT_SAMPLES);
      }
    });
  }

  /* ---------- telegram polling offset ---------- */

  get telegramOffset(): number {
    return this.#data.telegramOffset;
  }

  setTelegramOffset(offset: number): void {
    this.#mutate((data) => {
      data.telegramOffset = offset;
    });
  }
}
