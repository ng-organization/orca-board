import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";

/** Longest age of a terminal snapshot that may still be used to judge account load. */
export const ACCOUNT_SNAPSHOT_MAX_AGE_MS = 30_000;
/** A reservation bound to a terminal is physically reclaimed this long after binding (>> snapshot max age). */
export const ACCOUNT_BOUND_RECLAIM_MS = 180_000;
/** A reservation that never got bound to a terminal is cleaned up (with a warning) after this long. */
export const ACCOUNT_UNBOUND_MAX_MS = 900_000;

export interface AccountReservation {
  bind(terminalAddress: string): void;
  release(): void;
}

export interface AccountSnapshot {
  readonly capturedAtMs: number;
  readonly terminals: readonly HerdrTerminal[];
}

export interface ReservedAccountLoad {
  readonly identityKey: string;
  readonly machineKey: string;
}

interface ReservationEntry {
  readonly identityKey: string;
  readonly machineKey: string;
  readonly createdAtMs: number;
  address: string | null;
  boundAtMs: number | null;
}

/**
 * In-memory account reservations closing the gap between "account picked" and "terminal visible in the
 * next terminal snapshot". Bound reservations are never deleted because some other group fetched a newer
 * snapshot; they are only skipped when counting against a snapshot that provably already contains them.
 */
export class AccountReservationRegistry {
  private readonly entries = new Set<ReservationEntry>();
  private readonly now: () => number;
  private readonly logger: Pick<ServerLogger, "warn"> | undefined;

  constructor(now: () => number, logger?: Pick<ServerLogger, "warn">) {
    this.now = now;
    this.logger = logger;
  }

  reserve(identityKey: string, machineKey: string): AccountReservation {
    const entry: ReservationEntry = { identityKey, machineKey, createdAtMs: this.now(), address: null, boundAtMs: null };
    this.entries.add(entry);
    return {
      bind: (terminalAddress: string): void => {
        entry.address = terminalAddress;
        entry.boundAtMs = this.now();
      },
      release: (): void => {
        if (entry.address === null) this.entries.delete(entry);
      },
    };
  }

  /** Drops reservations of a terminal that has finished or been removed. */
  releaseAddress(terminalAddress: string): void {
    for (const entry of [...this.entries]) {
      if (entry.address === terminalAddress) this.entries.delete(entry);
    }
  }

  size(): number {
    return this.entries.size;
  }

  /** Reservations that still count as load when judging against `snapshot`. */
  countedAgainst(snapshot: AccountSnapshot): readonly ReservedAccountLoad[] {
    this.reclaimExpired();
    const present = new Set(snapshot.terminals.map((terminal) => terminal.address));
    const counted: ReservedAccountLoad[] = [];
    for (const entry of this.entries) {
      const alreadyInSnapshot =
        entry.address !== null &&
        entry.boundAtMs !== null &&
        snapshot.capturedAtMs >= entry.boundAtMs &&
        present.has(entry.address);
      if (!alreadyInSnapshot) counted.push({ identityKey: entry.identityKey, machineKey: entry.machineKey });
    }
    return counted;
  }

  private reclaimExpired(): void {
    const nowMs = this.now();
    for (const entry of [...this.entries]) {
      if (entry.boundAtMs !== null) {
        if (nowMs - entry.boundAtMs >= ACCOUNT_BOUND_RECLAIM_MS) this.entries.delete(entry);
      } else if (nowMs - entry.createdAtMs >= ACCOUNT_UNBOUND_MAX_MS) {
        this.entries.delete(entry);
        this.logger?.warn("account_reservation_unbound_expired", { ageMs: nowMs - entry.createdAtMs });
      }
    }
  }
}
