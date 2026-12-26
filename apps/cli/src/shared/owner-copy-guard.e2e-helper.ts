import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MARKER,
  OWNER_PORT,
  createGuardSandbox,
  exists,
  managerCalls,
  runNode,
  seatbeltMark,
  seatbeltSince,
  writeExecutable,
  type GuardSandbox,
  type RunResult,
} from "./owner-copy-sandbox.e2e-helper.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_BIN = resolve(HERE, "../bin.ts");
const SERVER_ENTRY = resolve(HERE, "../../../server/src/index.ts");
const START_TIMEOUT_MS = 12_000;
export const TEST_TOKEN = "orcaGuardTestToken0123456789abcdefABCDEFxyz";
const PORT_ZERO_HINT = /(?:\bport\b|ORCA_PORT)[\s=:"'`]*0\b/iu;

export function runOrca(args: readonly string[], env: Readonly<Record<string, string>>): Promise<RunResult> {
  return runNode([CLI_BIN, ...args], env);
}

export function runBackend(env: Readonly<Record<string, string>>): Promise<RunResult> {
  return runNode([SERVER_ENTRY], env);
}

export interface StartedBackend {
  readonly baseUrl: string | null;
  readonly output: string;
  readonly stop: () => Promise<void>;
}

export function startBackend(env: Readonly<Record<string, string>>): Promise<StartedBackend> {
  const child = spawn(process.execPath, [SERVER_ENTRY], { env: { ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const closed = new Promise<void>((r) => { child.once("close", () => { r(); }); });
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  };
  return new Promise((done) => {
    let output = "";
    const timer = setTimeout(() => { done({ baseUrl: null, output: `${output}\n[timed out]`, stop }); }, START_TIMEOUT_MS);
    child.stdout.on("data", (c: Buffer) => {
      output += c.toString("utf8");
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\//u.exec(output);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        done({ baseUrl: match[1], output, stop });
      }
    });
    child.stderr.on("data", (c: Buffer) => { output += c.toString("utf8"); });
    child.once("close", (code) => { clearTimeout(timer); done({ baseUrl: null, output: `${output}\n[exited ${String(code)}]`, stop }); });
  });
}

export function withoutXdgDataDirs(env: Readonly<Record<string, string>>): Record<string, string> {
  const dropped = new Set(["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !dropped.has(key)));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function printedForms(value: string): string[] {
  const home = userInfo().homedir;
  return value.startsWith(`${home}${sep}`) ? [value, `~${value.slice(home.length)}`] : [value];
}

export interface RefusalExpectation {
  readonly mentionsOneOf: readonly string[];
  readonly fix: "path" | "port" | "service";
  readonly since: number;
}

export interface RefusalVerdict {
  readonly timedOut: boolean;
  readonly exitedNonZero: boolean;
  readonly namesWhatCollided: boolean;
  readonly pointsToVerifyReal: boolean;
  readonly saysHowToFix: boolean;
  readonly seatbeltLoaded: boolean;
  readonly ownerCopyAccesses: readonly string[];
  readonly serviceManagerCalls: readonly string[];
}

export const REFUSED_BEFORE_ACTING: RefusalVerdict = {
  timedOut: false,
  exitedNonZero: true,
  namesWhatCollided: true,
  pointsToVerifyReal: true,
  saysHowToFix: true,
  seatbeltLoaded: true,
  ownerCopyAccesses: [],
  serviceManagerCalls: [],
};

export async function refusalVerdict(sb: GuardSandbox, run: RunResult, exp: RefusalExpectation): Promise<RefusalVerdict> {
  const belt = await seatbeltSince(sb, exp.since);
  return {
    timedOut: run.timedOut,
    exitedNonZero: run.code !== 0 && run.code !== null,
    namesWhatCollided: new RegExp(exp.mentionsOneOf.flatMap(printedForms).map(escapeRegExp).join("|"), "u").test(run.stderr),
    pointsToVerifyReal: run.stderr.includes("verify:real"),
    saysHowToFix: (exp.fix === "port" ? PORT_ZERO_HINT : /ORCA_HOME/u).test(run.stderr),
    seatbeltLoaded: belt.loads > 0,
    ownerCopyAccesses: belt.violations,
    serviceManagerCalls: await managerCalls(sb),
  };
}

export async function requireCliGuard(): Promise<void> {
  const sb = await createGuardSandbox();
  try {
    const ran = join(sb.root, "stub-ran");
    const stub = await writeExecutable(join(sb.root, "stub.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "ran");\n`);
    const env = { ...sb.env, [MARKER]: "1", ORCA_HOME: join(sb.root, "probe-iso"), ORCA_SERVER_ENTRY: stub };
    const run = await runOrca(["serve", "--port", String(OWNER_PORT)], env);
    if (run.code === 0 || run.timedOut || (await exists(ran)) || !run.stderr.includes("verify:real")) {
      throw new Error(`orca's owner-copy guard is not active ('orca serve --port 47821' was not refused); not continuing.\n${run.stderr}`);
    }
  } finally {
    await sb.cleanup();
  }
}

export async function requireBackendGuard(): Promise<void> {
  const sb = await createGuardSandbox();
  try {
    const iso = join(sb.root, "probe-iso");
    const since = await seatbeltMark(sb);
    const run = await runBackend({ ...sb.env, [MARKER]: "1", ORCA_HOME: iso, ORCA_PORT: String(OWNER_PORT), ORCA_HC_BIN: sb.fakeHc });
    const belt = await seatbeltSince(sb, since);
    const refused = run.code !== 0 && !run.timedOut && run.stderr.includes("verify:real") && !(await exists(join(iso, "data")));
    if (!refused || belt.violations.length > 0) {
      throw new Error(`backend owner-copy guard is not active (ORCA_PORT=47821 was not refused before acting); not continuing.\n${run.stderr}\n${belt.violations.join("\n")}`);
    }
  } finally {
    await sb.cleanup();
  }
}
