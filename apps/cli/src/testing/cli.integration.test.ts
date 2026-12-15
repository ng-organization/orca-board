import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  ListAgentsOutputSchema,
  parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import {
  TEST_ONE_TIME_CODE,
  TEST_OWNER_TOKEN,
  TEST_ROLE_TOKEN,
  startFakeContractBackend,
  type FakeBackendHandle,
} from "./fake-backend.integration-helper.ts";
import { CLI_DETAIL_I18N_KEYS } from "../shared/messages.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    retryable: z.boolean(),
    aiHint: z.string(),
    detailKey: z.string().optional(),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  }),
});

const OpenOutputSchema = z.strictObject({
  url: z.string(),
  expiresAt: z.string(),
  ttlSeconds: z.number().int(),
  opened: z.boolean(),
  warningKey: z.string().optional(),
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

async function createTempOrcaHomeWithOwnerToken(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-cli-int-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "config"), { recursive: true });
  await writeFile(
    join(dir, "config", "owner-credential.json"),
    `${JSON.stringify({ token: TEST_OWNER_TOKEN })}\n`,
    "utf8",
  );
  return dir;
}

async function launchBackend(
  serverContractVersion?: string,
): Promise<FakeBackendHandle> {
  const handle = await startFakeContractBackend(
    serverContractVersion !== undefined ? { serverContractVersion } : undefined,
  );
  cleanups.push(() => handle.close());
  return handle;
}

async function invokeCliCaptured(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  openBrowser?: (url: string) => Promise<{ readonly opened: boolean }>,
): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runOrcaCli(
    argv,
    createDefaultCliDeps({
      env,
      homeDir,
      writeStdout: (t) => {
        stdout.push(t);
      },
      writeStderr: (t) => {
        stderr.push(t);
      },
      ...(openBrowser !== undefined ? { openBrowser } : {}),
    }),
  );
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
}

it("executes orca ls against fake backend using owner credential outside terminal", async () => {
  const orcaHome = await createTempOrcaHomeWithOwnerToken();
  const backend = await launchBackend();
  const res = await invokeCliCaptured(
    ["ls"],
    { ORCA_HOME: orcaHome, ORCA_URL: backend.baseUrl },
    orcaHome,
  );

  expect(res.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(res.stderr).toBe("");
  const parsed = parseJson(res.stdout, ListAgentsOutputSchema);
  expect(parsed.projects).toHaveLength(1);
  expect(parsed.projects[0]?.agents[0]?.machineLabel).toBe("workstation");
  expect(backend.requests).toHaveLength(1);
  expect(backend.requests[0]?.contractVersion).toBe(CONTRACT_VERSION);
  expect(backend.requests[0]?.authorization).toBe(`Bearer ${TEST_OWNER_TOKEN}`);
});

it("uses owner credential by default inside HC_TERMINAL_ID and prefers explicit ORCA_TOKEN for roles", async () => {
  const orcaHome = await createTempOrcaHomeWithOwnerToken();
  const backend = await launchBackend();

  const ownerInTerminal = await invokeCliCaptured(
    ["agents", "list"],
    { ORCA_HOME: orcaHome, ORCA_URL: backend.baseUrl, HC_TERMINAL_ID: "t99" },
    orcaHome,
  );
  expect(ownerInTerminal.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(ownerInTerminal.stderr).toBe("");
  expect(backend.requests).toHaveLength(1);
  expect(backend.requests[0]?.authorization).toBe(`Bearer ${TEST_OWNER_TOKEN}`);

  const roleInTerminal = await invokeCliCaptured(
    ["agents", "list"],
    {
      ORCA_HOME: orcaHome,
      ORCA_URL: backend.baseUrl,
      HC_TERMINAL_ID: "t99",
      ORCA_TOKEN: TEST_ROLE_TOKEN,
    },
    orcaHome,
  );
  expect(roleInTerminal.exitCode).toBe(CLI_EXIT_CODES.OK);
  const roleData = parseJson(roleInTerminal.stdout, ListAgentsOutputSchema);
  expect(roleData.projects[0]?.agents[0]?.machineLabel).toBeNull();
  expect(backend.requests).toHaveLength(2);
  expect(backend.requests[1]?.authorization).toBe(`Bearer ${TEST_ROLE_TOKEN}`);
});

it("executes orca open with #code fragment and rejects role token on owner-only one-time-code", async () => {
  const orcaHome = await createTempOrcaHomeWithOwnerToken();
  const backend = await launchBackend();
  const openedUrls: string[] = [];

  const okRes = await invokeCliCaptured(
    ["open"],
    { ORCA_HOME: orcaHome, ORCA_URL: backend.baseUrl },
    orcaHome,
    (url) => {
      openedUrls.push(url);
      return Promise.resolve({ opened: true });
    },
  );
  expect(okRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  const expectedUrl = `${backend.baseUrl}/#code=${TEST_ONE_TIME_CODE}`;
  expect(openedUrls).toEqual([expectedUrl]);
  const parsed = parseJson(okRes.stdout, OpenOutputSchema);
  expect(parsed.url).toBe(expectedUrl);
  expect(parsed.opened).toBe(true);
  expect(parsed.ttlSeconds).toBe(180);

  const forbidden = await invokeCliCaptured(
    ["open"],
    {
      ORCA_HOME: orcaHome,
      ORCA_URL: backend.baseUrl,
      ORCA_TOKEN: TEST_ROLE_TOKEN,
    },
    orcaHome,
    () => Promise.resolve({ opened: true }),
  );
  expect(forbidden.exitCode).toBe(CLI_EXIT_CODES.AUTH);
  expect(parseJson(forbidden.stderr, ErrorEnvelopeSchema).error.code).toBe(
    "FORBIDDEN",
  );
});

it("exits with VERSION_MISMATCH on 426 and BACKEND_UNAVAILABLE with start hint when backend is down", async () => {
  const orcaHome = await createTempOrcaHomeWithOwnerToken();
  const mismatchBackend = await launchBackend("v1-9999999999999999");

  const mismatch = await invokeCliCaptured(
    ["ls"],
    { ORCA_HOME: orcaHome, ORCA_URL: mismatchBackend.baseUrl },
    orcaHome,
  );
  expect(mismatch.exitCode).toBe(CLI_EXIT_CODES.VERSION_MISMATCH);
  const mismatchPayload = parseJson(mismatch.stderr, ErrorEnvelopeSchema);
  expect(mismatchPayload.error.code).toBe("CONTRACT_VERSION_MISMATCH");
  expect(mismatchPayload.error.aiHint).toBe("restart_cli");

  const deadBackend = await startFakeContractBackend();
  const deadUrl = deadBackend.baseUrl;
  await deadBackend.close();

  const down = await invokeCliCaptured(
    ["ls"],
    { ORCA_HOME: orcaHome, ORCA_URL: deadUrl },
    orcaHome,
  );
  expect(down.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
  const downPayload = parseJson(down.stderr, ErrorEnvelopeSchema);
  expect(downPayload.error.code).toBe("BACKEND_UNAVAILABLE");
  expect(downPayload.error.detailKey).toBe(CLI_DETAIL_I18N_KEYS.BACKEND_NOT_RUNNING);
  expect(downPayload.error.params["startCommand"]).toBe("orca serve");
});
