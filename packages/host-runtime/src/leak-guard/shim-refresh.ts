import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  resolvePrivateGitleaksConfigFile,
  type ResolvedInstallPaths,
} from "../paths/data-locations.ts";
import { OwnerCopyCollisionError } from "../paths/owner-copy.ts";
import { findExecutableOnPath } from "../files/atomic-fs.ts";
import {
  PINNED_GITLEAKS_VERSION,
  checkGitleaksVersionOutput,
} from "../release/dependency-checks.ts";
import type { GitLauncherFastPathPolicy } from "../release/shim-launcher-render.ts";
import {
  installShimsFromSnapshot,
  type InstallShimsFromSnapshotResult,
} from "../release/shim-snapshot-install.ts";

const PROBE_TIMEOUT_MS = 3_000;

export interface ShimProbeExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly timedOut: boolean;
  readonly spawnErrorCode: string | null;
}

export type ShimProbeRunner = (
  bin: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ShimProbeExecResult>;

export function isNonRecoverableShimError(err: unknown): boolean {
  return (
    err instanceof OwnerCopyCollisionError ||
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    !(err instanceof Error)
  );
}

export async function installShimsForVersionDirectory(params: {
  readonly versionDir: string;
  readonly installPaths: ResolvedInstallPaths;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly fastPathPolicy: GitLauncherFastPathPolicy;
  readonly runCommand: ShimProbeRunner;
}): Promise<{
  readonly gitleaksSourcePath: string | null;
  readonly installed: InstallShimsFromSnapshotResult;
}> {
  const bundledGl = join(params.versionDir, "bin", "gitleaks");
  const gitleaksSourcePath = existsSync(bundledGl)
    ? bundledGl
    : findExecutableOnPath("gitleaks", params.env["PATH"]);
  const installed = await installShimsFromSnapshot({
    snapshotSourceDir: join(params.versionDir, "app", "shims"),
    gitleaksSourcePath,
    installRoot: params.installPaths.installRoot,
    binDir: params.installPaths.binDir,
    shimsDir: params.installPaths.shimsDir,
    privateConfigPath: resolvePrivateGitleaksConfigFile({
      env: params.env,
      homeDir: params.homeDir,
    }),
    fastPathPolicy: params.fastPathPolicy,
    nodeSourcePath: join(params.versionDir, "bin", "node"),
    probeNodeVersion: async (nodePath) => {
      const out = await params.runCommand(nodePath, ["--version"], PROBE_TIMEOUT_MS);
      const ok = out.spawnErrorCode === null && !out.timedOut && out.exitCode === 0;
      return ok ? out.stdout.trim() : null;
    },
    ...(params.env["PATH"] !== undefined ? { envPath: params.env["PATH"] } : {}),
  });
  return { gitleaksSourcePath, installed };
}

export async function probeInstalledGitleaksVersion(
  runCommand: ShimProbeRunner,
  gitleaksPath: string,
  sourcePresent: boolean,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly actual: string | null }> {
  if (!sourcePresent && !existsSync(gitleaksPath)) {
    return { ok: false, actual: null };
  }
  const res = await runCommand(gitleaksPath, ["version"], PROBE_TIMEOUT_MS);
  if (res.spawnErrorCode !== null || res.exitCode !== 0) {
    return { ok: false, actual: null };
  }
  const checked = checkGitleaksVersionOutput(res.stdout, PINNED_GITLEAKS_VERSION);
  return checked.ok ? { ok: true } : { ok: false, actual: checked.actual };
}

const SAFE_USERNAME_RE = /^[a-zA-Z0-9._-]+$/u;

export async function ensureLinuxLingerOrScript(params: {
  readonly uid: number | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stateDir: string;
  readonly runCommand: ShimProbeRunner;
  readonly parseLinger: (stdout: string) => boolean | null;
  readonly writeScript: (stateDir: string, user: string) => Promise<string>;
}): Promise<
  | { readonly kind: "ok" }
  | { readonly kind: "invalid_user"; readonly target: string }
  | { readonly kind: "sudo_script"; readonly scriptPath: string }
> {
  const { uid } = params;
  const user = (params.env["USER"] ?? params.env["LOGNAME"] ?? (uid !== null ? String(uid) : "")).trim();
  const showArgs = uid !== null ? ["show-user", String(uid), "-p", "Linger"] : ["show-user", "-p", "Linger"];
  const showRes = await params.runCommand("loginctl", showArgs, PROBE_TIMEOUT_MS);
  if (showRes.exitCode === 0 && params.parseLinger(showRes.stdout) === true) return { kind: "ok" };
  const target = user.length > 0 ? user : String(uid ?? "");
  const enableRes = await params.runCommand("loginctl", ["--no-ask-password", "enable-linger", target], PROBE_TIMEOUT_MS);
  if (enableRes.exitCode === 0 && !enableRes.timedOut && enableRes.spawnErrorCode === null) return { kind: "ok" };
  if (!SAFE_USERNAME_RE.test(target)) return { kind: "invalid_user", target };
  const scriptPath = await params.writeScript(params.stateDir, target);
  return { kind: "sudo_script", scriptPath };
}
