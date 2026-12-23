import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  ListDevicesOutputSchema,
  PAIRING_TTL_SECONDS,
  RevokeDeviceOutputSchema,
  formatPairingShortCode,
  parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import {
  TEST_ONE_TIME_CODE,
  TEST_OWNER_TOKEN,
  TEST_ROLE_TOKEN,
} from "../testing/fake-backend.integration-helper.ts";
import {
  TEST_DEVICE_ID_1,
  TEST_DEVICE_ID_2,
  TEST_PAIRING_SHORT_CODE,
  startFakeSegment2Backend,
  type FakeSegment2BackendHandle,
} from "./fake-pairing-backend.integration-helper.ts";
import { CLI_DETAIL_I18N_KEYS } from "../shared/messages.ts";
import type { PairingScreenShowOptions } from "./qr.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import type { TailscaleCommandRunner } from "./tailscale.ts";

const ErrSchema = z.object({
  error: z.object({
    code: z.string(),
    aiHint: z.string(),
    detailKey: z.string().optional(),
  }),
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

async function createTempOrcaHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-cli-seg2-int-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "config"), { recursive: true });
  await writeFile(
    join(dir, "config", "owner-credential.json"),
    `${JSON.stringify({ token: TEST_OWNER_TOKEN })}\n`,
    "utf8",
  );
  return dir;
}

async function launchSeg2Backend(
  serverContractVersion?: string,
): Promise<FakeSegment2BackendHandle> {
  const handle = await startFakeSegment2Backend(
    serverContractVersion !== undefined ? { serverContractVersion } : undefined,
  );
  cleanups.push(() => handle.close());
  return handle;
}

function createReadyTailscaleRunner(backendPort: number): TailscaleCommandRunner {
  const statusJson = JSON.stringify({
    BackendState: "Running",
    MagicDNSSuffix: "tailnet.example",
    CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: ["m1.tailnet.example"],
    Self: { DNSName: "m1.tailnet.example." },
  });
  const serveJson = JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "m1.tailnet.example:443": {
        Handlers: { "/": { Proxy: `http://127.0.0.1:${String(backendPort)}` } },
      },
    },
  });
  return (args) =>
    Promise.resolve({
      ok: true,
      stdout: args[0] === "status" ? statusJson : serveJson,
    });
}

