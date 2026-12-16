import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { readNonEmptyEnv } from "./data-locations.ts";

export const DEFAULT_TAILSCALE_BIN = "tailscale";
export const MACOS_TAILSCALE_APP_BIN =
  "/Applications/Tailscale.app/Contents/MacOS/tailscale";
export const ORCA_TAILSCALE_APP_BIN_ENV = "ORCA_TAILSCALE_APP_BIN";
export const TAILSCALE_BE_CLI_ENV = "TAILSCALE_BE_CLI";

export type TailscaleCommandSource =
  | "explicit"
  | "path"
  | "macos_app"
  | "fallback";

export interface ResolveTailscaleCommandOptions {
  readonly bin?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly macosAppBin?: string | undefined;
  readonly pathDelimiter?: string | undefined;
}

export interface ResolvedTailscaleCommand {
  readonly bin: string;
  readonly env: Record<string, string | undefined>;
  readonly source: TailscaleCommandSource;
}

function normalizeOptionalString(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isErrnoError(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    typeof err.code === "string"
  );
}

function isExecutableRegularFile(candidate: string): boolean {
  if (candidate.length === 0 || candidate.includes("\0")) {
    return false;
  }
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    accessSync(candidate, constants.X_OK);
    return true;
  } catch (err: unknown) {
    if (isErrnoError(err)) {
      return false;
    }
    throw err;
  }
}

function findExecutableInPath(
  pathValue: string | undefined,
  sep: string,
): string | null {
  if (pathValue === undefined || pathValue.length === 0) {
    return null;
  }
  for (const rawDir of pathValue.split(sep)) {
    const dir = rawDir.trim();
    if (dir.length === 0) {
      continue;
    }
    const candidate = join(dir, DEFAULT_TAILSCALE_BIN);
    if (isExecutableRegularFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveMacosAppCandidate(
  baseEnv: Readonly<Record<string, string | undefined>>,
  options?: ResolveTailscaleCommandOptions,
): string | null {
  const appOverride =
    normalizeOptionalString(options?.macosAppBin) ??
    readNonEmptyEnv(baseEnv, ORCA_TAILSCALE_APP_BIN_ENV);
  if (appOverride !== undefined) {
    return isExecutableRegularFile(appOverride) ? appOverride : null;
  }
  const platform = options?.platform ?? process.platform;
  if (platform === "darwin" && isExecutableRegularFile(MACOS_TAILSCALE_APP_BIN)) {
    return MACOS_TAILSCALE_APP_BIN;
  }
  return null;
}

export function resolveTailscaleCommand(
  options?: ResolveTailscaleCommandOptions,
): ResolvedTailscaleCommand {
  const baseEnv = options?.env ?? process.env;
  const childEnv: Record<string, string | undefined> = {
    ...baseEnv,
    [TAILSCALE_BE_CLI_ENV]: "1",
  };
  const configuredBin = normalizeOptionalString(options?.bin);
  if (configuredBin !== undefined && configuredBin !== DEFAULT_TAILSCALE_BIN) {
    return {
      bin: configuredBin,
      env: childEnv,
      source: "explicit",
    };
  }

  const sep = options?.pathDelimiter ?? delimiter;
  const pathHit = findExecutableInPath(baseEnv["PATH"], sep);
  if (pathHit !== null) {
    return {
      bin: pathHit,
      env: childEnv,
      source: "path",
    };
  }

  const appHit = resolveMacosAppCandidate(baseEnv, options);
  if (appHit !== null) {
    return {
      bin: appHit,
      env: childEnv,
      source: "macos_app",
    };
  }

  return {
    bin: DEFAULT_TAILSCALE_BIN,
    env: childEnv,
    source: "fallback",
  };
}
