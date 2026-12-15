import { z } from "zod";

export const API_PREFIX = "/api";
export const CONTRACT_VERSION_HEADER = "x-orca-contract-version";
export const AUTHORIZATION_HEADER = "authorization";

/**
 * Fixed machine code for the local herdr-core host; remote machines are
 * permanently assigned m2, m3, ... in order of (MachineView.id, session).
 */
export const LOCAL_MACHINE_CODE = "m1";

const MACHINE_CODE_PATTERN = /^m[1-9][0-9]{0,5}$/u;
const SCOPED_ID_PATTERN =
  /^m[1-9][0-9]{0,5}:[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const REMOTE_REPO_PROJECT_ID_PATTERN = /^repo:[0-9a-f]{16,64}$/u;
const LOCAL_PROJECT_ID_PATTERN =
  /^local:m[1-9][0-9]{0,5}:[0-9a-f]{16,64}$/u;
const ONE_TIME_CODE_PATTERN = /^[A-Za-z0-9_-]+$/u;
const BEARER_TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]+$/u;
const DEVICE_ID_PATTERN = /^dev:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const ROLE_INSTANCE_ID_PATTERN = /^rol:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const DEVICE_NAME_PATTERN =
  /^[^\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}](?:[^\r\n\t\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*[^\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}])?$/u;
const PAIRING_SHORT_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{8}$/u;

/**
 * Crockford Base32 alphabet (32 symbols = 5 bits per character).
 * Excludes I, L, O, and U to prevent human reading errors and accidental words;
 * 8 characters yield 40 bits of entropy (ADR 0014).
 */
export const PAIRING_SHORT_CODE_ALPHABET =
  "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PAIRING_SHORT_CODE_LENGTH = 8;

export const MachineCodeSchema = z
  .string()
  .min(2)
  .max(7)
  .regex(
    MACHINE_CODE_PATTERN,
    "machineCode must be an immutable code like m1, m2 (never a hostname or hc machine name)",
  );
export type MachineCode = z.infer<typeof MachineCodeSchema>;

function createScopedIdSchema(kind: string): z.ZodString {
  return z
    .string()
    .min(4)
    .max(136)
    .regex(
      SCOPED_ID_PATTERN,
      `${kind} must be prefixed by an immutable machine code like m1:<localId>`,
    );
}

export const AgentIdSchema = createScopedIdSchema("agentId");
export type AgentId = z.infer<typeof AgentIdSchema>;

export const TerminalIdSchema = createScopedIdSchema("terminalId");
export type TerminalId = z.infer<typeof TerminalIdSchema>;

/**
 * Opaque project identifier derived from a normalized git `origin` remote URL
 * (any git host: GitHub, GitLab, Gitea, self-hosted, etc.).
 */
export const RemoteRepoProjectIdSchema = z
  .string()
  .min(21)
  .max(69)
  .regex(
    REMOTE_REPO_PROJECT_ID_PATTERN,
    "remote_repo projectId must be an opaque repo:<hex> identifier",
  );
export type RemoteRepoProjectId = z.infer<typeof RemoteRepoProjectIdSchema>;

/**
 * Opaque machine-local project identifier for repositories without an `origin`
 * remote or non-repository folders, scoped by machineCode + hashed path.
 */
export const LocalProjectIdSchema = z
  .string()
  .min(25)
  .max(78)
  .regex(
    LOCAL_PROJECT_ID_PATTERN,
    "local projectId must be an opaque local:m<N>:<hex> identifier (never a filesystem path)",
  );
export type LocalProjectId = z.infer<typeof LocalProjectIdSchema>;

export const OTHER_PROJECT_ID = "other" as const;
export const OtherProjectIdSchema = z.literal(OTHER_PROJECT_ID);
export type OtherProjectId = z.infer<typeof OtherProjectIdSchema>;

export const ProjectIdSchema = z.union([
  RemoteRepoProjectIdSchema,
  LocalProjectIdSchema,
  OtherProjectIdSchema,
]);
export type ProjectId = z.infer<typeof ProjectIdSchema>;

export const WorkGroupIdSchema = createScopedIdSchema("workGroupId");
export type WorkGroupId = z.infer<typeof WorkGroupIdSchema>;

export const MAX_AGENT_NAME_LENGTH = 120;
const SummaryDisplayTextSchema = z.string().min(1).max(MAX_AGENT_NAME_LENGTH);

export const IsoTimestampSchema = z.iso.datetime({ offset: true });
export type IsoTimestamp = z.infer<typeof IsoTimestampSchema>;

export const SharedTerminalSummaryFields = {
  machineCode: MachineCodeSchema,
  /**
   * Owner-only display label for the machine (e.g. hc machine name on the board).
   * Never embedded in IDs and always null for restricted non-owner callers.
   */
  machineLabel: SummaryDisplayTextSchema.nullable(),
  projectId: ProjectIdSchema,
  name: SummaryDisplayTextSchema,
  /**
   * Optional ISO timestamp derived from the terminal's `orca.pinned` millisecond
   * label (#563); omitted when the terminal is not pinned.
   */
  pinnedAt: IsoTimestampSchema.optional(),
  parentTerminalId: TerminalIdSchema.nullable(),
  roleLabel: SummaryDisplayTextSchema.nullable(),
  groupLabel: SummaryDisplayTextSchema.nullable(),
} as const;

