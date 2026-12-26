import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveCliCredential, type CredentialResolutionResult } from "../index.ts";

const OWNER_FILE_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const OWNER_ENV_TOKEN = "owner_env_token_0123456789abcdef0123456789ab";
const ROLE_TOKEN = "role_token_abcdef0123456789abcdef0123456789";
const ROLE_BACKEND_URL = "http://127.0.0.1:48123";

const TERMINAL_VARIANTS = [
  { name: "HC_TERMINAL_ID", value: "t-acceptance-fake" },
  { name: "HC_TERMINAL_SOCKET", value: "/nonexistent/orca-acceptance/fake-herdr.sock" },
  { name: "HC_SCOPE", value: "fake-acceptance-scope" },
] as const;

const ENV_VARIANTS = [{ name: null, value: null }, ...TERMINAL_VARIANTS] as const;

type EnvVariant = (typeof ENV_VARIANTS)[number];

function terminalEnvFor(variant: EnvVariant): Record<string, string> {
  return variant.name === null ? {} : { [variant.name]: variant.value };
}

function variantLabel(variant: EnvVariant): string {
  return variant.name === null ? "outside a terminal" : `inside a terminal (${variant.name})`;
}

const ROLE_IDENTITY = {
  kind: "role",
  role: "worker",
  machineCode: "m1",
  projectId: "repo:0123456789abcdef",
  workGroupId: "m1:wg1",
  issueNumber: 176,
} as const;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

interface OwnerEverywhere {
  readonly ownerTokenPath: string;
  readonly homeDir: string;
  readonly scratchDir: string;
  readonly env: Readonly<Record<string, string>>;
}

