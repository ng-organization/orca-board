import { randomBytes, randomUUID } from "node:crypto";
import {
  MAX_ASKPASS_PASSWORD_BYTES,
  type AskpassCommand,
  type AskpassOutcome,
} from "@orca-board/host-runtime";
import type {
  AskpassClaimPeer,
  AskpassInitiatorPeer,
  AskpassSocketService,
} from "../adapters/askpass-socket-server.ts";
import type { ServerLogger } from "../adapters/logger.ts";

const MAX_PENDING_REQUESTS = 20;
const KEEP_OUTCOME_MS = 60_000;
/** NUL, line feed, carriage return: sudo reads one line, so any of these would cut the password short. */
const FORBIDDEN_PASSWORD_BYTES = [0x00, 0x0a, 0x0d] as const;

export interface AskpassPendingRequest extends AskpassCommand {
  readonly requestId: string;
  readonly prompt: string;
  /** Which password prompt of the same command this is, from 1. */
  readonly attempt: number;
  readonly requestedAt: string;
  readonly expiresAt: string;
}

export interface AskpassPendingList {
  readonly serverTime: string;
  readonly requests: readonly AskpassPendingRequest[];
}

export interface AskpassNotPending {
  readonly ok: false;
  readonly code: "ASKPASS_REQUEST_NOT_PENDING";
  readonly reason: AskpassOutcome | "unknown";
}

export type AskpassRejectResult = { readonly ok: true } | AskpassNotPending;
export type AskpassApproveResult = AskpassRejectResult | { readonly ok: false; readonly code: "INVALID_PASSWORD" };

export interface AskpassChange {
  readonly changeKind: "registered" | AskpassOutcome;
  readonly requestId: string;
  readonly pendingCount: number;
}

export interface AskpassServiceOptions {
  readonly ttlMs: number;
  readonly logger: ServerLogger;
  readonly now?: () => Date;
  readonly onChanged?: (change: AskpassChange) => void;
}

export interface AskpassService extends AskpassSocketService {
  /** Longest-waiting first. */
  listPending(): AskpassPendingList;
  /**
   * Takes over the buffer: every byte of it is zero once the returned promise settles.
   * Do not build it with Buffer.alloc when it is short (64 bytes or less): one more copy was seen to
   * stay in memory after the wipe. Buffer.from leaves none.
   */
  approve(requestId: string, password: Buffer): Promise<AskpassApproveResult>;
  reject(requestId: string): Promise<AskpassRejectResult>;
  close(): void;
}

interface Session {
  readonly command: AskpassCommand;
  readonly peer: AskpassInitiatorPeer;
  attempts: number;
  request: OpenRequest | null;
}

interface OpenRequest {
  readonly view: AskpassPendingRequest;
  readonly expiresAtMs: number;
  readonly session: Session;
  readonly peer: AskpassClaimPeer;
  readonly expiryTimer: NodeJS.Timeout;
  /** Set once approved: from then on only the result of the write decides the outcome. */
  delivery: Promise<AskpassOutcome> | null;
}

function notPending(reason: AskpassOutcome | "unknown"): AskpassNotPending {
  return { ok: false, code: "ASKPASS_REQUEST_NOT_PENDING", reason };
}

function isAcceptablePassword(password: Buffer): boolean {
  return password.length >= 1
    && password.length <= MAX_ASKPASS_PASSWORD_BYTES
    && !FORBIDDEN_PASSWORD_BYTES.some((byte) => password.includes(byte));
}

/**
 * One-time password requests, held in memory only. A request leaves `requests` exactly once, in
 * settle(); whichever of approval, rejection, expiry or disconnect gets there first decides it.
 */
class InMemoryAskpassService implements AskpassService {
  private readonly ttlMs: number;
  private readonly logger: ServerLogger;
  private readonly now: () => Date;
  private readonly onChanged: ((change: AskpassChange) => void) | undefined;
  private readonly sessions = new Map<string, Session>();
  /** Waiting requests plus those whose password is being written, in order of registration. */
  private readonly requests = new Map<string, OpenRequest>();
  /** Why a request is no longer waiting; nothing else about it is kept. */
  private readonly outcomes = new Map<string, AskpassOutcome>();
  private closed = false;

  constructor(options: AskpassServiceOptions) {
    this.ttlMs = options.ttlMs;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.onChanged = options.onChanged;
  }

  openSession(command: AskpassCommand, peer: AskpassInitiatorPeer): ReturnType<AskpassSocketService["openSession"]> {
    if (this.closed) return { ok: false, code: "BUSY" };
    const sessionToken = randomBytes(32).toString("hex");
    const { program, argv, cwd, reason, terminalId } = command;
    const session: Session = { command: { program, argv, cwd, reason, terminalId }, peer, attempts: 0, request: null };
    this.sessions.set(sessionToken, session);
    return {
      ok: true,
      sessionToken,
      disconnected: () => {
        this.sessions.delete(sessionToken);
        if (session.request !== null) this.cancel(session.request);
      },
    };
  }

