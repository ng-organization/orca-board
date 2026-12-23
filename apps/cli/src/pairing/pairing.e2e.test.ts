import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ListDevicesOutputSchema,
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
} from "../testing/fake-backend.integration-helper.ts";
import {
  TEST_DEVICE_ID_1,
  TEST_DEVICE_ID_2,
  TEST_PAIRING_SHORT_CODE,
  startFakeSegment2Backend,
} from "./fake-pairing-backend.integration-helper.ts";
import { CLI_DETAIL_I18N_KEYS } from "../shared/messages.ts";
import {
  ALT_SCREEN_ENTER,
  ALT_SCREEN_EXIT,
  CURSOR_HIDE,
  CURSOR_SHOW,
  SCREEN_CLEAR_HOME,
} from "./qr.ts";

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../bin.ts");
const CliErrSchema = z.object({
  error: z.object({
    code: z.string(),
    aiHint: z.string(),
    detailKey: z.string().optional(),
  }),
});
const PublicTailscaleCheckSchema = z.strictObject({
  ready: z.boolean(),
  backendTarget: z.string(),
  checks: z.strictObject({
    installed: z.boolean(),
    running: z.boolean(),
    magicDns: z.boolean(),
    https: z.boolean(),
    serve: z.boolean(),
    funnelDisabled: z.boolean(),
  }),
  issues: z.array(z.unknown()),
  suggestedCommands: z.array(z.string()),
});
const PtyResultSchema = z.strictObject({
  exitCode: z.number().int(),
  output: z.string(),
});

const PTY_DRIVER_SCRIPT = [
  "import json, os, pty, select, signal, subprocess, sys, time",
  "mode, trigger = sys.argv[1], sys.argv[2]",
  "cmd = sys.argv[3:]",
  "master, slave = pty.openpty()",
  "proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
  "os.close(slave)",
  "chunks, acted = [], False",
  "deadline = time.time() + 10",
  "while time.time() < deadline:",
  "    r, _, _ = select.select([master], [], [], 0.05)",
  "    if r:",
  "        try:",
  "            data = os.read(master, 4096)",
  "        except OSError:",
  "            break",
  "        if not data:",
  "            break",
  "        chunks.append(data)",
  "        if not acted and trigger.encode() in b''.join(chunks):",
  "            acted = True",
  "            if mode == 'key':",
  "                os.write(master, b'q')",
  "            elif mode == 'sigint':",
  "                proc.send_signal(signal.SIGINT)",
  "    if proc.poll() is not None:",
  "        break",
  "os.close(master)",
  "rc = proc.wait(timeout=3)",
  "out = b''.join(chunks).decode('utf-8', errors='replace')",
  "sys.stdout.write(json.dumps({'exitCode': rc, 'output': out}))",
].join("\n");

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

function spawnCaptured(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      env: { PATH: process.env["PATH"], ...env },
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

async function setupOrcaHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-cli-seg2-e2e-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "config"), { recursive: true });
  await writeFile(
    join(dir, "config", "owner-credential.json"),
    `${JSON.stringify({ token: TEST_OWNER_TOKEN })}\n`,
    "utf8",
  );
  return dir;
}

async function createFakeTailscaleBin(
  statusJson: string,
  serveJson: string,
): Promise<string> {
  const binDir = await mkdtemp(join(tmpdir(), "orca-ts-shim-"));
  cleanups.push(() => rm(binDir, { recursive: true, force: true }));
  const scriptPath = join(binDir, "tailscale");
  const script = [
    "#!/bin/sh",
    'if [ "$1" = "status" ] && [ "$2" = "--json" ]; then',
    `  printf '%s\\n' '${statusJson.replace(/'/gu, "'\\''")}'`,
    "  exit 0",
    "fi",
    'if [ "$1" = "serve" ] && [ "$2" = "status" ] && [ "$3" = "--json" ]; then',
    `  printf '%s\\n' '${serveJson.replace(/'/gu, "'\\''")}'`,
    "  exit 0",
    "fi",
    'echo "unexpected mutating tailscale invocation: $*" >&2',
    "exit 99",
  ].join("\n");
  await writeFile(scriptPath, `${script}\n`, "utf8");
  await chmod(scriptPath, 0o755);
  return binDir;
}

function buildReadyTailscaleFixtures(backendPort: number): {
  readonly statusJson: string;
  readonly serveJson: string;
} {
  return {
    statusJson: JSON.stringify({
      BackendState: "Running",
      MagicDNSSuffix: "tailnet.example",
      CurrentTailnet: { MagicDNSEnabled: true },
      CertDomains: ["m1.tailnet.example"],
      Self: { DNSName: "m1.tailnet.example." },
    }),
    serveJson: JSON.stringify({
      TCP: { "443": { HTTPS: true } },
      Web: {
        "m1.tailnet.example:443": {
          Handlers: { "/": { Proxy: `http://127.0.0.1:${String(backendPort)}` } },
        },
      },
    }),
  };
}

function assertCleanPtyAltScreenOutput(output: string): void {
  const groupedShort = formatPairingShortCode(TEST_PAIRING_SHORT_CODE);
  expect(output).toContain(`${ALT_SCREEN_ENTER}${CURSOR_HIDE}${SCREEN_CLEAR_HOME}`);
  expect(output).toContain("\x1b[30;47m");
  expect(output).toContain(groupedShort);
  expect(output).not.toContain(TEST_ONE_TIME_CODE);
  const exitSeq = `${SCREEN_CLEAR_HOME}${CURSOR_SHOW}${ALT_SCREEN_EXIT}`;
  const exitIdx = output.lastIndexOf(exitSeq);
  expect(exitIdx).toBeGreaterThan(-1);
  expect(output.slice(exitIdx + exitSeq.length)).toBe("");
}

