import { expect, it } from "vitest";
import { resolveCliCredential } from "./credentials.ts";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS } from "../shared/messages.ts";

const VALID_OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const VALID_OWNER_ENV_TOKEN = "owner_env_0123456789abcdef0123456789abcdef01";
const VALID_ROLE_TOKEN = "role_token_abcdef0123456789abcdef0123456789";

const OWNER_JSON = JSON.stringify({ token: VALID_OWNER_TOKEN });
const ROLE_JSON = JSON.stringify({
  token: VALID_ROLE_TOKEN,
  identity: {
    kind: "role",
    role: "worker",
    machineCode: "m1",
    projectId: "repo:0123456789abcdef",
    workGroupId: "m1:wg1",
    issueNumber: 56,
  },
});

it("resolves credentials in priority order ORCA_TOKEN > ORCA_TOKEN_FILE > ORCA_OWNER_TOKEN > owner file regardless of terminal env", async () => {
  const ownerPath = "/tmp/isolated-orca/config/owner-credential.json";
  const roleFile = "/tmp/isolated-orca/role-worker-1.json";

  const fromOrcaToken = await resolveCliCredential({
    env: {
      HC_TERMINAL_ID: "t42",
      ORCA_TOKEN: VALID_ROLE_TOKEN,
      ORCA_TOKEN_FILE: roleFile,
      ORCA_OWNER_TOKEN: VALID_OWNER_ENV_TOKEN,
    },
    ownerTokenPath: ownerPath,
    readFileOutcome: () => Promise.resolve({ ok: true, text: OWNER_JSON }),
  });
  expect(fromOrcaToken).toEqual({
    ok: true,
    token: VALID_ROLE_TOKEN,
    source: "env",
  });

  const fromTokenFile = await resolveCliCredential({
    env: {
      HC_TERMINAL_ID: "t42",
      ORCA_TOKEN_FILE: roleFile,
      ORCA_OWNER_TOKEN: VALID_OWNER_ENV_TOKEN,
    },
    ownerTokenPath: ownerPath,
    readFileOutcome: (filePath) =>
      Promise.resolve({ ok: true, text: filePath === roleFile ? ROLE_JSON : OWNER_JSON }),
  });
  expect(fromTokenFile).toEqual({
    ok: true,
    token: VALID_ROLE_TOKEN,
    source: "token_file",
  });

  const fromOwnerEnv = await resolveCliCredential({
    env: { HC_TERMINAL_ID: "t42", ORCA_OWNER_TOKEN: VALID_OWNER_ENV_TOKEN },
    ownerTokenPath: ownerPath,
    readFileOutcome: () => Promise.resolve({ ok: true, text: OWNER_JSON }),
  });
  expect(fromOwnerEnv).toEqual({
    ok: true,
    token: VALID_OWNER_ENV_TOKEN,
    source: "env",
  });

  const fromOwnerFile = await resolveCliCredential({
    env: { HC_TERMINAL_ID: "t42" },
    ownerTokenPath: ownerPath,
    readFileOutcome: (filePath) =>
      Promise.resolve(
        filePath === ownerPath
          ? { ok: true, text: OWNER_JSON }
          : { ok: false, kind: "not_found", code: "ENOENT" },
      ),
  });
  expect(fromOwnerFile).toEqual({
    ok: true,
    token: VALID_OWNER_TOKEN,
    source: "owner_file",
  });
});

it("accepts stageRoleAssets and owner-format ORCA_TOKEN_FILE schemas and propagates backendUrl", async () => {
  const ownerPath = "/tmp/isolated-orca/config/owner-credential.json";
  const stagedRoleFile = "/tmp/isolated-orca/staged-role-credential.json";
  const stagedJson = JSON.stringify({
    token: VALID_ROLE_TOKEN,
    backendUrl: "http://127.0.0.1:49999/api",
    contractVersion: "1.0.0",
    isWorkerRole: true,
  });
  const fromStagedFile = await resolveCliCredential({
    env: { HC_TERMINAL_ID: "t42", ORCA_TOKEN_FILE: stagedRoleFile },
    ownerTokenPath: ownerPath,
    readFileOutcome: () => Promise.resolve({ ok: true, text: stagedJson }),
  });
  expect(fromStagedFile).toEqual({
    ok: true,
    token: VALID_ROLE_TOKEN,
    source: "token_file",
    backendUrl: "http://127.0.0.1:49999/api",
  });

  const fromOwnerFormatFile = await resolveCliCredential({
    env: { HC_TERMINAL_ID: "t42", ORCA_TOKEN_FILE: "/tmp/owner-copy.json" },
    ownerTokenPath: ownerPath,
    readFileOutcome: () => Promise.resolve({ ok: true, text: OWNER_JSON }),
  });
  expect(fromOwnerFormatFile).toEqual({
    ok: true,
    token: VALID_OWNER_TOKEN,
    source: "token_file",
  });
});

