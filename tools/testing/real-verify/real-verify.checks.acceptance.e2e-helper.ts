import { readFile, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import { ORCA_ISOLATED_RUN_ENV, parseLaunchdPlistEnvironment } from "@orca-board/host-runtime";
import { z } from "zod";
import {
  OWNER_PORT,
  createSandbox,
  createdUnderCache,
  exists,
  listDir,
  managerCalls,
  recordMark,
  recordsSince,
  runEntry,
  type RunResult,
  type Sandbox,
} from "./real-verify.acceptance.e2e-helper.ts";

export const MARKER = ORCA_ISOLATED_RUN_ENV;
const REPORT_TAG = "STUB-REPORT ";
const REPORT_KEYS = ["ORCA_HOME", "ORCA_PORT", MARKER, "ORCA_DATA_DIR", "ORCA_STATE_DIR", "ORCA_LOG_DIR", "HOME", "XDG_CONFIG_HOME"];
const ReportSchema = z.record(z.string(), z.string().nullable());
export type StubReport = z.infer<typeof ReportSchema>;

export interface StubServer {
  readonly path: string;
  readonly ranFile: string;
}

export async function writeStubServer(sb: Sandbox): Promise<StubServer> {
  const ranFile = join(sb.root, "stub-ran");
  const path = join(sb.root, "stub-server.mjs");
  await writeFile(path, [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(ranFile)}, "ran");`,
    `const keys = ${JSON.stringify(REPORT_KEYS)};`,
    `process.stdout.write(${JSON.stringify(REPORT_TAG)} + JSON.stringify(Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]))) + "\\n");`,
    "",
  ].join("\n"), "utf8");
  return { path, ranFile };
}

export function stubReport(stdout: string): StubReport | null {
  const line = stdout.split("\n").find((l) => l.startsWith(REPORT_TAG));
  return line === undefined ? null : parseJson(line.slice(REPORT_TAG.length), ReportSchema);
}

export function entryOutput(run: RunResult): string {
  return `${run.stdout}\n${run.stderr}`.split("\n").filter((l) => !l.startsWith(REPORT_TAG)).join("\n");
}

export function isInside(path: string | null | undefined, dir: string): boolean {
  return typeof path === "string" && (path === dir || path.startsWith(`${dir}${sep}`));
}

export interface RefusalVerdict {
  readonly timedOut: boolean;
  readonly exitedNonZero: boolean;
  readonly saysWhy: boolean;
  readonly seatbeltLoaded: boolean;
  readonly ownerCopyOrPortAccesses: readonly string[];
  readonly serviceManagerCalls: readonly string[];
  readonly createdUnderCache: readonly string[];
  readonly unitFiles: readonly string[];
}

export const REFUSED_BEFORE_ACTING: RefusalVerdict = {
  timedOut: false,
  exitedNonZero: true,
  saysWhy: true,
  seatbeltLoaded: true,
  ownerCopyOrPortAccesses: [],
  serviceManagerCalls: [],
  createdUnderCache: [],
  unitFiles: [],
};

export async function refusalVerdict(sb: Sandbox, run: RunResult, why: RegExp, mark: number): Promise<RefusalVerdict> {
  const records = await recordsSince(sb, mark);
  return {
    timedOut: run.timedOut,
    exitedNonZero: run.code !== null && run.code !== 0,
    saysWhy: why.test(run.stderr),
    seatbeltLoaded: records.loads.length > 0,
    ownerCopyOrPortAccesses: records.violations,
    serviceManagerCalls: await managerCalls(sb),
    createdUnderCache: await createdUnderCache(sb),
    unitFiles: [...(await listDir(sb.unitDir)), ...(await listDir(sb.launchAgentsDir))],
  };
}

export interface UnitDefinition {
  readonly text: string;
  readonly environmentFiles: readonly string[];
  readonly environment: string;
  readonly plistEnv: Readonly<Record<string, string>>;
}

export async function readUnit(sb: Sandbox, unitFile: string): Promise<UnitDefinition> {
  const text = await readFile(unitFile, "utf8");
  if (unitFile.endsWith(".plist")) {
    const plistEnv = parseLaunchdPlistEnvironment(text);
    const environment = Object.entries(plistEnv)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join("\n");
    return { text, environmentFiles: [], environment, plistEnv };
  }
  const environmentFiles = [...text.matchAll(/^EnvironmentFile=-?(.+)$/gmu)].map((m) => (m[1] ?? "").trim().replaceAll("%%", "%"));
  const inline = [...text.matchAll(/^Environment=(.+)$/gmu)].map((m) => m[1] ?? "");
  const files: string[] = [];
  for (const file of environmentFiles) {
    if (isInside(file, sb.root)) files.push(await readFile(file, "utf8"));
  }
  return { text, environmentFiles, environment: [...inline, ...files].join("\n"), plistEnv: {} };
}

let entryGuard: Promise<void> | undefined;

export function requireEntryGuard(): Promise<void> {
  entryGuard ??= probeEntryGuard();
  return entryGuard;
}

async function probeEntryGuard(): Promise<void> {
  const sb = await createSandbox();
  try {
    const stub = await writeStubServer(sb);
    const mark = await recordMark(sb);
    const run = await runEntry(sb, ["serve", "--port", String(OWNER_PORT)], { ORCA_SERVER_ENTRY: stub.path });
    const verdict = await refusalVerdict(sb, run, new RegExp(String(OWNER_PORT), "u"), mark);
    const stubRan = await exists(stub.ranFile);
    if (stubRan || JSON.stringify(verdict) !== JSON.stringify(REFUSED_BEFORE_ACTING)) {
      throw new Error(
        "verify:real's refusal is not active ('pnpm run verify:real -- serve --port 47821' was not refused before acting); " +
        `not running the cases that point it at the owner's copy or at port 47821.\n${JSON.stringify({ stubRan, verdict })}\n${run.stderr}`,
      );
    }
  } finally {
    await sb.cleanup();
  }
}
