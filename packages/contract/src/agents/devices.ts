import { z } from "zod";
import {
  BearerTokenSchema,
  DeviceIdSchema,
  DeviceNameSchema,
  IsoTimestampSchema,
  OneTimeCodeSchema,
  PairingShortCodeInputSchema,
  PairingShortCodeSchema,
} from "../shared/identifiers.ts";
import { OwnerIdentitySchema } from "../shared/identity.ts";
import { DevicePushStatusSchema } from "../alerts/push-schemas.ts";
import type { ProcedureRateLimit } from "../api-definition/procedure.ts";

/**
 * Default validity window for an active pairing session (ADR 0014).
 * Only one pairing session is active at a time; creating a new one replaces
 * any previous pending pairing session.
 */
export const PAIRING_TTL_SECONDS = 180;

/**
 * Global rate limit for unauthenticated pairing exchange (ADR 0014):
 * 1 request per second globally, without invalidating the active pairing code
 * on wrong guesses so other programs on the tailnet cannot lock out pairing.
 */
export const PAIRING_EXCHANGE_RATE_LIMIT = {
  scope: "global",
  maxRequests: 1,
  windowSeconds: 1,
  invalidateOnFailure: false,
} as const satisfies ProcedureRateLimit;

/**
 * Exhaustive list of static board shell asset categories that may be served
 * without a bearer credential (ADR 0014). Includes Vite-built static JS/CSS
 * and font bundles referenced by `index.html`; none may contain business data.
 */
export const PUBLIC_BOARD_SHELL_ASSETS = [
  "index_html",
  "manifest",
  "icons",
  "service_worker",
  "scripts",
  "styles",
  "fonts",
] as const;

export const PublicBoardShellAssetSchema = z.enum(PUBLIC_BOARD_SHELL_ASSETS);
export type PublicBoardShellAsset = z.infer<typeof PublicBoardShellAssetSchema>;

/**
 * Exhaustive list of API procedures that do not require a bearer credential
 * (ADR 0014): `pairing.exchange` is the sole unauthenticated API endpoint
 * (shared by `orca pair`, `orca open`, and the board).
 */
export const UNAUTHENTICATED_API_PROCEDURES = ["pairing.exchange"] as const;

/**
 * Contract-level declaration of the complete unauthenticated surface (ADR 0014):
 * only the static board shell (without business data) and code-exchange
 * procedures may be called without a bearer token. Loopback source addresses
 * and proxy identity headers never bypass bearer authentication.
 */
export const UNAUTHENTICATED_SURFACE_POLICY = {
  boardShellAssets: PUBLIC_BOARD_SHELL_ASSETS,
  exchangeProcedures: UNAUTHENTICATED_API_PROCEDURES,
  carriesBusinessData: false,
  trustsLoopbackOrProxyHeaders: false,
} as const;

export const DeviceSummarySchema = z
  .strictObject({
    id: DeviceIdSchema,
    name: DeviceNameSchema,
    pairedAt: IsoTimestampSchema,
    lastUsedAt: IsoTimestampSchema,
    push: DevicePushStatusSchema.optional(),
  })
  .superRefine((device, ctx) => {
    if (Date.parse(device.lastUsedAt) < Date.parse(device.pairedAt)) {
      ctx.addIssue({
        code: "custom",
        path: ["lastUsedAt"],
        message: "lastUsedAt must not be earlier than pairedAt",
      });
    }
  });
export type DeviceSummary = z.infer<typeof DeviceSummarySchema>;

const PAIRING_BOARD_URL_PATTERN = /^https:\/\/[^\s/?#@]+$/u;

function isValidHttpsOrigin(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && parsed.origin === raw;
  } catch (err: unknown) {
    if (err instanceof TypeError) return false;
    throw err;
  }
}

export const PairingBoardUrlSchema = z
  .string()
  .min(9)
  .max(512)
  .regex(
    PAIRING_BOARD_URL_PATTERN,
    "boardUrl must be an https:// origin without path, query, hash, or trailing slash",
  )
  .refine(
    isValidHttpsOrigin,
    "boardUrl must be a canonical https:// origin (omitting :443, with no path, query, hash, or trailing slash)",
  );
export type PairingBoardUrl = z.infer<typeof PairingBoardUrlSchema>;

export const CreatePairingInputSchema = z.strictObject({
  deviceName: DeviceNameSchema.optional(),
});
export type CreatePairingInput = z.infer<typeof CreatePairingInputSchema>;

export const CreatePairingOutputSchema = z.strictObject({
  code: OneTimeCodeSchema,
  shortCode: PairingShortCodeSchema,
  expiresAt: IsoTimestampSchema,
  ttlSeconds: z.number().int().min(1).max(300),
  boardUrl: PairingBoardUrlSchema.nullable(),
});
export type CreatePairingOutput = z.infer<typeof CreatePairingOutputSchema>;

export const ExchangePairingByCodeInputSchema = z.strictObject({
  kind: z.literal("one_time_code"),
  code: OneTimeCodeSchema,
  deviceName: DeviceNameSchema.optional(),
});
export type ExchangePairingByCodeInput = z.infer<
  typeof ExchangePairingByCodeInputSchema
>;

export const ExchangePairingByShortCodeInputSchema = z.strictObject({
  kind: z.literal("short_code"),
  shortCode: PairingShortCodeInputSchema,
  deviceName: DeviceNameSchema.optional(),
});
export type ExchangePairingByShortCodeInput = z.infer<
  typeof ExchangePairingByShortCodeInputSchema
>;

export const ExchangePairingInputSchema = z.discriminatedUnion("kind", [
  ExchangePairingByCodeInputSchema,
  ExchangePairingByShortCodeInputSchema,
]);
export type ExchangePairingInput = z.infer<typeof ExchangePairingInputSchema>;

export const ExchangePairingOutputSchema = z.strictObject({
  token: BearerTokenSchema,
  tokenType: z.literal("Bearer"),
  identity: OwnerIdentitySchema,
  device: DeviceSummarySchema,
  expiresAt: z.null(),
});
export type ExchangePairingOutput = z.infer<typeof ExchangePairingOutputSchema>;

export const ListDevicesOutputSchema = z
  .strictObject({
    serverTime: IsoTimestampSchema,
    currentDeviceId: DeviceIdSchema.nullable(),
    devices: z.array(DeviceSummarySchema),
  })
  .superRefine((output, ctx) => {
    const seenIds = new Set<string>();
    for (let i = 0; i < output.devices.length; i += 1) {
      const device = output.devices[i];
      if (device === undefined) {
        continue;
      }
      if (seenIds.has(device.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["devices", i, "id"],
          message: "duplicate device id in list",
        });
      }
      seenIds.add(device.id);
    }
    if (
      output.currentDeviceId !== null &&
      !seenIds.has(output.currentDeviceId)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["currentDeviceId"],
        message: "currentDeviceId must refer to a device in devices",
      });
    }
  });
export type ListDevicesOutput = z.infer<typeof ListDevicesOutputSchema>;

export const RevokeDeviceInputSchema = z.strictObject({
  deviceId: DeviceIdSchema,
});
export type RevokeDeviceInput = z.infer<typeof RevokeDeviceInputSchema>;

export const RevokeDeviceOutputSchema = z.strictObject({
  deviceId: DeviceIdSchema,
  revokedAt: IsoTimestampSchema,
});
export type RevokeDeviceOutput = z.infer<typeof RevokeDeviceOutputSchema>;
