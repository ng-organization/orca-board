import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import type {
  ExternalPackageManagerDetection,
  ExternalPackageManagerKind,
  InstallReceipt,
} from "@orca-board/contract";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";

// Keep @orca-board/contract dynamically imported so host-runtime stays free of
// eager contract/zod loads during test-runner isolation setup (#257).
const RECEIPT_FILE_NAME = "install-receipt.json";

export type ReadInstallReceiptResult =
  | { readonly ok: true; readonly path: string; readonly receipt: InstallReceipt }
  | {
      readonly ok: false;
      readonly kind: "missing" | "invalid" | "unreadable";
      readonly path: string;
      readonly detail: string;
    };

export function resolveInstallReceiptPath(installRoot: string): string {
  return join(installRoot, RECEIPT_FILE_NAME);
}

function isMissingError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function fsyncDirectory(dirPath: string): void {
  const fd = openSync(dirPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export async function readInstallReceipt(installRoot: string): Promise<ReadInstallReceiptResult> {
  const receiptPath = resolveInstallReceiptPath(installRoot);
  let raw: string;
  try {
    raw = readFileSync(receiptPath, "utf8");
  } catch (err: unknown) {
    if (isMissingError(err)) {
      return { ok: false, kind: "missing", path: receiptPath, detail: `${RECEIPT_FILE_NAME} not found` };
    }
    return { ok: false, kind: "unreadable", path: receiptPath, detail: err instanceof Error ? err.message : String(err) };
  }
  const { InstallReceiptSchema, parseJson } = await import("@orca-board/contract");
  try {
    const receipt = parseJson(raw, InstallReceiptSchema);
    return { ok: true, path: receiptPath, receipt };
  } catch (err: unknown) {
    return { ok: false, kind: "invalid", path: receiptPath, detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Atomically writes `<install_root>/install-receipt.json`:
 * same-directory temp file -> fsync -> chmod -> rename -> directory fsync.
 */
export async function writeInstallReceiptAtomic(installRoot: string, receipt: InstallReceipt): Promise<string> {
  const receiptPath = resolveInstallReceiptPath(installRoot);
  assertNotOwnerCopyInIsolatedRun({ dirs: [installRoot], files: [receiptPath] });
  const { InstallReceiptSchema } = await import("@orca-board/contract");
  const validated = InstallReceiptSchema.parse(receipt);
  const dirPath = dirname(receiptPath);
  mkdirSync(dirPath, { recursive: true, mode: 0o755 });
  const tmpPath = join(dirPath, `.${RECEIPT_FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "w", 0o644);
    writeSync(fd, payload, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o644);
    renameSync(tmpPath, receiptPath);
    fsyncDirectory(dirPath);
    return receiptPath;
  } catch (err: unknown) {
    if (fd !== null) closeSync(fd);
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

const EXTERNAL_PM_PREFIXES: readonly {
  readonly kind: Exclude<ExternalPackageManagerKind, "receipt">;
  readonly prefix: string;
}[] = [
  { kind: "homebrew", prefix: "/opt/homebrew/" }, // STOPGAP(#1707)
  { kind: "homebrew", prefix: "/usr/local/Cellar/" }, // STOPGAP(#1707)
  { kind: "homebrew", prefix: "/home/linuxbrew/" }, // STOPGAP(#1707)
  { kind: "nix", prefix: "/nix/store/" }, // STOPGAP(#1707)
  { kind: "system", prefix: "/usr/bin/" },
  { kind: "system", prefix: "/usr/lib/" },
];

function matchExternalPmPath(
  rawPath: string | undefined,
): { readonly kind: Exclude<ExternalPackageManagerKind, "receipt">; readonly matchedPath: string } | null {
  if (rawPath === undefined || rawPath.trim().length === 0) return null;
  const normalized = posix.normalize(rawPath.trim().replaceAll("\\", "/"));
  for (const rule of EXTERNAL_PM_PREFIXES) {
    const dirWithoutSlash = rule.prefix.slice(0, -1);
    if (normalized.startsWith(rule.prefix) || normalized === dirWithoutSlash) {
      return { kind: rule.kind, matchedPath: normalized };
    }
  }
  return null;
}

function isRelevantExecPath(execPath: string | undefined, installRoot: string | undefined): string | undefined {
  if (execPath === undefined || execPath.trim().length === 0) return undefined;
  const normalized = posix.normalize(execPath.trim().replaceAll("\\", "/"));
  if (normalized.includes("orca-board")) return normalized;
  if (installRoot !== undefined && installRoot.trim().length > 0) {
    const normRoot = posix.normalize(installRoot.trim().replaceAll("\\", "/")).replace(/\/$/u, "");
    if (normalized === normRoot || normalized.startsWith(`${normRoot}/`)) return normalized;
  }
  return undefined;
}

export function detectExternalPackageManager(input: {
  readonly receipt?: InstallReceipt | null;
  readonly installRoot?: string;
  readonly launcherPath?: string;
  readonly entryPath?: string;
  readonly entryRealPath?: string;
  readonly execPath?: string;
}): ExternalPackageManagerDetection {
  if (input.receipt?.installMethod === "external-pm") {
    return { external: true, kind: "receipt", matchedPath: input.installRoot ?? null, reason: `${RECEIPT_FILE_NAME} marks this installation as external-pm` };
  }
  const relevantExec = isRelevantExecPath(input.execPath, input.installRoot);
  for (const candidate of [input.installRoot, input.launcherPath, input.entryPath, input.entryRealPath, relevantExec]) {
    const matched = matchExternalPmPath(candidate);
    if (matched !== null) {
      return { external: true, kind: matched.kind, matchedPath: matched.matchedPath, reason: `managed by external package manager (${matched.kind}: ${matched.matchedPath})` };
    }
  }
  return { external: false, kind: null, matchedPath: null, reason: null };
}
