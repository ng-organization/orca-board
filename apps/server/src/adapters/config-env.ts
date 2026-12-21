import { hostname } from "node:os";
import {
  BoardLocaleSchema,
  BoardMachineNameSchema,
  DEFAULT_LOCAL_MACHINE_FALLBACK_NAME,
  MAX_MACHINE_NAME_LENGTH,
  isInternalMachineCodeLabel,
  sanitizeConfigErrorText,
  type BoardLocale,
} from "@orca-board/contract";
import {
  ORCA_DEFAULT_LOCALE_ENV,
  ORCA_MACHINE_NAME_ENV,
} from "@orca-board/host-runtime";
import { truncateUtf16Safe } from "./path-scrubber.ts";

export interface EnvConfigIssue {
  readonly source: string;
  readonly line: null;
  readonly column: null;
  readonly path: string;
  readonly message: string;
  readonly hint: string;
}

export function readOptionalEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | null {
  const trimmed = env[key]?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
}

export function resolveLocalMachineDisplayName(
  configuredName: string | null,
  rawHostname: string = hostname(),
): string {
  if (configuredName !== null) {
    const trimmed = configuredName.trim();
    if (trimmed.length > 0 && !isInternalMachineCodeLabel(trimmed)) {
      return truncateUtf16Safe(trimmed, MAX_MACHINE_NAME_LENGTH);
    }
  }
  const stripped = rawHostname.trim().replace(/\.local\.?$/iu, "").trim();
  if (stripped.length > 0 && !isInternalMachineCodeLabel(stripped)) {
    return truncateUtf16Safe(stripped, MAX_MACHINE_NAME_LENGTH);
  }
  return DEFAULT_LOCAL_MACHINE_FALLBACK_NAME;
}

export function resolveEnvDefaultLocale(
  env: Readonly<Record<string, string | undefined>>,
  onError: (issue: EnvConfigIssue) => never,
): BoardLocale | null {
  const raw = readOptionalEnv(env, ORCA_DEFAULT_LOCALE_ENV);
  if (raw === null) return null;
  const parsed = BoardLocaleSchema.safeParse(raw);
  if (!parsed.success) {
    onError({
      source: `env:${ORCA_DEFAULT_LOCALE_ENV}`,
      line: null,
      column: null,
      path: "board.default_locale",
      message: `Expected "zh-CN" or "en", got "${sanitizeConfigErrorText(raw)}"`,
      hint: `Set ${ORCA_DEFAULT_LOCALE_ENV} to "zh-CN" or "en", or unset it to use [board].default_locale / browser language.`,
    });
  }
  return parsed.data;
}

export function resolveEnvMachineName(
  env: Readonly<Record<string, string | undefined>>,
  onError: (issue: EnvConfigIssue) => never,
): string | null {
  const raw = readOptionalEnv(env, ORCA_MACHINE_NAME_ENV);
  if (raw === null) return null;
  const parsed = BoardMachineNameSchema.safeParse(raw);
  if (!parsed.success) {
    onError({
      source: `env:${ORCA_MACHINE_NAME_ENV}`,
      line: null,
      column: null,
      path: "board.machine_name",
      message: sanitizeConfigErrorText(parsed.error.issues[0]?.message ?? "Invalid machine name"),
      hint: `Set ${ORCA_MACHINE_NAME_ENV} to a non-empty name (1–${String(MAX_MACHINE_NAME_LENGTH)} characters) without internal codes like "m1", or unset it to use [board].machine_name / system hostname.`,
    });
  }
  return parsed.data;
}
