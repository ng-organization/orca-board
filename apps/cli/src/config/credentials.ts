import { resolve } from "node:path";
import {
  BearerTokenSchema,
  OwnerCredentialFileSchema,
  RestrictedCredentialFileSchema,
  parseJson,
  type BearerToken,
} from "@orca-board/contract";
import { readNonEmptyEnv } from "./config.ts";
import { defaultReadFileOutcome, type ReadFileOutcome } from "../shared/fs-defaults.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  type CliDetailKey,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";
import { readFileOutcomeWithGuard } from "../shared/owner-copy-guard.ts";

export { OwnerCredentialFileSchema, RestrictedCredentialFileSchema };

export type CredentialSource = "env" | "token_file" | "owner_file";

export type CredentialResolutionResult =
  | {
      readonly ok: true;
      readonly token: BearerToken;
      readonly source: CredentialSource;
      readonly backendUrl?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

export interface ResolveCredentialOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly ownerTokenPath: string;
  readonly realHomeDir?: string;
  readonly orcaHomeOverride?: string;
  readonly readFileOutcome?: (filePath: string) => Promise<ReadFileOutcome>;
  readonly translator?: CliTranslator;
}

function unauthorizedFailure(
  detailKey: CliDetailKey,
  params: Readonly<Record<string, string | number | boolean>> = {},
  translator?: CliTranslator,
): CredentialResolutionResult {
  return {
    ok: false,
    failure: buildCliFailure({
      code: "UNAUTHORIZED",
      params: { ...params },
      retryable: false,
      aiHint: "check_credentials",
      detailKey,
      ...(translator !== undefined ? { translator } : {}),
    }),
  };
}

function validateRawBearerToken(
  raw: string,
  source: CredentialSource,
  translator?: CliTranslator,
): CredentialResolutionResult {
  const parsed = BearerTokenSchema.safeParse(raw.trim());
  if (!parsed.success) {
    return unauthorizedFailure(CLI_DETAIL_I18N_KEYS.CREDENTIAL_INVALID, {}, translator);
  }
  return { ok: true, token: parsed.data, source };
}

function parseOwnerCredentialContent(
  raw: string,
  source: CredentialSource,
  translator?: CliTranslator,
): CredentialResolutionResult {
  try {
    const ownerCred = parseJson(raw, OwnerCredentialFileSchema);
    return { ok: true, token: ownerCred.token, source };
  } catch (err: unknown) {
    if (err instanceof Error) {
      return unauthorizedFailure(CLI_DETAIL_I18N_KEYS.CREDENTIAL_INVALID, {}, translator);
    }
    throw err;
  }
}

function parseExplicitTokenFileContent(
  raw: string,
  translator?: CliTranslator,
): CredentialResolutionResult {
  try {
    const restricted = parseJson(raw, RestrictedCredentialFileSchema);
    return {
      ok: true,
      token: restricted.token,
      source: "token_file",
      ...(restricted.backendUrl !== undefined ? { backendUrl: restricted.backendUrl } : {}),
    };
  } catch (err: unknown) {
    if (err instanceof Error) {
      return parseOwnerCredentialContent(raw, "token_file", translator);
    }
    throw err;
  }
}

function readFailureToCredentialResult(
  outcome: Extract<ReadFileOutcome, { readonly ok: false }>,
  missingKey: CliDetailKey,
  translator?: CliTranslator,
): CredentialResolutionResult {
  return outcome.kind === "fs_error"
    ? unauthorizedFailure(
        CLI_DETAIL_I18N_KEYS.CREDENTIAL_UNREADABLE,
        { fsErrorCode: outcome.code },
        translator,
      )
    : unauthorizedFailure(missingKey, {}, translator);
}

function readExplicitRoleEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: "ORCA_TOKEN" | "ORCA_TOKEN_FILE",
): string | undefined {
  const raw = env[key];
  // Empty string ("") is treated as cleared/unset (used by SANITIZED_ROLE_ENV and
  // SANITIZED_LAUNCH_ENV_OVERRIDES); any non-empty value, including whitespace-only,
  // is an explicit role credential that must never fall back to owner credentials.
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

async function resolveFromExplicitTokenFile(
  tokenFilePath: string,
  options: ResolveCredentialOptions,
): Promise<CredentialResolutionResult> {
  const trimmedPath = tokenFilePath.trim();
  if (trimmedPath.length === 0) {
    return unauthorizedFailure(CLI_DETAIL_I18N_KEYS.CREDENTIAL_INVALID, {}, options.translator);
  }
  const readFileOutcome = options.readFileOutcome ?? defaultReadFileOutcome;
  const guarded = await readFileOutcomeWithGuard(
    resolve(trimmedPath),
    readFileOutcome,
    options.translator,
  );
  if (!guarded.ok) return guarded;
  const readRes = guarded.outcome;
  if (!readRes.ok) {
    return readFailureToCredentialResult(
      readRes,
      CLI_DETAIL_I18N_KEYS.CREDENTIAL_MISSING,
      options.translator,
    );
  }
  return parseExplicitTokenFileContent(readRes.text, options.translator);
}

export async function resolveCliCredential(
  options: ResolveCredentialOptions,
): Promise<CredentialResolutionResult> {
  const envToken = readExplicitRoleEnv(options.env, "ORCA_TOKEN");
  if (envToken !== undefined) {
    return validateRawBearerToken(envToken, "env", options.translator);
  }
  const tokenFile = readExplicitRoleEnv(options.env, "ORCA_TOKEN_FILE");
  if (tokenFile !== undefined) {
    return resolveFromExplicitTokenFile(tokenFile, options);
  }
  const ownerEnvToken = readNonEmptyEnv(options.env, "ORCA_OWNER_TOKEN");
  if (ownerEnvToken !== undefined) {
    return validateRawBearerToken(ownerEnvToken, "env", options.translator);
  }

  const readFileOutcome = options.readFileOutcome ?? defaultReadFileOutcome;
  const guarded = await readFileOutcomeWithGuard(
    options.ownerTokenPath,
    readFileOutcome,
    options.translator,
  );
  if (!guarded.ok) return guarded;
  const ownerRead = guarded.outcome;
  if (!ownerRead.ok) {
    return readFailureToCredentialResult(
      ownerRead,
      CLI_DETAIL_I18N_KEYS.CREDENTIAL_MISSING,
      options.translator,
    );
  }
  return parseOwnerCredentialContent(ownerRead.text, "owner_file", options.translator);
}
