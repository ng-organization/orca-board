import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { WorkGroupRosterDocSchema } from "@orca-board/contract";
import { z } from "zod";
import type { HerdrFileReadParams, HerdrFileReadResult, HerdrFileWriteParams, HerdrFileWriteResult } from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrRunParams, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { RunningServer } from "../index.ts";
import { toAddress, type FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import { boot, call, okJson } from "./work-groups-805-test-fixture.ts";
import { FakeDevices } from "./work-groups-855-device-test-fixture.ts";
import type { BranchSpec } from "./work-groups-reap-git-test-fixture.ts";
import { createReapHarness, type ReapHarness, type RosterSeed } from "./work-groups-reap-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

export const GC_SWEEP_TOML = [
  "[limits]",
  "supervisor_interval_seconds = 1",
  "",
  "[ai_programs.agy]",
  'model_check_command = ["agy", "models", "--plain"]',
  "",
  "[[account_bindings]]",
  'machine_id = "hub-core-id"',
  'account_alias = "agy-helium"',
  'adapter = "agy_swap"',
  'account_ref = "1"',
  "",
].join("\n");

const LOCAL_FILE_BINS = new Set(["git", "rm", "rmdir", "mkdir", "realpath", "readlink", "ls", "stat", "find", "pwd", "env"]);
const SpawnResponseSchema = z.looseObject({ terminalId: z.string().min(1), address: z.string().min(1) });
const AppendBaseSchema = z.looseObject({
  members: z.array(z.unknown()).default([]),
  worktrees: z.array(z.unknown()).default([]),
  scratchDirs: z.array(z.unknown()).default([]),
  pendingCleanupDirs: z.array(z.unknown()).default([]),
  isolatedSessions: z.array(z.unknown()).default([]),
});

export interface GcSweepHarness {
  readonly rh: ReapHarness;
  readonly ports: Pick<FakeWorkGroupCore, "client" | "dispatch">;
}

export interface SpawnedWorkerInfo {
  readonly terminalId: string;
  readonly address: string;
  readonly stagedDir: string;
}

const isInsideRoot = (target: string, root: string): boolean => target === root || target.startsWith(`${root}/`);

export function runLocalCommand(argv: readonly string[], cwd: string, timeoutSeconds: number): Promise<HerdrExecResult> {
  const [bin = "", ...args] = argv;
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env: isolatedGitEnv(), timeout: timeoutSeconds * 1_000, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => { out.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { err.push(chunk); });
    child.on("error", (e) => { resolve(fakeHcExecResult({ stderr: e.message, code: 127 })); });
    child.on("close", (code, signal) => {
      resolve(fakeHcExecResult({ stdout: Buffer.concat(out), stderr: Buffer.concat(err), code: code ?? 127, timedOut: signal === "SIGTERM" }));
    });
  });
}

function handleGcExec(
  params: RemoteExecParams,
  rh: ReapHarness,
  devices: FakeDevices,
): Promise<HerdrExecResult> {
  const root = rh.world.root;
  const bin = basename(params.argv[0] ?? "");
  if (bin === "mktemp") {
    const dir = mkdtempSync(join(root, "orca-role-"));
    return Promise.resolve(fakeHcExecResult({ stdout: `${dir}\n` }));
  }
  if (bin === "chmod") return Promise.resolve(fakeHcExecResult());
  if (bin === "hc" && params.argv[1] !== "--version" && params.argv[1] !== "-V") {
    return rh.ports.client.execOnMachine(params);
  }
  if (bin === "gh" && params.argv[1] === "auth") return Promise.resolve(devices.exec(params));
  if (bin === "gh") return rh.ports.client.execOnMachine(params);
  if (bin === "test" || bin === "[") {
    const hasRootArg = params.argv.some((arg) => isInsideRoot(arg, root));
    return hasRootArg ? rh.ports.client.execOnMachine(params) : Promise.resolve(devices.exec(params));
  }
  if (LOCAL_FILE_BINS.has(bin)) return rh.ports.client.execOnMachine(params);
  return Promise.resolve(devices.exec(params));
}