it("fails UNAUTHORIZED without falling back when explicit ORCA_TOKEN or ORCA_TOKEN_FILE is invalid or unreadable", async () => {
  const ownerPath = "/tmp/isolated-orca/config/owner-credential.json";

  const badEnvToken = await resolveCliCredential({
    env: { ORCA_TOKEN: "not valid!", ORCA_OWNER_TOKEN: VALID_OWNER_ENV_TOKEN },
    ownerTokenPath: ownerPath,
    readFileOutcome: () => Promise.resolve({ ok: true, text: OWNER_JSON }),
  });
  expect(badEnvToken.ok).toBe(false);
  expect(!badEnvToken.ok ? badEnvToken.failure.exitCode : -1).toBe(CLI_EXIT_CODES.AUTH);
  expect(!badEnvToken.ok ? badEnvToken.failure.envelope.error.detailKey : "").toBe(
    CLI_DETAIL_I18N_KEYS.CREDENTIAL_INVALID,
  );

  const missingTokenFile = await resolveCliCredential({
    env: { ORCA_TOKEN_FILE: "/tmp/missing.json", ORCA_OWNER_TOKEN: VALID_OWNER_ENV_TOKEN },
    ownerTokenPath: ownerPath,
    readFileOutcome: (filePath) =>
      Promise.resolve(
        filePath === ownerPath
          ? { ok: true, text: OWNER_JSON }
          : { ok: false, kind: "not_found", code: "ENOENT" },
      ),
  });
  expect(missingTokenFile.ok).toBe(false);
  expect(!missingTokenFile.ok ? missingTokenFile.failure.envelope.error.detailKey : "").toBe(
    CLI_DETAIL_I18N_KEYS.CREDENTIAL_MISSING,
  );

  const eaccesResult = await resolveCliCredential({
    env: {},
    ownerTokenPath: ownerPath,
    readFileOutcome: () =>
      Promise.resolve({ ok: false, kind: "fs_error", code: "EACCES" }),
  });
  expect(eaccesResult.ok).toBe(false);
  expect(!eaccesResult.ok ? eaccesResult.failure.exitCode : -1).toBe(
    CLI_EXIT_CODES.AUTH,
  );
  expect(
    !eaccesResult.ok ? eaccesResult.failure.envelope.error.detailKey : "",
  ).toBe(CLI_DETAIL_I18N_KEYS.CREDENTIAL_UNREADABLE);
});

it("treats empty string ORCA_TOKEN / ORCA_TOKEN_FILE as unset so SANITIZED_ROLE_ENV and SANITIZED_LAUNCH_ENV_OVERRIDES keep working", async () => {
  const ownerPath = "/tmp/isolated-orca/config/owner-credential.json";
  const roleFile = "/tmp/isolated-orca/role-worker-1.json";

  const stagedRoleEnv = await resolveCliCredential({
    env: {
      ORCA_OWNER_TOKEN: "",
      ORCA_TOKEN: "",
      ORCA_TOKEN_FILE: roleFile,
    },
    ownerTokenPath: ownerPath,
    readFileOutcome: (filePath) =>
      Promise.resolve({ ok: true, text: filePath === roleFile ? ROLE_JSON : OWNER_JSON }),
  });
  expect(stagedRoleEnv).toEqual({
    ok: true,
    token: VALID_ROLE_TOKEN,
    source: "token_file",
  });

  const sanitizedLaunchToOwnerEnv = await resolveCliCredential({
    env: {
      ORCA_TOKEN: "",
      ORCA_TOKEN_FILE: "",
      ORCA_OWNER_TOKEN: VALID_OWNER_ENV_TOKEN,
    },
    ownerTokenPath: ownerPath,
    readFileOutcome: () => Promise.resolve({ ok: true, text: OWNER_JSON }),
  });
  expect(sanitizedLaunchToOwnerEnv).toEqual({
    ok: true,
    token: VALID_OWNER_ENV_TOKEN,
    source: "env",
  });

  const sanitizedLaunchToOwnerFile = await resolveCliCredential({
    env: {
      ORCA_OWNER_TOKEN: "",
      ORCA_TOKEN: "",
      ORCA_TOKEN_FILE: "",
    },
    ownerTokenPath: ownerPath,
    readFileOutcome: (filePath) =>
      Promise.resolve(
        filePath === ownerPath
          ? { ok: true, text: OWNER_JSON }
          : { ok: false, kind: "not_found", code: "ENOENT" },
      ),
  });
  expect(sanitizedLaunchToOwnerFile).toEqual({
    ok: true,
    token: VALID_OWNER_TOKEN,
    source: "owner_file",
  });
});

