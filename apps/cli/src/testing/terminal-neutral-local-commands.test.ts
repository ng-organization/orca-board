import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  CLI_EXIT_CODES,
  createDefaultCliDeps,
  runOrcaCli,
  type CommandExecResult,
  type PairingScreenSession,
  type ServicePlatformAdapter,
  type TailscaleCommandRunner,
} from "../index.ts";

const OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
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
  const root = await mkdtemp(join(tmpdir(), "orca-176-local-"));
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
  const serverEntry = join(root, "fake-server-entry.js");
  await writeFile(serverEntry, "export {};\n", "utf8");
  return {
    homeDir,
    workDir,
    baseEnv: {
      HOME: homeDir,
      ORCA_HOME: orcaHome,
      ORCA_PORT: String(BACKEND_PORT),
      ORCA_LANG: "zh-CN",
      ORCA_SERVER_ENTRY: serverEntry,
      XDG_CONFIG_HOME: join(homeDir, ".config"),
      XDG_DATA_HOME: join(homeDir, ".local", "share"),
      XDG_STATE_HOME: join(homeDir, ".local", "state"),
      XDG_RUNTIME_DIR: join(root, "runtime"),
      HC_SESSION: "orca-acceptance-176-fake",
    },
  };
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

function createReadyTailscaleRunner(calls: string[]): TailscaleCommandRunner {
  return (args) => {
    calls.push(args.join(" "));
    return Promise.resolve({
      ok: true,
      stdout: args[0] === "status" ? READY_TAILSCALE_STATUS : READY_TAILSCALE_SERVE,
    });
  };
}

function execOk(stdout: string, exitCode = 0): CommandExecResult {
  return { exitCode, stdout, stderr: "", timedOut: false, spawnErrorCode: null };
}

const SYSTEMCTL_SHOW_NOT_INSTALLED =
  "LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\nUnitFileState=\nExecMainStatus=0\n";

function createFakeLinuxAdapter(log: { written: string[]; commands: string[] }): ServicePlatformAdapter {
  const files = new Map<string, string>();
  return {
    platform: "linux",
    execPath: "/usr/bin/node",
    getUid: () => 1000,
    runCommand: (bin, args) => {
      log.commands.push(`${bin} ${args.join(" ")}`);
      if (bin === "loginctl") return Promise.resolve(execOk("Linger=no\n"));
      if (args.includes("show")) return Promise.resolve(execOk(SYSTEMCTL_SHOW_NOT_INSTALLED));
      if (args.includes("is-active")) return Promise.resolve(execOk("inactive\n", 3));
      return Promise.resolve(execOk(""));
    },
    writeFileAtomic: (filePath, content) => {
      log.written.push(filePath);
      files.set(filePath, content);
      return Promise.resolve();
    },
    readFileIfExists: (filePath) => Promise.resolve(files.get(filePath) ?? null),
    removeFileIfExists: (filePath) => Promise.resolve(files.delete(filePath)),
    fileExists: (filePath) => Promise.resolve(files.has(filePath)),
    fetchImpl: () => Promise.reject(new Error("ECONNREFUSED fake health probe")),
    sleep: () => Promise.resolve(),
    nowMs: () => 1_765_000_000_000,
  };
}

const IDLE_PAIRING_SCREEN: PairingScreenSession = {
  isInteractiveTty: () => true,
  show: () => Promise.resolve({ reason: "user_exit" }),
};

interface LocalRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly serverLaunches: ReadonlyArray<{ readonly entryPath: string; readonly host: string; readonly port: number }>;
  readonly writtenFiles: readonly string[];
  readonly serviceCommands: readonly string[];
  readonly tailscaleCalls: readonly string[];
  readonly backendRequests: number;
}

async function runLocalCommand(
  ws: OwnerWorkspace,
  argv: readonly string[],
  terminalEnv: Readonly<Record<string, string>>,
): Promise<LocalRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const serverLaunches: Array<{ entryPath: string; host: string; port: number }> = [];
  const log: { written: string[]; commands: string[] } = { written: [], commands: [] };
  const tailscaleCalls: string[] = [];
  let backendRequests = 0;
  const exitCode = await runOrcaCli(
    argv,
    createDefaultCliDeps({
      env: { ...ws.baseEnv, ...terminalEnv },
      homeDir: ws.homeDir,
      cwd: ws.workDir,
      writeStdout: (t) => stdout.push(t),
      writeStderr: (t) => stderr.push(t),
      fetchImpl: () => {
        backendRequests += 1;
        return Promise.reject(new Error("local commands must not need the backend"));
      },
      openBrowser: () => Promise.resolve({ opened: false, reason: "no browser in tests" }),
      launchServer: (spec) => {
        serverLaunches.push({ entryPath: spec.entryPath, host: spec.host, port: spec.port });
        return Promise.resolve(0);
      },
      serviceAdapter: createFakeLinuxAdapter(log),
      runTailscaleCommand: createReadyTailscaleRunner(tailscaleCalls),
      pairingScreen: IDLE_PAIRING_SCREEN,
    }),
  );
  return {
    exitCode,
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    serverLaunches,
    writtenFiles: log.written,
    serviceCommands: log.commands,
    tailscaleCalls,
    backendRequests,
  };
}

const LOCAL_COMMANDS: ReadonlyArray<{
  readonly label: string;
  readonly argv: (ws: OwnerWorkspace) => readonly string[];
}> = [
  { label: "orca serve", argv: () => ["serve"] },
  { label: "orca service status", argv: () => ["service", "status"] },
  { label: "orca tailscale check", argv: () => ["tailscale", "check"] },
];

for (const command of LOCAL_COMMANDS) {
  it(`AC5 ${command.label}: outside a terminal this setup succeeds (baseline)`, async () => {
    const ws = await createOwnerWorkspace();
    const baseline = await runLocalCommand(ws, command.argv(ws), {});
    expect(baseline.stderr).toBe("");
    expect(baseline.exitCode).toBe(CLI_EXIT_CODES.OK);
  });

  for (const variant of TERMINAL_VARIANTS) {
    it(`AC5 ${command.label} inside a terminal (${variant.name}): exit 0 and same output as outside`, async () => {
      const ws = await createOwnerWorkspace();
      const baseline = await runLocalCommand(ws, command.argv(ws), {});
      expect(baseline.exitCode).toBe(CLI_EXIT_CODES.OK);

      const inTerminal = await runLocalCommand(ws, command.argv(ws), { [variant.name]: variant.value });
      expect(inTerminal.stderr).toBe("");
      expect(inTerminal.exitCode).toBe(CLI_EXIT_CODES.OK);
      expect(inTerminal).toEqual(baseline);
    });
  }
}