export function writeRealFile(params: HerdrFileWriteParams, root: string): HerdrFileWriteResult {
  const data = Buffer.from(params.dataBase64, "base64");
  if (isInsideRoot(params.path, root)) {
    mkdirSync(dirname(params.path), { recursive: true });
    writeFileSync(params.path, data);
  }
  return { path: params.path, bytes: data.length };
}

export function readRealFile(params: HerdrFileReadParams, root: string): HerdrFileReadResult {
  if (!isInsideRoot(params.path, root)) {
    throw new Error(`refused readFile outside test root: ${params.path}`);
  }
  const text = readFileSync(params.path, "utf8");
  const lines = text.length === 0 ? 0 : text.split(/\r?\n/u).length;
  return { text, first: lines > 0 ? 1 : 0, last: lines, lines };
}

export async function createGcSweepHarness(specs: readonly BranchSpec[]): Promise<GcSweepHarness> {
  const rh = await createReapHarness(specs);
  const devices = new FakeDevices();
  let runSeq = 0;
  const client: HerdrClientPort = {
    ...rh.ports.client,
    execOnMachine: (params) => handleGcExec(params, rh, devices),
    readFile: (params) => Promise.resolve(readRealFile(params, rh.world.root)),
  };
  const dispatch: HerdrDispatchPort = {
    ...rh.ports.dispatch,
    writeFile: (params) => Promise.resolve(writeRealFile(params, rh.world.root)),
    runTerminal: async (params: HerdrRunParams): Promise<HerdrTerminal> => {
      runSeq += 1;
      const address = `t${String(100 + runSeq)}`;
      await rh.core.addTerminal(address, params.labels ?? {}, params.cwd);
      const created = (await rh.core.client.listTerminals(true)).terminals.find((t) => t.address === address);
      if (created === undefined) throw new Error(`fake core lost spawned terminal ${address}`);
      return created;
    },
  };
  return { rh, ports: { client, dispatch } };
}

export async function bootGcServer(harness: GcSweepHarness): Promise<RunningServer> {
  const booted = await boot(harness.rh, GC_SWEEP_TOML, harness.ports, harness.rh.github.serverOptions);
  return booted.server;
}

export function appendRoster(rh: ReapHarness, groupId: string, patch: RosterSeed): void {
  const name = `owg-${groupId}`;
  const current = AppendBaseSchema.parse(rh.core.readDoc(name).value);
  rh.core.writeDocDirect(name, {
    ...current,
    members: [...current.members, ...(patch.members ?? [])],
    worktrees: [...current.worktrees, ...(patch.worktrees ?? [])],
    scratchDirs: [...current.scratchDirs, ...(patch.scratchDirs ?? [])],
    pendingCleanupDirs: [...current.pendingCleanupDirs, ...(patch.pendingCleanupDirs ?? [])],
    isolatedSessions: [...current.isolatedSessions, ...(patch.isolatedSessions ?? [])],
  });
  rh.core.writeDocDirect("orca-merges", rh.github.mergesDoc(groupId));
}

export async function spawnLocalWorker(
  server: RunningServer,
  rh: ReapHarness,
  groupId: string,
  input: { readonly name: string; readonly ticket: number },
): Promise<SpawnedWorkerInfo> {
  const res = await call(server, "POST", `/work-groups/${groupId}/spawn`, {
    role: "worker",
    machine: "m1",
    name: input.name,
    ticket: input.ticket,
    prompt: `Work on issue ${String(input.ticket)}`,
  });
  const parsed = SpawnResponseSchema.parse(okJson(res, `spawn ${input.name}`));
  const roster = WorkGroupRosterDocSchema.parse(rh.core.readDoc(`owg-${groupId}`).value);
  const member = roster.members.find(
    (m) => m.terminalId === parsed.terminalId || toAddress(m.address) === toAddress(parsed.address),
  );
  const stagedDir = member?.stagedDir;
  if (stagedDir === undefined) {
    throw new Error(`spawned member ${parsed.terminalId} has no stagedDir in owg-${groupId}`);
  }
  return { terminalId: parsed.terminalId, address: toAddress(parsed.address), stagedDir };
}

export async function triggerPatrol(server: RunningServer): Promise<void> {
  okJson(await call(server, "POST", "/work-groups/wait-all", { timeoutSeconds: 0.3 }), "workGroups.waitAll");
}