  claim(sessionToken: string, prompt: string, peer: AskpassClaimPeer): ReturnType<AskpassSocketService["claim"]> {
    const session = this.sessions.get(sessionToken);
    if (session === undefined) return { ok: false, code: "UNKNOWN_SESSION" };
    this.expireOverdue();
    if (session.request !== null || this.requests.size >= MAX_PENDING_REQUESTS) return { ok: false, code: "BUSY" };
    const request = this.register(session, prompt, peer);
    // Before the change is published: a listener may settle the request right away.
    peer.pending(request.view.requestId, request.view.expiresAt);
    this.publish("registered", request.view.requestId);
    return { ok: true, disconnected: () => { this.cancel(request); } };
  }

  listPending(): AskpassPendingList {
    this.expireOverdue();
    return { serverTime: this.now().toISOString(), requests: this.waiting().map((request) => request.view) };
  }

  async approve(requestId: string, password: Buffer): Promise<AskpassApproveResult> {
    try {
      const request = this.findWaiting(requestId);
      if (request === null) return notPending(await this.whyNotWaiting(requestId));
      if (!isAcceptablePassword(password)) return { ok: false, code: "INVALID_PASSWORD" };
      const outcome = await this.deliver(request, password);
      return outcome === "approved" ? { ok: true } : notPending(outcome);
    } finally {
      password.fill(0);
    }
  }

  async reject(requestId: string): Promise<AskpassRejectResult> {
    const request = this.findWaiting(requestId);
    if (request === null) return notPending(await this.whyNotWaiting(requestId));
    this.settle(request, "rejected");
    return { ok: true };
  }

  close(): void {
    this.closed = true;
    this.sessions.clear();
    for (const request of this.waiting()) this.settle(request, "cancelled");
  }

  private register(session: Session, prompt: string, peer: AskpassClaimPeer): OpenRequest {
    session.attempts += 1;
    const requestedAt = this.now();
    const expiresAt = new Date(requestedAt.getTime() + this.ttlMs);
    const request: OpenRequest = {
      view: {
        ...session.command,
        requestId: randomUUID(),
        prompt,
        attempt: session.attempts,
        requestedAt: requestedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      },
      expiresAtMs: expiresAt.getTime(),
      session,
      peer,
      expiryTimer: setTimeout(() => { this.settle(request, "expired"); }, this.ttlMs).unref(),
      delivery: null,
    };
    session.request = request;
    this.requests.set(request.view.requestId, request);
    return request;
  }

  private waiting(): OpenRequest[] {
    return [...this.requests.values()].filter((request) => request.delivery === null);
  }

  private findWaiting(requestId: string): OpenRequest | null {
    this.expireOverdue();
    const request = this.requests.get(requestId);
    return request === undefined || request.delivery !== null ? null : request;
  }

  /** A second decision made while the password is being written waits to hear how that ended. */
  private async whyNotWaiting(requestId: string): Promise<AskpassOutcome | "unknown"> {
    const delivery = this.requests.get(requestId)?.delivery ?? null;
    return delivery === null ? this.outcomes.get(requestId) ?? "unknown" : delivery;
  }

  private deliver(request: OpenRequest, password: Buffer): Promise<AskpassOutcome> {
    clearTimeout(request.expiryTimer);
    request.delivery = request.peer.deliver(password).then((written) => {
      const outcome = written ? "approved" : "cancelled";
      this.settle(request, outcome);
      return outcome;
    });
    return request.delivery;
  }

  /** Either end hung up. Too late to matter once the password is being written. */
  private cancel(request: OpenRequest): void {
    if (request.delivery === null) this.settle(request, "cancelled");
  }

  /** Timers stand still while the computer sleeps, so the clock has the last word. */
  private expireOverdue(): void {
    const nowMs = this.now().getTime();
    for (const request of this.waiting()) {
      if (request.expiresAtMs <= nowMs) this.settle(request, "expired");
    }
  }

  private settle(request: OpenRequest, outcome: AskpassOutcome): void {
    const { requestId } = request.view;
    if (!this.requests.delete(requestId)) return;
    clearTimeout(request.expiryTimer);
    request.session.request = null;
    this.outcomes.set(requestId, outcome);
    setTimeout(() => { this.outcomes.delete(requestId); }, KEEP_OUTCOME_MS).unref();
    if (outcome !== "approved") request.peer.deny(outcome);
    request.session.peer.outcome(requestId, outcome);
    this.publish(outcome, requestId);
  }

  private publish(changeKind: AskpassChange["changeKind"], requestId: string): void {
    const pendingCount = this.waiting().length;
    this.logger.info("askpass.request_changed", { changeKind, requestId, pendingCount });
    try {
      this.onChanged?.({ changeKind, requestId, pendingCount });
    } catch (err: unknown) {
      // The request is already settled; a failing listener must not undo that or stop the server.
      this.logger.error("askpass.change_listener_failed", { errorName: err instanceof Error ? err.name : "UNKNOWN" });
    }
  }
}

export function createAskpassService(options: AskpassServiceOptions): AskpassService {
  return new InMemoryAskpassService(options);
}
