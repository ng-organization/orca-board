// Acceptance tests for sub-ticket 176-1 (issue #176), criterion AC5, commands
// that need a credential: run from the CLI entry inside a herdr-core terminal
// they behave exactly as outside one and send the owner credential file's token.
// Every terminal variable value here is fake; nothing talks to herdr-core.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { implement } from "@orpc/server";
import {
  contract,
  segment5Contract,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import {
  CLI_EXIT_CODES,
  createDefaultCliDeps,
  runOrcaCli,
  type PairingScreenSession,
  type ServicePlatformAdapter,
  type TailscaleCommandRunner,
} from "../index.ts";

const OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const ONE_TIME_CODE = "one_time_code_0123456789abcdef";
const DEVICE_ID = "dev:0194b8c2a1f04e7b";
const BACKEND_PORT = 47821;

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

interface OwnerWorkspace {
  readonly homeDir: string;
  readonly workDir: string;
  readonly baseEnv: Readonly<Record<string, string>>;
}

async function createOwnerWorkspace(): Promise<OwnerWorkspace> {
  const root = await mkdtemp(join(tmpdir(), "orca-176-cmd-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  const orcaHome = join(root, "orca-home");
  const workDir = join(root, "work");
  await mkdir(join(orcaHome, "config"), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await writeFile(
    join(orcaHome, "config", "owner-credential.json"),
    `${JSON.stringify({ token: OWNER_TOKEN })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return {
    homeDir,
    workDir,
    baseEnv: {
      HOME: homeDir,
      ORCA_HOME: orcaHome,
      ORCA_PORT: String(BACKEND_PORT),
      ORCA_LANG: "zh-CN",
      XDG_CONFIG_HOME: join(homeDir, ".config"),
      XDG_DATA_HOME: join(homeDir, ".local", "share"),
      XDG_STATE_HOME: join(homeDir, ".local", "state"),
      XDG_RUNTIME_DIR: join(root, "runtime"),
      HC_SESSION: "orca-acceptance-176-fake",
    },
  };
}

function createOwnerProcedures() {
  const base = implement(contract);
  return {
    pairing: {
      create: base.pairing.create.handler(() => ({
        code: ONE_TIME_CODE,
        shortCode: "AB23CD45",
        expiresAt: "2026-12-08T12:03:00Z",
        ttlSeconds: 180,
        boardUrl: null,
      })),
    },
    devices: {
      list: base.devices.list.handler(() => ({
        serverTime: "2026-12-08T12:01:00Z",
        currentDeviceId: null,
        devices: [
          { id: DEVICE_ID, name: "Work Phone", pairedAt: "2026-12-08T10:00:00Z", lastUsedAt: "2026-12-08T11:30:00Z" },
        ],
      })),
      revoke: base.devices.revoke.handler(({ input }) => ({
        deviceId: input.deviceId,
        revokedAt: "2026-12-08T12:02:00Z",
      })),
    },
  };
}

function createLaunchProcedures() {
  const seg5 = implement(segment5Contract);
  return {
    agents: {
      launch: seg5.agents.launch.handler(() => ({
        agentId: "m1:t5",
        terminalId: "m1:t5",
        machineCode: "m1",
        hcAddress: "t5",
        provider: "claude_code" as const,
        hookInstalled: true,
        credentialExpiresAt: "2026-12-14T00:00:00.000Z",
      })),
    },
  };
}

interface RecordedRequest {
  readonly path: string;
  readonly authorization: string | null;
}

function createInMemoryBackend() {
  const handler = new OpenAPIHandler({
    ...createOwnerProcedures(),
    ...createLaunchProcedures(),
  });
  const requests: RecordedRequest[] = [];
  const fetchImpl = async (request: Request): Promise<Response> => {
    requests.push({
      path: new URL(request.url).pathname,
      authorization: request.headers.get("authorization"),
    });
    const result = await handler.handle(request, { prefix: "/api" });
    return result.matched ? result.response : new Response("Not Found", { status: 404 });
  };
  return { requests, fetchImpl };
}

const READY_TAILSCALE_STATUS = JSON.stringify({
  BackendState: "Running",
  MagicDNSSuffix: "tailnet.example",
  CurrentTailnet: { MagicDNSEnabled: true, MagicDNSSuffix: "tailnet.example" },
  CertDomains: ["m1.tailnet.example"],
  Self: { DNSName: "m1.tailnet.example." },
});

const READY_TAILSCALE_SERVE = JSON.stringify({
  TCP: { "443": { HTTPS: true } },
  Web: {
    "m1.tailnet.example:443": {
      Handlers: { "/": { Proxy: `http://127.0.0.1:${String(BACKEND_PORT)}` } },
    },
  },
});

const readyTailscaleRunner: TailscaleCommandRunner = (args) =>
  Promise.resolve({
    ok: true,
    stdout: args[0] === "status" ? READY_TAILSCALE_STATUS : READY_TAILSCALE_SERVE,
  });

function createFakeLinuxAdapter(written: string[]): ServicePlatformAdapter {
  return {
    platform: "linux",
    execPath: "/usr/bin/node",
    getUid: () => 1000,
    runCommand: () =>
      Promise.resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null }),
    writeFileAtomic: (filePath) => {
      written.push(filePath);
      return Promise.resolve();
    },
    readFileIfExists: () => Promise.resolve(null),
    removeFileIfExists: () => Promise.resolve(false),
    fileExists: () => Promise.resolve(false),
    fetchImpl: () => Promise.reject(new Error("fake adapter has no network")),
    sleep: () => Promise.resolve(),
    nowMs: () => 1_765_000_000_000,
  };
}

