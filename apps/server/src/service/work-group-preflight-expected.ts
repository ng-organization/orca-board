import { existsSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import {
  checkTargetDevicePreflight,
  type DeviceCheckItem,
  type DevicePreflightResult,
} from "./work-group-device-check.ts";
import { runDeviceExec } from "./work-group-device-check-shims.ts";

const FALLBACK_GITLEAKS_VERSION = "8.30.1";
const INVALID_SHIM_DIGEST = "none";
const ShimManifestSchema = z.object({
  version: z.string().min(1),
});

let cachedPinnedGitleaksVersion: string | null = null;

function readPinnedGitleaksVersion(): string {
  if (cachedPinnedGitleaksVersion !== null) {
    return cachedPinnedGitleaksVersion;
  }
  const scriptPath = resolve(import.meta.dirname, "../../../../tools/install-gitleaks.sh");
  if (!existsSync(scriptPath)) {
    cachedPinnedGitleaksVersion = FALLBACK_GITLEAKS_VERSION;
    return cachedPinnedGitleaksVersion;
  }
  const content = readFileSync(scriptPath, "utf8");
  const match = /^VERSION=["']?([^"'\s]+)["']?\s*$/mu.exec(content);
  cachedPinnedGitleaksVersion = match?.[1] ?? FALLBACK_GITLEAKS_VERSION;
  return cachedPinnedGitleaksVersion;
}

function matchSingleQuotedVar(content: string, name: string): string | null {
  const pattern = new RegExp(`^${name}='([^'\\r\\n]*)'(?:\\s*\\\\)?\\s*$`, "mu");
  return pattern.exec(content)?.[1] ?? null;
}

function extractSnapshotDir(content: string): string | null {
  const entry = /^exec\s+'[^'\r\n]+'\s+'([^'\r\n]+\.mjs)'/mu.exec(content)?.[1];
  if (entry === undefined) return null;
  const dir = posix.dirname(entry);
  return dir.length > 0 && dir !== "." ? dir : null;
}

function parseManifestVersion(
  rawText: string,
): { readonly ok: true; readonly version: string } | { readonly ok: false; readonly reason: "invalid_manifest" } {
  try {
    return { ok: true, version: parseJson(rawText, ShimManifestSchema).version };
  } catch {
    return { ok: false, reason: "invalid_manifest" };
  }
}

async function resolveMasterShimBaseline(
  client: Pick<HerdrClientPort, "execOnMachine">,
): Promise<{ readonly shimVersion: string; readonly shimDigest: string }> {
  const located = await runDeviceExec(client, LOCAL_MACHINE_CODE, ["which", "git"], true);
  if (!located.ok || located.result.code !== 0) {
    return { shimVersion: "0.0.0", shimDigest: INVALID_SHIM_DIGEST };
  }
  const gitPath = located.result.stdout.toString("utf8").trim();
  if (gitPath.length === 0) {
    return { shimVersion: "0.0.0", shimDigest: INVALID_SHIM_DIGEST };
  }
  const shimRead = await runDeviceExec(client, LOCAL_MACHINE_CODE, ["cat", gitPath], true);
  if (!shimRead.ok || shimRead.result.code !== 0 || shimRead.result.stdout.includes(0)) {
    return { shimVersion: "0.0.0", shimDigest: INVALID_SHIM_DIGEST };
  }
  const content = shimRead.result.stdout.toString("utf8");
  const digest = matchSingleQuotedVar(content, "ORCA_BOARD_SHIM_DIGEST") ?? INVALID_SHIM_DIGEST;
  const snapshotDir = extractSnapshotDir(content);
  if (snapshotDir === null) {
    return { shimVersion: "0.0.0", shimDigest: digest };
  }
  const manifestPath = posix.join(snapshotDir, "manifest.json");
  const manifestRead = await runDeviceExec(client, LOCAL_MACHINE_CODE, ["cat", manifestPath], true);
  if (!manifestRead.ok || manifestRead.result.code !== 0) {
    return { shimVersion: "0.0.0", shimDigest: digest };
  }
  const parsed = parseManifestVersion(manifestRead.result.stdout.toString("utf8"));
  return { shimVersion: parsed.ok ? parsed.version : "0.0.0", shimDigest: digest };
}

export async function runControllerDevicePreflight(
  client: Pick<HerdrClientPort, "execOnMachine" | "readFile">,
  targetHcMachineName: string,
): Promise<DevicePreflightResult> {
  const masterBaseline = await resolveMasterShimBaseline(client);
  return checkTargetDevicePreflight(
    {
      client,
      expected: {
        shimVersion: masterBaseline.shimVersion,
        shimDigest: masterBaseline.shimDigest,
        gitleaksVersion: readPinnedGitleaksVersion(),
      },
    },
    { machine: targetHcMachineName },
  );
}

function formatFailedItem(item: DeviceCheckItem): string {
  return item.fix !== undefined
    ? `${item.id}: ${item.message} (fix: ${item.fix})`
    : `${item.id}: ${item.message}`;
}

export function formatPreflightRefusalMessage(result: DevicePreflightResult): string {
  const failed = result.checks.filter((item) => item.status === "fail");
  if (failed.length === 0) {
    return result.message ?? `Target device "${result.machine}" failed preflight checks`;
  }
  return `Target device "${result.machine}" failed preflight checks: ${failed.map(formatFailedItem).join("; ")}`;
}