it("runs real orca binary for device ls, device revoke, and enforces TTY guard on orca pair", async () => {
  const orcaHome = await setupOrcaHome();
  const backend = await startFakeSegment2Backend();
  cleanups.push(() => backend.close());

  const pairNoTty = await spawnCaptured(process.execPath, [BIN_PATH, "pair"], {
    HOME: orcaHome,
    ORCA_HOME: orcaHome,
    ORCA_URL: backend.baseUrl,
  });
  expect(pairNoTty.exitCode).toBe(CLI_EXIT_CODES.USAGE);
  expect(pairNoTty.stdout).toBe("");
  expect(parseJson(pairNoTty.stderr, CliErrSchema).error.detailKey).toBe(
    CLI_DETAIL_I18N_KEYS.PAIR_REQUIRES_TTY,
  );
  expect(backend.requests).toHaveLength(0);

  const lsRes = await spawnCaptured(process.execPath, [BIN_PATH, "device", "ls"], {
    HOME: orcaHome,
    ORCA_HOME: orcaHome,
    ORCA_URL: backend.baseUrl,
  });
  expect(lsRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(lsRes.stdout, ListDevicesOutputSchema).devices).toHaveLength(2);

  const revokeRes = await spawnCaptured(
    process.execPath,
    [BIN_PATH, "device", "revoke", TEST_DEVICE_ID_1],
    { HOME: orcaHome, ORCA_HOME: orcaHome, ORCA_URL: backend.baseUrl },
  );
  expect(revokeRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(revokeRes.stdout, RevokeDeviceOutputSchema).deviceId).toBe(
    TEST_DEVICE_ID_1,
  );

  const lsAfter = await spawnCaptured(process.execPath, [BIN_PATH, "device", "ls"], {
    HOME: orcaHome,
    ORCA_HOME: orcaHome,
    ORCA_URL: backend.baseUrl,
  });
  expect(parseJson(lsAfter.stdout, ListDevicesOutputSchema).devices.map((d) => d.id)).toEqual([
    TEST_DEVICE_ID_2,
  ]);
});

it("runs real orca tailscale check against isolated shim without leaking dnsName or boardUrl to stdout", async () => {
  const orcaHome = await setupOrcaHome();
  const fixtures = buildReadyTailscaleFixtures(49222);

  const readyBin = await createFakeTailscaleBin(fixtures.statusJson, fixtures.serveJson);
  const readyRun = await spawnCaptured(
    process.execPath,
    [BIN_PATH, "tailscale", "check", "--port", "49222"],
    { HOME: orcaHome, ORCA_HOME: orcaHome, PATH: `${readyBin}:${process.env["PATH"] ?? ""}` },
  );
  expect(readyRun.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(readyRun.stdout).not.toContain("m1.tailnet.example");
  expect(parseJson(readyRun.stdout, PublicTailscaleCheckSchema).ready).toBe(true);

  const emptyBin = await createFakeTailscaleBin(fixtures.statusJson, "{}");
  const notReadyRun = await spawnCaptured(
    process.execPath,
    [BIN_PATH, "tailscale", "check", "--port", "49222"],
    { HOME: orcaHome, ORCA_HOME: orcaHome, PATH: `${emptyBin}:${process.env["PATH"] ?? ""}` },
  );
  expect(notReadyRun.exitCode).toBe(CLI_EXIT_CODES.ERROR);
  const notReadyData = parseJson(notReadyRun.stdout, PublicTailscaleCheckSchema);
  expect(notReadyData.ready).toBe(false);
  expect(notReadyData.suggestedCommands).toEqual([
    "tailscale serve --bg http://127.0.0.1:49222",
  ]);
});

it("runs real orca pair inside a real OS PTY and clears alternate screen on keypress, SIGINT, and TTL expiry with zero main-screen residue", async () => {
  const orcaHome = await setupOrcaHome();
  const backend = await startFakeSegment2Backend({ pairingTtlSeconds: 1 });
  cleanups.push(() => backend.close());
  const fixtures = buildReadyTailscaleFixtures(backend.port);
  const tsBin = await createFakeTailscaleBin(fixtures.statusJson, fixtures.serveJson);
  const groupedShort = formatPairingShortCode(TEST_PAIRING_SHORT_CODE);
  const env = {
    HOME: orcaHome,
    ORCA_HOME: orcaHome,
    ORCA_URL: backend.baseUrl,
    PATH: `${tsBin}:${process.env["PATH"] ?? ""}`,
  };

  for (const mode of ["key", "sigint", "ttl"] as const) {
    const res = await spawnCaptured(
      "python3",
      ["-c", PTY_DRIVER_SCRIPT, mode, groupedShort, process.execPath, BIN_PATH, "pair"],
      env,
    );
    expect(res.exitCode).toBe(0);
    const ptyOut = parseJson(res.stdout, PtyResultSchema);
    expect(ptyOut.exitCode).toBe(CLI_EXIT_CODES.OK);
    assertCleanPtyAltScreenOutput(ptyOut.output);
  }
});
