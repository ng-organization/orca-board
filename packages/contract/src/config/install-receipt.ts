import { z } from "zod";

export const INSTALL_RECEIPT_FILENAME = "install-receipt.json";
export const UPGRADE_STATE_FILENAME = "upgrade-state.json";

export const INSTALL_METHODS = [
  "official-script",
  "adopt",
  "checkout",
  "external-pm",
] as const;

export type InstallMethod = (typeof INSTALL_METHODS)[number];
export const InstallMethodSchema = z.enum(INSTALL_METHODS);

export const InstallReceiptSchema = z.strictObject({
  installMethod: InstallMethodSchema,
  version: z.string().min(1),
  releaseSeq: z.number().int().positive().nullable(),
  buildId: z.string().min(1),
  installedAt: z.iso.datetime(),
  lastOfficialReleaseSeq: z.number().int().positive().optional(),
  previousVersion: z.string().min(1).optional(),
  previousServiceBackup: z.string().min(1).optional(),
  previousBackupPath: z.string().min(1).optional(),
  sourceRepo: z.string().min(1).optional(),
  launcherPath: z.string().min(1).optional(),
});

export type InstallReceipt = z.infer<typeof InstallReceiptSchema>;

export const EXTERNAL_PM_KINDS = [
  "receipt",
  "homebrew",
  "nix",
  "system",
] as const;

export type ExternalPackageManagerKind = (typeof EXTERNAL_PM_KINDS)[number];

export interface ExternalPackageManagerDetection {
  readonly external: boolean;
  readonly kind: ExternalPackageManagerKind | null;
  readonly matchedPath: string | null;
  readonly reason: string | null;
}

export const DIAGNOSTIC_CHECK_STATUSES = [
  "pass",
  "warn",
  "fail",
  "not_applicable",
] as const;

export type DiagnosticCheckStatus = (typeof DIAGNOSTIC_CHECK_STATUSES)[number];
export const DiagnosticCheckStatusSchema = z.enum(DIAGNOSTIC_CHECK_STATUSES);

export interface DiagnosticCheckItem {
  readonly id: string;
  readonly status: DiagnosticCheckStatus;
  readonly summary: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly fix?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface SetupCommandReport {
  readonly ok: boolean;
  readonly mode: "setup" | "adopt";
  readonly installRoot: string;
  readonly checks: readonly DiagnosticCheckItem[];
  readonly sudoScriptPath?: string;
  readonly notices?: readonly string[];
  readonly receipt?: InstallReceipt;
}

export interface DoctorCommandReport {
  readonly ok: boolean;
  readonly readOnly: true;
  readonly installRoot: string;
  readonly externalPackageManager: boolean;
  readonly externalPackageManagerKind: ExternalPackageManagerKind | null;
  readonly receipt: InstallReceipt | null;
  readonly checks: readonly DiagnosticCheckItem[];
}
