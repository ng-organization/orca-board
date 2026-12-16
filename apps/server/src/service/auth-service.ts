import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  BearerTokenSchema, DeviceIdSchema, DeviceNameSchema, ListDevicesOutputSchema,
  OneTimeCodeSchema, PAIRING_EXCHANGE_RATE_LIMIT, PAIRING_SHORT_CODE_ALPHABET,
  PAIRING_SHORT_CODE_LENGTH, PAIRING_TTL_SECONDS, PairingBoardUrlSchema, PairingShortCodeSchema,
  normalizePairingShortCode, sha256Hex,
  type AgentId, type CreatePairingInput, type CreatePairingOutput, type DeviceId,
  type DeviceName, type ExchangePairingInput, type ExchangePairingOutput,
  type Identity, type ListDevicesOutput, type OwnerIdentity, type PairingShortCode,
  type RevokeDeviceOutput,
} from "@orca-board/contract";
import type { OwnerCredentialFilePort } from "../adapters/credential-file.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AuthenticatedCredential, CredentialOrigin, StoragePort } from "../adapters/sqlite-store.ts";
import { DeviceSessionTracker, type DeviceStreamLease } from "./device-session-tracker.ts";

export type { AuthenticatedCredential };

export interface AuthServiceOptions {
  readonly store: StoragePort;
  readonly logger: ServerLogger;
  readonly credentialFileStore: OwnerCredentialFilePort | null;
  readonly ownerTokenOverride: string | null;
  readonly getPairingBoardUrl?: () => string | null;
  readonly lastUsedFlushIntervalMs?: number;
  readonly now?: () => Date;
}

interface IssuedCredential { readonly token: string; readonly identity: Identity; readonly expiresAt: string | null }
interface IssueCredentialOptions { readonly origin?: CredentialOrigin; readonly boundAgentId?: AgentId | null; readonly isWorkerRole?: boolean }

interface RegisterPreparedCredentialInput {
  readonly token: string;
  readonly identity: Identity;
  readonly ttlSeconds?: number;
  readonly origin: CredentialOrigin;
  readonly boundAgentId?: AgentId | null;
  readonly isWorkerRole?: boolean;
}

type ExchangePairingResult =
  | { readonly ok: true; readonly output: ExchangePairingOutput }
  | { readonly ok: false; readonly code: "INVALID_ONE_TIME_CODE" }
  | { readonly ok: false; readonly code: "RATE_LIMITED"; readonly retryAfterMs: number };

type RevokeDeviceResult =
  | { readonly ok: true; readonly output: RevokeDeviceOutput }
  | { readonly ok: false; readonly code: "DEVICE_NOT_FOUND" };

export interface AuthService {
  ensureOwnerToken(): string;
  generateSecretToken(): string;
  issueCredential(identity: Identity, ttlSeconds?: number, options?: IssueCredentialOptions): IssuedCredential;
  registerPreparedCredential(input: RegisterPreparedCredentialInput): IssuedCredential;
  authenticateBearerHeader(authorizationHeader: string | undefined): Identity | null;
  authenticateBearerHeaderWithMeta(authorizationHeader: string | undefined): AuthenticatedCredential | null;
  revokeCredentialsForAgent(agentId: AgentId): number;
  createPairing(input?: CreatePairingInput, options?: { readonly boardUrl?: string | null }): CreatePairingOutput;
  exchangePairing(input: ExchangePairingInput): ExchangePairingResult;
  listDevices(currentDeviceId?: DeviceId | null): ListDevicesOutput;
  revokeDevice(deviceId: DeviceId): RevokeDeviceResult;
  acquireDeviceStreamLease(deviceId: DeviceId | null | undefined, upstreamSignal?: AbortSignal): DeviceStreamLease;
  onDeviceRevoked(listener: (deviceId: DeviceId) => void): () => void;
  flushDeviceUsage(): number;
}

const PAIRING_EXCHANGE_WINDOW_MS = PAIRING_EXCHANGE_RATE_LIMIT.windowSeconds * 1000;
const DEFAULT_PAIRED_DEVICE_NAME: DeviceName = DeviceNameSchema.parse("Paired device");

interface ActivePairingSession {
  readonly codeHash: string;
  readonly shortCodeHash: string;
  readonly deviceName: DeviceName | undefined;
  readonly expiresAtMs: number;
}

function generateSecretToken(): string { return `orca_${randomBytes(32).toString("base64url")}`; }
function generateOneTimeCode(): string { return randomBytes(24).toString("base64url"); }
function generateDeviceId(): DeviceId { return DeviceIdSchema.parse(`dev:${randomBytes(12).toString("hex")}`); }

function generatePairingShortCode(): PairingShortCode {
  const bytes = randomBytes(PAIRING_SHORT_CODE_LENGTH);
  let chars = "";
  for (const byte of bytes) chars += PAIRING_SHORT_CODE_ALPHABET[byte & 0x1f] ?? "";
  return PairingShortCodeSchema.parse(chars);
}