async function resolveAndRecordReads(
  env: Readonly<Record<string, string>>,
  ownerTokenPath: string,
) {
  const reads: string[] = [];
  const res = await resolveCliCredential({
    env,
    ownerTokenPath,
    readFileOutcome: (filePath) => {
      reads.push(filePath);
      return Promise.resolve({ ok: true, text: ROLE_JSON });
    },
  });
  return {
    ok: res.ok,
    exitCode: !res.ok ? res.failure.exitCode : -1,
    detailKey: !res.ok ? res.failure.envelope.error.detailKey : "",
    reads,
  };
}

it("rejects whitespace-only ORCA_TOKEN / ORCA_TOKEN_FILE as UNAUTHORIZED without reading files or falling back", async () => {
  const ownerPath = "/tmp/isolated-orca/config/owner-credential.json";
  const roleFile = "/tmp/isolated-orca/role-worker-1.json";
  const expected = {
    ok: false,
    exitCode: CLI_EXIT_CODES.AUTH,
    detailKey: CLI_DETAIL_I18N_KEYS.CREDENTIAL_INVALID,
    reads: [],
  };

  for (const blank of [" ", "   ", "\t", "\n"]) {
    expect(
      await resolveAndRecordReads(
        { ORCA_TOKEN: blank, ORCA_TOKEN_FILE: roleFile, ORCA_OWNER_TOKEN: VALID_OWNER_ENV_TOKEN },
        ownerPath,
      ),
    ).toEqual(expected);
    expect(
      await resolveAndRecordReads(
        { ORCA_TOKEN_FILE: blank, ORCA_OWNER_TOKEN: VALID_OWNER_ENV_TOKEN },
        ownerPath,
      ),
    ).toEqual(expected);
  }
});

it("trims valid padded ORCA_TOKEN / ORCA_TOKEN_FILE values and preserves ORCA_OWNER_TOKEN whitespace fallback", async () => {
  const ownerPath = "/tmp/isolated-orca/config/owner-credential.json";
  const roleFile = "/tmp/isolated-orca/role-worker-1.json";

  const paddedToken = await resolveCliCredential({
    env: { ORCA_TOKEN: `  ${VALID_ROLE_TOKEN}  ` },
    ownerTokenPath: ownerPath,
  });
  expect(paddedToken).toEqual({
    ok: true,
    token: VALID_ROLE_TOKEN,
    source: "env",
  });

  const paddedFile = await resolveCliCredential({
    env: { ORCA_TOKEN_FILE: `  ${roleFile}  ` },
    ownerTokenPath: ownerPath,
    readFileOutcome: (filePath) =>
      Promise.resolve(
        filePath === roleFile
          ? { ok: true, text: ROLE_JSON }
          : { ok: false, kind: "not_found", code: "ENOENT" },
      ),
  });
  expect(paddedFile).toEqual({
    ok: true,
    token: VALID_ROLE_TOKEN,
    source: "token_file",
  });

  // ORCA_OWNER_TOKEN keeps readNonEmptyEnv semantics (whitespace-only falls through to owner file).
  const blankOwnerEnv = await resolveCliCredential({
    env: { ORCA_OWNER_TOKEN: " " },
    ownerTokenPath: ownerPath,
    readFileOutcome: (filePath) =>
      Promise.resolve(
        filePath === ownerPath
          ? { ok: true, text: OWNER_JSON }
          : { ok: false, kind: "not_found", code: "ENOENT" },
      ),
  });
  expect(blankOwnerEnv).toEqual({
    ok: true,
    token: VALID_OWNER_TOKEN,
    source: "owner_file",
  });
});