interface CommandRun {
  readonly visible: {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly openedUrls: readonly string[];
    readonly pairingScreens: readonly string[];
    readonly writtenFiles: readonly string[];
    readonly requestPaths: readonly string[];
  };
  readonly authorizations: readonly (string | null)[];
}

async function runOwnerCommand(
  ws: OwnerWorkspace,
  argv: readonly string[],
  terminalEnv: Readonly<Record<string, string>>,
): Promise<CommandRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const openedUrls: string[] = [];
  const pairingScreens: string[] = [];
  const writtenFiles: string[] = [];
  const backend = createInMemoryBackend();
  const pairingScreen: PairingScreenSession = {
    isInteractiveTty: () => true,
    show: (options) => {
      pairingScreens.push(options.content);
      return Promise.resolve({ reason: "user_exit" });
    },
  };
  const exitCode = await runOrcaCli(
    argv,
    createDefaultCliDeps({
      env: { ...ws.baseEnv, ...terminalEnv },
      homeDir: ws.homeDir,
      cwd: ws.workDir,
      writeStdout: (t) => stdout.push(t),
      writeStderr: (t) => stderr.push(t),
      fetchImpl: backend.fetchImpl,
      openBrowser: (url) => {
        openedUrls.push(url);
        return Promise.resolve({ opened: true });
      },
      serviceAdapter: createFakeLinuxAdapter(writtenFiles),
      runTailscaleCommand: readyTailscaleRunner,
      pairingScreen,
    }),
  );
  return {
    visible: {
      exitCode,
      stdout: stdout.join(""),
      stderr: stderr.join(""),
      openedUrls,
      pairingScreens,
      writtenFiles,
      requestPaths: backend.requests.map((r) => r.path),
    },
    authorizations: backend.requests.map((r) => r.authorization),
  };
}

const CREDENTIAL_COMMANDS: ReadonlyArray<{
  readonly label: string;
  readonly argv: (ws: OwnerWorkspace) => readonly string[];
}> = [
  { label: "orca open", argv: () => ["open"] },
  { label: "orca pair", argv: () => ["pair"] },
  { label: "orca device list", argv: () => ["device", "list"] },
  { label: "orca device revoke", argv: () => ["device", "revoke", DEVICE_ID] },
  { label: "orca run", argv: () => ["run", "--name", "w1", "claude"] },
];

for (const command of CREDENTIAL_COMMANDS) {
  it(`AC5 ${command.label}: outside a terminal this setup succeeds and sends the owner token (baseline)`, async () => {
    const ws = await createOwnerWorkspace();
    const baseline = await runOwnerCommand(ws, command.argv(ws), {});
    expect(baseline.visible.stderr).toBe("");
    expect(baseline.visible.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(baseline.authorizations.length).toBeGreaterThan(0);
    expect(baseline.authorizations.every((a) => a === `Bearer ${OWNER_TOKEN}`)).toBe(true);
  });

  for (const variant of TERMINAL_VARIANTS) {
    it(`AC5 ${command.label} inside a terminal (${variant.name}): exit 0, same output as outside, backend gets the owner token`, async () => {
      const ws = await createOwnerWorkspace();
      const baseline = await runOwnerCommand(ws, command.argv(ws), {});
      expect(baseline.visible.exitCode).toBe(CLI_EXIT_CODES.OK);

      const inTerminal = await runOwnerCommand(ws, command.argv(ws), { [variant.name]: variant.value });
      expect(inTerminal.visible.stderr).toBe("");
      expect(inTerminal.visible.exitCode).toBe(CLI_EXIT_CODES.OK);
      expect(inTerminal.visible).toEqual(baseline.visible);
      expect(inTerminal.authorizations.length).toBeGreaterThan(0);
      expect(inTerminal.authorizations.every((a) => a === `Bearer ${OWNER_TOKEN}`)).toBe(true);
    });
  }
}