function hashesMatch(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, "hex");
  const right = Buffer.from(rightHex, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseBearerHeader(header: string | undefined): string | null {
  if (header === undefined) return null;
  const rawToken = /^Bearer\s+([^\s]+)$/iu.exec(header.trim())?.[1];
  if (rawToken === undefined) return null;
  const parsed = BearerTokenSchema.safeParse(rawToken);
  return parsed.success ? parsed.data : null;
}

function matchesActivePairing(session: ActivePairingSession, input: ExchangePairingInput): boolean {
  if (input.kind === "one_time_code") {
    const parsedCode = OneTimeCodeSchema.safeParse(input.code);
    return parsedCode.success && hashesMatch(sha256Hex(parsedCode.data), session.codeHash);
  }
  const normalized = normalizePairingShortCode(input.shortCode);
  return normalized !== null && hashesMatch(sha256Hex(normalized), session.shortCodeHash);
}

class AuthServiceImpl implements AuthService {
  private readonly options: AuthServiceOptions;
  private readonly now: () => Date;
  private readonly deviceTracker: DeviceSessionTracker;
  private readonly revokeListeners = new Set<(deviceId: DeviceId) => void>();
  private activePairing: ActivePairingSession | null = null;
  private lastExchangeAttemptMs: number | null = null;

  constructor(options: AuthServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.deviceTracker = new DeviceSessionTracker({
      store: options.store,
      logger: options.logger,
      ...(options.lastUsedFlushIntervalMs !== undefined ? { flushIntervalMs: options.lastUsedFlushIntervalMs } : {}),
    });
  }

  private persistIdentityToken(
    token: string, identity: Identity, expiresAt: string | null,
    origin: CredentialOrigin, boundAgentId?: AgentId | null, isWorkerRole?: boolean,
  ): void {
    this.options.store.saveCredential({
      tokenHash: sha256Hex(token), identity, origin,
      ...(boundAgentId !== undefined ? { boundAgentId } : {}),
      ...(isWorkerRole !== undefined ? { isWorkerRole } : {}),
      createdAt: this.now().toISOString(), expiresAt,
    });
  }

  generateSecretToken(): string { return generateSecretToken(); }

  ensureOwnerToken(): string {
    const ownerIdentity: OwnerIdentity = { kind: "owner" };
    if (this.options.ownerTokenOverride !== null) {
      const token = BearerTokenSchema.parse(this.options.ownerTokenOverride);
      this.persistIdentityToken(token, ownerIdentity, null, "owner_env", null);
      return token;
    }
    if (this.options.credentialFileStore !== null) {
      const existing = this.options.credentialFileStore.readToken();
      if (existing.ok) {
        this.persistIdentityToken(existing.token, ownerIdentity, null, "owner_cli_file", null);
        return existing.token;
      }
      const token = generateSecretToken();
      this.persistIdentityToken(token, ownerIdentity, null, "owner_cli_file", null);
      this.options.credentialFileStore.writeToken(token);
      this.options.logger.operation("owner_credential_initialized");
      return token;
    }
    const token = generateSecretToken();
    this.persistIdentityToken(token, ownerIdentity, null, "owner_cli_file", null);
    return token;
  }

  issueCredential(identity: Identity, ttlSeconds?: number, options?: IssueCredentialOptions): IssuedCredential {
    const defaultOrigin: CredentialOrigin =
      identity.kind === "owner" ? "owner_env" : identity.kind === "role" ? "restricted_role" : "restricted_hook";
    return this.registerPreparedCredential({
      token: generateSecretToken(), identity,
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      origin: options?.origin ?? defaultOrigin,
      ...(options?.boundAgentId !== undefined ? { boundAgentId: options.boundAgentId } : {}),
      ...(options?.isWorkerRole !== undefined ? { isWorkerRole: options.isWorkerRole } : {}),
    });
  }

  registerPreparedCredential(input: RegisterPreparedCredentialInput): IssuedCredential {
    const token = BearerTokenSchema.parse(input.token);
    const expiresAt = input.ttlSeconds !== undefined
      ? new Date(this.now().getTime() + input.ttlSeconds * 1000).toISOString()
      : null;
    this.persistIdentityToken(token, input.identity, expiresAt, input.origin, input.boundAgentId, input.isWorkerRole);
    this.options.logger.operation("credential_issued", { identityKind: input.identity.kind, origin: input.origin, hasExpiry: expiresAt !== null });
    return { token, identity: input.identity, expiresAt };
  }

  authenticateBearerHeaderWithMeta(authorizationHeader: string | undefined): AuthenticatedCredential | null {
    const token = parseBearerHeader(authorizationHeader);
    if (token === null) return null;
    const nowDate = this.now();
    const cred = this.options.store.findValidCredentialWithMeta(sha256Hex(token), nowDate.toISOString());
    if (cred !== null && cred.deviceId !== undefined && cred.deviceId !== null) {
      this.deviceTracker.recordDeviceActivity(cred.deviceId, cred.deviceLastUsedAt, nowDate);
    }
    return cred;
  }

  authenticateBearerHeader(authorizationHeader: string | undefined): Identity | null {
    return this.authenticateBearerHeaderWithMeta(authorizationHeader)?.identity ?? null;
  }

  revokeCredentialsForAgent(agentId: AgentId): number {
    const revoked = this.options.store.revokeCredentialsForAgent(agentId, this.now().toISOString());
    if (revoked > 0) this.options.logger.operation("agent_credentials_revoked", { agentId, revoked });
    return revoked;
  }

  createPairing(input?: CreatePairingInput, options?: { readonly boardUrl?: string | null }): CreatePairingOutput {
    const nowDate = this.now();
    const ttlSeconds = PAIRING_TTL_SECONDS;
    const expiresAtMs = nowDate.getTime() + ttlSeconds * 1000;
    const code = OneTimeCodeSchema.parse(generateOneTimeCode());
    const shortCode = generatePairingShortCode();
    const rawBoardUrl = options?.boardUrl !== undefined ? options.boardUrl : (this.options.getPairingBoardUrl?.() ?? null);
    const parsedBoardUrl = rawBoardUrl !== null ? PairingBoardUrlSchema.safeParse(rawBoardUrl) : null;
    const boardUrl = parsedBoardUrl !== null && parsedBoardUrl.success ? parsedBoardUrl.data : null;
    this.activePairing = { codeHash: sha256Hex(code), shortCodeHash: sha256Hex(shortCode), deviceName: input?.deviceName, expiresAtMs };
    this.options.logger.operation("pairing_created", { ttlSeconds, hasBoardUrl: boardUrl !== null });
    return { code, shortCode, expiresAt: new Date(expiresAtMs).toISOString(), ttlSeconds, boardUrl };
  }

  exchangePairing(input: ExchangePairingInput): ExchangePairingResult {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    if (this.lastExchangeAttemptMs !== null) {
      const elapsedMs = nowMs - this.lastExchangeAttemptMs;
      if (elapsedMs >= 0 && elapsedMs < PAIRING_EXCHANGE_WINDOW_MS) {
        const retryAfterMs = Math.max(1, PAIRING_EXCHANGE_WINDOW_MS - elapsedMs);
        this.options.logger.operation("pairing_exchange_rate_limited", { retryAfterMs });
        return { ok: false, code: "RATE_LIMITED", retryAfterMs };
      }
    }
    this.lastExchangeAttemptMs = nowMs;

    const session = this.activePairing;
    if (session === null || nowMs >= session.expiresAtMs || !matchesActivePairing(session, input)) {
      if (session !== null && nowMs >= session.expiresAtMs) this.activePairing = null;
      this.options.logger.operation("pairing_exchange_rejected");
      return { ok: false, code: "INVALID_ONE_TIME_CODE" };
    }

    this.activePairing = null;
    const nowIso = nowDate.toISOString();
    const deviceId = generateDeviceId();
    const deviceName = input.deviceName ?? session.deviceName ?? DEFAULT_PAIRED_DEVICE_NAME;
    const token = generateSecretToken();
    this.options.store.savePairedDevice({ deviceId, tokenHash: sha256Hex(token), name: deviceName, pairedAt: nowIso });
    this.options.logger.operation("pairing_exchanged", { deviceId });
    return {
      ok: true,
      output: {
        token, tokenType: "Bearer", identity: { kind: "owner" },
        device: { id: deviceId, name: deviceName, pairedAt: nowIso, lastUsedAt: nowIso }, expiresAt: null,
      },
    };
  }

  listDevices(currentDeviceId: DeviceId | null = null): ListDevicesOutput {
    const serverTime = this.now().toISOString();
    const devices = this.options.store.listActiveDevices().map((d) => ({
      id: d.deviceId, name: d.name, pairedAt: d.pairedAt, lastUsedAt: this.deviceTracker.resolveMergedLastUsedAt(d),
    }));
    const activeCurrentId = currentDeviceId !== null && devices.some((d) => d.id === currentDeviceId) ? currentDeviceId : null;
    return ListDevicesOutputSchema.parse({ serverTime, currentDeviceId: activeCurrentId, devices });
  }

  revokeDevice(deviceId: DeviceId): RevokeDeviceResult {
    const nowIso = this.now().toISOString();
    if (this.options.store.revokeDevice(deviceId, nowIso) === null) return { ok: false, code: "DEVICE_NOT_FOUND" };
    const abortedStreams = this.deviceTracker.revokeAndDisconnect(deviceId);
    for (const listener of this.revokeListeners) listener(deviceId);
    this.options.logger.operation("device_revoked", { deviceId, abortedStreams });
    return { ok: true, output: { deviceId, revokedAt: nowIso } };
  }

  acquireDeviceStreamLease(deviceId: DeviceId | null | undefined, upstreamSignal?: AbortSignal): DeviceStreamLease {
    return this.deviceTracker.acquireStreamLease(deviceId, upstreamSignal);
  }

  onDeviceRevoked(listener: (deviceId: DeviceId) => void): () => void {
    this.revokeListeners.add(listener);
    return () => { this.revokeListeners.delete(listener); };
  }

  flushDeviceUsage(): number { return this.deviceTracker.flushPendingUsage(); }
}

export function createAuthService(options: AuthServiceOptions): AuthService {
  return new AuthServiceImpl(options);
}