export function extractMachineCode(scopedId: string): string {
  const colonIdx = scopedId.indexOf(":");
  if (colonIdx <= 0) {
    return "";
  }
  return scopedId.slice(0, colonIdx);
}

export function isScopedToMachine(
  scopedId: string,
  machineCode: string,
): boolean {
  return extractMachineCode(scopedId) === machineCode;
}

export function extractLocalProjectMachineCode(
  projectId: string,
): string | null {
  if (!projectId.startsWith("local:")) {
    return null;
  }
  const rest = projectId.slice("local:".length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) {
    return null;
  }
  return rest.slice(0, colonIdx);
}

export function isProjectCompatibleWithMachine(
  projectId: string,
  machineCode: string,
): boolean {
  const localMachine = extractLocalProjectMachineCode(projectId);
  return localMachine === null || localMachine === machineCode;
}

export const EventSeqSchema = z.number().int().nonnegative();
export type EventSeq = z.infer<typeof EventSeqSchema>;

export const PositiveEventSeqSchema = z.number().int().min(1);
export type PositiveEventSeq = z.infer<typeof PositiveEventSeqSchema>;

export const OneTimeCodeSchema = z
  .string()
  .min(16)
  .max(256)
  .regex(
    ONE_TIME_CODE_PATTERN,
    "one-time code must be URL-safe alphanumeric characters",
  );
export type OneTimeCode = z.infer<typeof OneTimeCodeSchema>;

export const BearerTokenSchema = z
  .string()
  .min(32)
  .max(512)
  .regex(
    BEARER_TOKEN_PATTERN,
    "bearer token must contain only valid token characters",
  );
export type BearerToken = z.infer<typeof BearerTokenSchema>;

/**
 * Opaque identifier for a paired client device (e.g. `dev:0194b8c2a1f04e7b`).
 * Never embeds hostnames, Tailscale names, IP addresses, or token material.
 */
export const DeviceIdSchema = z
  .string()
  .min(12)
  .max(68)
  .regex(
    DEVICE_ID_PATTERN,
    "deviceId must be an opaque dev:<id> identifier (8..64 URL-safe characters after dev:)",
  );
export type DeviceId = z.infer<typeof DeviceIdSchema>;

/**
 * Opaque identifier for a single spawned role instance (e.g. `rol:0194b8c2a1f0`).
 * Used to bind credentials uniquely across concurrent instances of the same role.
 */
export const RoleInstanceIdSchema = z
  .string()
  .min(12)
  .max(68)
  .regex(
    ROLE_INSTANCE_ID_PATTERN,
    "roleInstanceId must be an opaque rol:<id> identifier without host paths or control characters",
  );
export type RoleInstanceId = z.infer<typeof RoleInstanceIdSchema>;

export const DeviceNameSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(
    DEVICE_NAME_PATTERN,
    "device name must be non-empty without leading/trailing spaces or control characters",
  );
export type DeviceName = z.infer<typeof DeviceNameSchema>;

/**
 * Canonical 8-character Crockford Base32 pairing short code (40 bits entropy).
 * Use `normalizePairingShortCode` for human-entered input and
 * `formatPairingShortCode` for grouped `XXXX-XXXX` display.
 */
export const PairingShortCodeSchema = z
  .string()
  .length(PAIRING_SHORT_CODE_LENGTH)
  .regex(
    PAIRING_SHORT_CODE_PATTERN,
    "shortCode must be 8 uppercase Crockford Base32 characters (0-9, A-H, J-K, M-N, P-T, V-Z)",
  );
export type PairingShortCode = z.infer<typeof PairingShortCodeSchema>;

/**
 * Normalizes a human-entered pairing short code using Crockford Base32 rules:
 * strips whitespace and hyphens, uppercases, maps I/L to 1 and O to 0, and
 * rejects U or any invalid character/length.
 */
export function normalizePairingShortCode(
  raw: string,
): PairingShortCode | null {
  const compact = raw.replace(/[\s-]+/gu, "").toUpperCase();
  const mapped = compact.replace(/[IL]/gu, "1").replace(/O/gu, "0");
  const parsed = PairingShortCodeSchema.safeParse(mapped);
  return parsed.success ? parsed.data : null;
}

/**
 * Human-entered pairing short code accepted at the API boundary (e.g.
 * `abcd-efgh` or `W4HS9K2M`); must normalize via `normalizePairingShortCode`.
 */
export const PairingShortCodeInputSchema = z
  .string()
  .min(1)
  .max(32)
  .refine(
    (raw) => normalizePairingShortCode(raw) !== null,
    "shortCode must normalize to 8 Crockford Base32 characters",
  );
export type PairingShortCodeInput = z.infer<typeof PairingShortCodeInputSchema>;

/**
 * Formats a canonical 8-character Crockford Base32 short code as `XXXX-XXXX`
 * for readable display in the board UI and `orca pair` terminal screen.
 */
export function formatPairingShortCode(code: PairingShortCode): string {
  const valid = PairingShortCodeSchema.parse(code);
  return `${valid.slice(0, 4)}-${valid.slice(4)}`;
}
