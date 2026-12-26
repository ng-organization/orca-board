import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveCliCredential, type CredentialResolutionResult } from "../index.ts";

const OWNER_FILE_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const OWNER_ENV_TOKEN = "owner_env_token_0123456789abcdef0123456789ab";
const OWNER_FORMAT_TOKEN = "owner_fmt_token_0123456789abcdef0123456789ab";

const TERMINAL_VARIANTS = [
  { name: "HC_TERMINAL_ID", value: "t-acceptance-fake" },
  { name: "HC_TERMINAL_SOCKET", value: "/nonexistent/orca-acceptance/fake-herdr.sock" },
  { name: "HC_SCOPE", value: "fake-acceptance-scope" },
] as const;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

interface CredentialWorkspace {
  readonly homeDir: string;
  readonly orcaHome: string;
  readonly ownerTokenPath: string;
  readonly scratchDir: string;
  readonly baseEnv: Readonly<Record<string, string>>;
}

async function createCredentialWorkspace(withOwnerFile: boolean): Promise<CredentialWorkspace> {
  const root = await makeTempDir("orca-176-cred-");
  const homeDir = join(root, "home");
  const orcaHome = join(root, "orca-home");
  const scratchDir = join(root, "scratch");
  await mkdir(join(orcaHome, "config"), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(scratchDir, { recursive: true });
  const ownerTokenPath = join(orcaHome, "config", "owner-credential.json");
  if (withOwnerFile) {
    await writeFile(ownerTokenPath, `${JSON.stringify({ token: OWNER_FILE_TOKEN })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
  return {
    homeDir,
    orcaHome,
    ownerTokenPath,
    scratchDir,
    baseEnv: {
      HOME: homeDir,
      ORCA_HOME: orcaHome,
      HC_SESSION: "orca-acceptance-176-fake",
    },
  };
}

function resolveWithEnv(
  ws: CredentialWorkspace,
  env: Readonly<Record<string, string>>,
): Promise<CredentialResolutionResult> {
  const options = {
    env: { ...ws.baseEnv, ...env },
    ownerTokenPath: ws.ownerTokenPath,
    realHomeDir: ws.homeDir,
  };
  return resolveCliCredential(options);
}

function projectCredential(result: CredentialResolutionResult) {
  if (result.ok) {
    return {
      ok: true,
      token: result.token,
      source: result.source,
      backendUrl: result.backendUrl ?? null,
    };
  }
  return {
    ok: false,
    code: result.failure.envelope.error.code,
    detailKey: result.failure.envelope.error.detailKey ?? null,
    exitCode: result.failure.exitCode,
  };
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
}


interface Ac1Case {
  readonly label: string;
  readonly withOwnerFile: boolean;
  readonly prepare: (ws: CredentialWorkspace) => Promise<Readonly<Record<string, string>>>;
}

const AC1_CASES: readonly Ac1Case[] = [
  {
    label: "only the owner credential file",
    withOwnerFile: true,
    prepare: () => Promise.resolve({}),
  },
  {
    label: "only ORCA_OWNER_TOKEN",
    withOwnerFile: false,
    prepare: () => Promise.resolve({ ORCA_OWNER_TOKEN: OWNER_ENV_TOKEN }),
  },
  {
    label: "ORCA_TOKEN_FILE pointing at an owner-format file",
    withOwnerFile: false,
    prepare: async (ws) => {
      const filePath = join(ws.scratchDir, "owner-format.json");
      await writeJsonFile(filePath, { token: OWNER_FORMAT_TOKEN });
      return { ORCA_TOKEN_FILE: filePath };
    },
  },
  {
    label: "ORCA_TOKEN_FILE is a symlink to the owner credential file",
    withOwnerFile: true,
    prepare: async (ws) => {
      const linkPath = join(ws.scratchDir, "symlinked-cred.json");
      await symlink(ws.ownerTokenPath, linkPath);
      return { ORCA_TOKEN_FILE: linkPath };
    },
  },
  {
    label: "ORCA_TOKEN_FILE is a hardlink to the owner credential file",
    withOwnerFile: true,
    prepare: async (ws) => {
      const linkPath = join(ws.scratchDir, "hardlinked-cred.json");
      await link(ws.ownerTokenPath, linkPath);
      return { ORCA_TOKEN_FILE: linkPath };
    },
  },
  {
    label: "no credential at all",
    withOwnerFile: false,
    prepare: () => Promise.resolve({}),
  },
];

it("AC1 baselines outside a terminal: owner file, ORCA_OWNER_TOKEN and owner-format ORCA_TOKEN_FILE resolve; no credential fails UNAUTHORIZED", async () => {
  const ownerFileWs = await createCredentialWorkspace(true);
  expect(projectCredential(await resolveWithEnv(ownerFileWs, {}))).toMatchObject({
    ok: true,
    token: OWNER_FILE_TOKEN,
  });

  const ownerEnvWs = await createCredentialWorkspace(false);
  expect(
    projectCredential(await resolveWithEnv(ownerEnvWs, { ORCA_OWNER_TOKEN: OWNER_ENV_TOKEN })),
  ).toMatchObject({ ok: true, token: OWNER_ENV_TOKEN });

  const ownerFormatWs = await createCredentialWorkspace(false);
  const ownerFormatFile = join(ownerFormatWs.scratchDir, "owner-format.json");
  await writeJsonFile(ownerFormatFile, { token: OWNER_FORMAT_TOKEN });
  expect(
    projectCredential(await resolveWithEnv(ownerFormatWs, { ORCA_TOKEN_FILE: ownerFormatFile })),
  ).toMatchObject({ ok: true, token: OWNER_FORMAT_TOKEN });

  const emptyWs = await createCredentialWorkspace(false);
  expect(projectCredential(await resolveWithEnv(emptyWs, {}))).toMatchObject({
    ok: false,
    code: "UNAUTHORIZED",
  });
});

for (const ac1 of AC1_CASES) {
  for (const variant of TERMINAL_VARIANTS) {
    it(`AC1 credential is terminal-independent (${variant.name}): ${ac1.label}`, async () => {
      const ws = await createCredentialWorkspace(ac1.withOwnerFile);
      const env = await ac1.prepare(ws);
      const baseline = projectCredential(await resolveWithEnv(ws, env));
      const inTerminal = projectCredential(
        await resolveWithEnv(ws, { ...env, [variant.name]: variant.value }),
      );
      expect(inTerminal).toEqual(baseline);
    });
  }
}