async function createOwnerEverywhere(): Promise<OwnerEverywhere> {
  const root = await mkdtemp(join(tmpdir(), "orca-176-role-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  const orcaHome = join(root, "orca-home");
  const scratchDir = join(root, "scratch");
  await mkdir(join(orcaHome, "config"), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(scratchDir, { recursive: true });
  const ownerTokenPath = join(orcaHome, "config", "owner-credential.json");
  await writeJsonFile(ownerTokenPath, { token: OWNER_FILE_TOKEN });
  return {
    ownerTokenPath,
    homeDir,
    scratchDir,
    env: {
      HOME: homeDir,
      ORCA_HOME: orcaHome,
      HC_SESSION: "orca-acceptance-176-fake",
      ORCA_OWNER_TOKEN: OWNER_ENV_TOKEN,
    },
  };
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
}

function resolveWithEnv(
  ws: OwnerEverywhere,
  env: Readonly<Record<string, string>>,
): Promise<CredentialResolutionResult> {
  const options = {
    env: { ...ws.env, ...env },
    ownerTokenPath: ws.ownerTokenPath,
    realHomeDir: ws.homeDir,
  };
  return resolveCliCredential(options);
}

function projectCredential(result: CredentialResolutionResult) {
  if (result.ok) {
    return { ok: true, token: result.token, source: result.source, backendUrl: result.backendUrl ?? null };
  }
  return {
    ok: false,
    code: result.failure.envelope.error.code,
    detailKey: result.failure.envelope.error.detailKey ?? null,
    exitCode: result.failure.exitCode,
  };
}

for (const variant of ENV_VARIANTS) {
  it(`AC3 role keeps its own credential ${variantLabel(variant)}: ORCA_TOKEN=role token beats owner file and ORCA_OWNER_TOKEN`, async () => {
    const ws = await createOwnerEverywhere();
    const result = projectCredential(
      await resolveWithEnv(ws, { ORCA_TOKEN: ROLE_TOKEN, ...terminalEnvFor(variant) }),
    );
    expect(result).toMatchObject({ ok: true, token: ROLE_TOKEN });
  });

  it(`AC3 role keeps its own credential ${variantLabel(variant)}: ORCA_TOKEN_FILE=restricted role file (identity + backendUrl) beats owner file and ORCA_OWNER_TOKEN`, async () => {
    const ws = await createOwnerEverywhere();
    const roleFile = join(ws.scratchDir, "role-credential.json");
    await writeJsonFile(roleFile, { token: ROLE_TOKEN, identity: ROLE_IDENTITY, backendUrl: ROLE_BACKEND_URL });
    const result = projectCredential(
      await resolveWithEnv(ws, { ORCA_TOKEN_FILE: roleFile, ...terminalEnvFor(variant) }),
    );
    expect(result).toMatchObject({ ok: true, token: ROLE_TOKEN, backendUrl: ROLE_BACKEND_URL });
  });

  it(`AC3 role keeps its own credential ${variantLabel(variant)}: ORCA_TOKEN_FILE=staged role file (backendUrl) beats owner file and ORCA_OWNER_TOKEN`, async () => {
    const ws = await createOwnerEverywhere();
    const roleFile = join(ws.scratchDir, "role-credential.json");
    await writeJsonFile(roleFile, {
      token: ROLE_TOKEN,
      backendUrl: ROLE_BACKEND_URL,
      contractVersion: "v1-0000000000000000",
      isWorkerRole: true,
    });
    const result = projectCredential(
      await resolveWithEnv(ws, { ORCA_TOKEN_FILE: roleFile, ...terminalEnvFor(variant) }),
    );
    expect(result).toMatchObject({ ok: true, token: ROLE_TOKEN, backendUrl: ROLE_BACKEND_URL });
  });
}

const NO_FALLBACK_CASES: ReadonlyArray<{
  readonly label: string;
  readonly prepare: (ws: OwnerEverywhere) => Promise<Readonly<Record<string, string>>>;
}> = [
  {
    label: "ORCA_TOKEN has an invalid format",
    prepare: () => Promise.resolve({ ORCA_TOKEN: "not a valid token!" }),
  },
  {
    label: "ORCA_TOKEN_FILE points at a missing file",
    prepare: (ws) => Promise.resolve({ ORCA_TOKEN_FILE: join(ws.scratchDir, "gone", "role-credential.json") }),
  },
  {
    label: "ORCA_TOKEN_FILE points at an unreadable file (mode 000)",
    prepare: async (ws) => {
      const filePath = join(ws.scratchDir, "unreadable-role-credential.json");
      await writeJsonFile(filePath, { token: ROLE_TOKEN, identity: ROLE_IDENTITY });
      await chmod(filePath, 0o000);
      return { ORCA_TOKEN_FILE: filePath };
    },
  },
  {
    label: "ORCA_TOKEN_FILE content is not valid JSON",
    prepare: async (ws) => {
      const filePath = join(ws.scratchDir, "broken-role-credential.json");
      await writeFile(filePath, "{ this is not json\n", { encoding: "utf8", mode: 0o600 });
      return { ORCA_TOKEN_FILE: filePath };
    },
  },
  {
    label: "ORCA_TOKEN_FILE content matches no credential format",
    prepare: async (ws) => {
      const filePath = join(ws.scratchDir, "odd-role-credential.json");
      await writeJsonFile(filePath, { hello: "world", token: 42 });
      return { ORCA_TOKEN_FILE: filePath };
    },
  },
];

for (const bad of NO_FALLBACK_CASES) {
  it(`AC3 no fallback to the owner credential: ${bad.label} fails UNAUTHORIZED the same with or without terminal variables`, async () => {
    const ws = await createOwnerEverywhere();
    const badEnv = await bad.prepare(ws);
    const baseline = projectCredential(await resolveWithEnv(ws, badEnv));
    expect(baseline).toMatchObject({ ok: false, code: "UNAUTHORIZED" });
    for (const variant of TERMINAL_VARIANTS) {
      const inTerminal = projectCredential(
        await resolveWithEnv(ws, { ...badEnv, [variant.name]: variant.value }),
      );
      expect({ variant: variant.name, result: inTerminal }).toEqual({ variant: variant.name, result: baseline });
    }
  });
}