it("executes orca pair via contract OpenAPILink, displays QR and grouped short code on alternate screen, and leaks nothing to main stdout", async () => {
  const orcaHome = await createTempOrcaHome();
  const backend = await launchSeg2Backend();
  const shownScreens: PairingScreenShowOptions[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];

  const exitCode = await runOrcaCli(
    ["pair", "--name", "Pocket Phone"],
    createDefaultCliDeps({
      env: { ORCA_HOME: orcaHome, ORCA_URL: backend.baseUrl, ORCA_LANG: "zh-CN" },
      homeDir: orcaHome,
      writeStdout: (t) => { stdout.push(t); },
      writeStderr: (t) => { stderr.push(t); },
      runTailscaleCommand: createReadyTailscaleRunner(backend.port),
      pairingScreen: {
        isInteractiveTty: () => true,
        show: (opts) => {
          shownScreens.push(opts);
          return Promise.resolve({ reason: "user_exit" });
        },
      },
    }),
  );

  expect(exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(stdout.join("")).toBe("");
  expect(stderr.join("")).toBe("");
  expect(backend.requests).toHaveLength(1);
  expect(backend.requests[0]?.method).toBe("POST");
  expect(backend.requests[0]?.url).toBe("/api/pairing");
  expect(backend.requests[0]?.authorization).toBe(`Bearer ${TEST_OWNER_TOKEN}`);
  expect(backend.requests[0]?.contractVersion).toBe(CONTRACT_VERSION);
  expect(backend.createdPairingDeviceNames).toEqual(["Pocket Phone"]);

  expect(shownScreens).toHaveLength(1);
  expect(shownScreens[0]?.timeoutMs).toBe(PAIRING_TTL_SECONDS * 1000);
  expect(shownScreens[0]?.content).toContain(
    formatPairingShortCode(TEST_PAIRING_SHORT_CODE),
  );
  expect(shownScreens[0]?.content).toContain("https://m1.tailnet.example");
  expect(shownScreens[0]?.content).toContain("\x1b[30;47m");
  expect(shownScreens[0]?.content).not.toContain(TEST_ONE_TIME_CODE);
});

it("rejects role token on orca pair without entering alternate screen", async () => {
  const orcaHome = await createTempOrcaHome();
  const backend = await launchSeg2Backend();
  let screenShown = 0;
  const stderr: string[] = [];

  const code = await runOrcaCli(
    ["pair"],
    createDefaultCliDeps({
      env: {
        ORCA_HOME: orcaHome,
        ORCA_URL: backend.baseUrl,
        ORCA_TOKEN: TEST_ROLE_TOKEN,
      },
      homeDir: orcaHome,
      writeStdout: () => undefined,
      writeStderr: (t) => { stderr.push(t); },
      runTailscaleCommand: createReadyTailscaleRunner(backend.port),
      pairingScreen: {
        isInteractiveTty: () => true,
        show: () => {
          screenShown += 1;
          return Promise.resolve({ reason: "user_exit" });
        },
      },
    }),
  );

  expect(code).toBe(CLI_EXIT_CODES.AUTH);
  expect(screenShown).toBe(0);
  expect(parseJson(stderr.join(""), ErrSchema).error.code).toBe("FORBIDDEN");
});

it("executes orca device ls and orca device revoke via contract OpenAPILink and maps 404 DEVICE_NOT_FOUND cleanly", async () => {
  const orcaHome = await createTempOrcaHome();
  const backend = await launchSeg2Backend();

  const runCap = async (argv: readonly string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runOrcaCli(
      argv,
      createDefaultCliDeps({
        env: { ORCA_HOME: orcaHome, ORCA_URL: backend.baseUrl },
        homeDir: orcaHome,
        writeStdout: (t) => { out.push(t); },
        writeStderr: (t) => { err.push(t); },
      }),
    );
    return { code, stdout: out.join(""), stderr: err.join("") };
  };

  const listed = await runCap(["device", "ls"]);
  expect(listed.code).toBe(CLI_EXIT_CODES.OK);
  const initial = parseJson(listed.stdout, ListDevicesOutputSchema);
  expect(initial.devices.map((d) => d.id)).toEqual([TEST_DEVICE_ID_1, TEST_DEVICE_ID_2]);

  const revoked = await runCap(["device", "revoke", TEST_DEVICE_ID_1]);
  expect(revoked.code).toBe(CLI_EXIT_CODES.OK);
  const revokeData = parseJson(revoked.stdout, RevokeDeviceOutputSchema);
  expect(revokeData.deviceId).toBe(TEST_DEVICE_ID_1);

  const afterList = await runCap(["device", "ls"]);
  expect(afterList.code).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(afterList.stdout, ListDevicesOutputSchema).devices.map((d) => d.id)).toEqual([
    TEST_DEVICE_ID_2,
  ]);

  const missingRevoke = await runCap(["device", "revoke", "--device-id", TEST_DEVICE_ID_1]);
  expect(missingRevoke.code).toBe(CLI_EXIT_CODES.ERROR);
  const notFoundErr = parseJson(missingRevoke.stderr, ErrSchema);
  expect(notFoundErr.error.code).toBe("DEVICE_NOT_FOUND");
  expect(notFoundErr.error.aiHint).toBe("verify_device_id");
});

it("handles backend unavailable and contract version mismatch on device commands", async () => {
  const orcaHome = await createTempOrcaHome();
  const mismatchBackend = await launchSeg2Backend("v1-9999999999999999");

  const runCap = async (argv: readonly string[], url: string) => {
    const err: string[] = [];
    const code = await runOrcaCli(
      argv,
      createDefaultCliDeps({
        env: { ORCA_HOME: orcaHome, ORCA_URL: url },
        homeDir: orcaHome,
        writeStdout: () => undefined,
        writeStderr: (t) => { err.push(t); },
      }),
    );
    return { code, stderr: err.join("") };
  };

  const mismatch = await runCap(["device", "ls"], mismatchBackend.baseUrl);
  expect(mismatch.code).toBe(CLI_EXIT_CODES.VERSION_MISMATCH);
  expect(parseJson(mismatch.stderr, ErrSchema).error.code).toBe(
    "CONTRACT_VERSION_MISMATCH",
  );

  const dead = await startFakeSegment2Backend();
  const deadUrl = dead.baseUrl;
  await dead.close();

  const down = await runCap(["device", "ls"], deadUrl);
  expect(down.code).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
  expect(parseJson(down.stderr, ErrSchema).error.detailKey).toBe(
    CLI_DETAIL_I18N_KEYS.BACKEND_NOT_RUNNING,
  );
});
