import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ListAgentsOutputSchema, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import {
  TEST_OWNER_TOKEN,
  TEST_ROLE_TOKEN,
  startFakeContractBackend,
  type FakeBackendHandle,
} from "./fake-backend.integration-helper.ts";

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../bin.ts");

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

const CliErrSchema = z.object({ error: z.object({ code: z.string() }) });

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

interface SpawnResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runOrcaBin(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<SpawnResult> {
  return new Promise<SpawnResult>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      resolvePromise({
        exitCode: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

interface OwnerHome {
  readonly root: string;
  readonly baseEnv: Readonly<Record<string, string>>;
}

async function createOwnerHome(): Promise<OwnerHome> {
  const root = await mkdtemp(join(tmpdir(), "orca-176-e2e-"));
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const homeDir = join(root, "home");
  const orcaHome = join(root, "orca-home");
  await mkdir(join(orcaHome, "config"), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await writeFile(
    join(orcaHome, "config", "owner-credential.json"),
    `${JSON.stringify({ token: TEST_OWNER_TOKEN })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return {
    root,
    baseEnv: {
      HOME: homeDir,
      ORCA_HOME: orcaHome,
      ORCA_LANG: "zh-CN",
      XDG_CONFIG_HOME: join(homeDir, ".config"),
      XDG_DATA_HOME: join(homeDir, ".local", "share"),
      XDG_STATE_HOME: join(homeDir, ".local", "state"),
      XDG_RUNTIME_DIR: join(root, "runtime"),
      HC_SESSION: "orca-acceptance-176-fake",
    },
  };
}

async function launchBackend(): Promise<FakeBackendHandle> {
  const backend = await startFakeContractBackend();
  cleanups.push(() => backend.close());
  return backend;
}

function authorizationsSince(backend: FakeBackendHandle, start: number): readonly (string | undefined)[] {
  return backend.requests.slice(start).map((r) => r.authorization);
}


for (const variant of TERMINAL_VARIANTS) {
  it(`AC2 real orca binary inside a terminal (${variant.name}) uses the owner credential file for orca ls`, async () => {
    const home = await createOwnerHome();
    const backend = await launchBackend();
    const env = { ...home.baseEnv, ORCA_URL: backend.baseUrl };

    const baseline = await runOrcaBin(["ls"], env);
    expect(baseline.exitCode).toBe(CLI_EXIT_CODES.OK);
    const afterBaseline = backend.requests.length;
    expect(authorizationsSince(backend, 0)).toEqual([`Bearer ${TEST_OWNER_TOKEN}`]);

    const inTerminal = await runOrcaBin(["ls"], { ...env, [variant.name]: variant.value });
    expect(inTerminal.stderr).toBe("");
    expect(inTerminal.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(authorizationsSince(backend, afterBaseline)).toEqual([`Bearer ${TEST_OWNER_TOKEN}`]);
    expect(parseJson(inTerminal.stdout, ListAgentsOutputSchema)).toEqual(
      parseJson(baseline.stdout, ListAgentsOutputSchema),
    );
  });
}


for (const variant of ENV_VARIANTS) {
  it(`AC3 real orca binary ${variantLabel(variant)}: ORCA_TOKEN=role token is sent, not the owner token`, async () => {
    const home = await createOwnerHome();
    const backend = await launchBackend();
    const res = await runOrcaBin(["ls"], {
      ...home.baseEnv,
      ORCA_URL: backend.baseUrl,
      ORCA_OWNER_TOKEN: TEST_OWNER_TOKEN,
      ORCA_TOKEN: TEST_ROLE_TOKEN,
      ...terminalEnvFor(variant),
    });
    expect(res.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(authorizationsSince(backend, 0)).toEqual([`Bearer ${TEST_ROLE_TOKEN}`]);
  });

  it(`AC3 real orca binary ${variantLabel(variant)}: ORCA_TOKEN_FILE=restricted role file sends the role token to the file's backendUrl`, async () => {
    const home = await createOwnerHome();
    const backend = await launchBackend();
    const roleFile = join(home.root, "role-credential.json");
    await writeFile(
      roleFile,
      `${JSON.stringify({ token: TEST_ROLE_TOKEN, identity: ROLE_IDENTITY, backendUrl: backend.baseUrl })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    const res = await runOrcaBin(["ls"], {
      ...home.baseEnv,
      ORCA_OWNER_TOKEN: TEST_OWNER_TOKEN,
      ORCA_TOKEN_FILE: roleFile,
      ...terminalEnvFor(variant),
    });
    expect(res.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(authorizationsSince(backend, 0)).toEqual([`Bearer ${TEST_ROLE_TOKEN}`]);
  });
}

interface NoFallbackCase {
  readonly label: string;
  readonly prepare: (home: OwnerHome) => Promise<Readonly<Record<string, string>>>;
}

const NO_FALLBACK_CASES: readonly NoFallbackCase[] = [
  {
    label: "ORCA_TOKEN has an invalid format",
    prepare: () => Promise.resolve({ ORCA_TOKEN: "not a valid token!" }),
  },
  {
    label: "ORCA_TOKEN_FILE points at a missing file",
    prepare: (home) => Promise.resolve({ ORCA_TOKEN_FILE: join(home.root, "gone", "role-credential.json") }),
  },
  {
    label: "ORCA_TOKEN_FILE points at an unreadable file (mode 000)",
    prepare: async (home) => {
      const filePath = join(home.root, "unreadable-role-credential.json");
      await writeFile(
        filePath,
        `${JSON.stringify({ token: TEST_ROLE_TOKEN, identity: ROLE_IDENTITY })}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await chmod(filePath, 0o000);
      return { ORCA_TOKEN_FILE: filePath };
    },
  },
  {
    label: "ORCA_TOKEN_FILE content is not valid JSON",
    prepare: async (home) => {
      const filePath = join(home.root, "broken-role-credential.json");
      await writeFile(filePath, "{ this is not json\n", { encoding: "utf8", mode: 0o600 });
      return { ORCA_TOKEN_FILE: filePath };
    },
  },
  {
    label: "ORCA_TOKEN_FILE content matches no credential format",
    prepare: async (home) => {
      const filePath = join(home.root, "odd-role-credential.json");
      await writeFile(filePath, `${JSON.stringify({ hello: "world", token: 42 })}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      return { ORCA_TOKEN_FILE: filePath };
    },
  },
];

for (const bad of NO_FALLBACK_CASES) {
  it(`AC3 no fallback, real orca binary: ${bad.label} fails UNAUTHORIZED and never sends the owner token (with and without terminal variables)`, async () => {
    const home = await createOwnerHome();
    const backend = await launchBackend();
    const badEnv = await bad.prepare(home);
    for (const variant of ENV_VARIANTS) {
      const start = backend.requests.length;
      const res = await runOrcaBin(["ls"], {
        ...home.baseEnv,
        ORCA_URL: backend.baseUrl,
        ORCA_OWNER_TOKEN: TEST_OWNER_TOKEN,
        ...badEnv,
        ...terminalEnvFor(variant),
      });
      expect({ variant: variant.name, exitCode: res.exitCode, stdout: res.stdout }).toEqual({
        variant: variant.name,
        exitCode: CLI_EXIT_CODES.AUTH,
        stdout: "",
      });
      expect(parseJson(res.stderr, CliErrSchema).error.code).toBe("UNAUTHORIZED");
      expect(res.stderr).not.toContain(TEST_OWNER_TOKEN);
      expect(
        authorizationsSince(backend, start).filter((auth) => auth !== undefined),
      ).toEqual([]);
    }
  });
}
