import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import type { CommandExecResult, ServicePlatformAdapter } from "./service-platform.ts";

type Platform = "linux" | "darwin";
type TransientFailure = "nonzero_exit" | "timed_out" | "spawn_error";

const ENTRY = "/opt/orca/server/index.js";
const SERVICE_NAME = "orca-761-edge";
const OK_RUN: CommandExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
const printed = (stdout: string): CommandExecResult => ({ ...OK_RUN, stdout });

function transientFailureResult(kind: TransientFailure): CommandExecResult {
  if (kind === "timed_out") return { exitCode: null, stdout: "", stderr: "command timed out", timedOut: true, spawnErrorCode: null };
  if (kind === "spawn_error") return { exitCode: null, stdout: "", stderr: "EAGAIN", timedOut: false, spawnErrorCode: "EAGAIN" };
  return { exitCode: 1, stdout: "", stderr: "Failed to connect to bus: Connection timed out", timedOut: false, spawnErrorCode: null };
}

function memoryFileOps() {
  const files = new Map<string, string>([[ENTRY, ""]]);
  return {
    writeFileAtomic: (filePath: string, content: string) => { files.set(filePath, content); return Promise.resolve(); },
    readFileIfExists: (filePath: string) => Promise.resolve(files.get(filePath) ?? null),
    removeFileIfExists: (filePath: string) => Promise.resolve(files.delete(filePath)),
    fileExists: (filePath: string) => Promise.resolve(files.has(filePath)),
  };
}

function healthResponse(pid: number | null): Promise<Response> {
  if (pid === null) return Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1"));
  const body = { ok: true, shuttingDown: false, pid, startedAt: "2026-12-18T08:00:00.000Z", contractVersion: "test-v1" };
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
}

function createRestartEdgeHost(params: {
  readonly platform: Platform;
  readonly onPollQuery: (poll: number, pid: number) => CommandExecResult | null;
  readonly healthyAtPoll: number;
}) {
  let now = 1_700_000_000_000;
  let lastPid = params.platform === "linux" ? 1000 : 2000;
  let procPid: number | null = null;
  let restartPolls = 0;
  let restarting = false;
  let waitingReady = false;
  const formatRunning = (pid: number): CommandExecResult =>
    params.platform === "linux"
      ? printed(`LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${String(pid)}\nExecMainStatus=0\nUnitFileState=enabled\n`)
      : printed(`\tstate = running\n\tpid = ${String(pid)}\n\tlast exit code = (never exited)\n`);
  const formatAbsent = (): CommandExecResult =>
    params.platform === "linux"
      ? printed("LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nExecMainStatus=0\nUnitFileState=enabled\n")
      : { ...OK_RUN, exitCode: 113, stderr: "Could not find service" };
  const handleStateQuery = (): CommandExecResult => {
    if (procPid === null) return formatAbsent();
    if (waitingReady) {
      restartPolls += 1;
      const overridden = params.onPollQuery(restartPolls, procPid);
      if (overridden !== null) return overridden;
    }
    return formatRunning(procPid);
  };
  const applyLifecycle = (sub: string | undefined): void => {
    if (sub === "start" || sub === "restart" || sub === "bootstrap") {
      lastPid += 1;
      procPid = lastPid;
      if (restarting) {
        waitingReady = true;
        restartPolls = 0;
      }
    } else if (sub === "bootout") {
      procPid = null;
    }
  };
  const onCommand = (bin: string, args: readonly string[]): CommandExecResult => {
    if (bin === "loginctl") return printed("Linger=yes\n");
    const sub = bin === "systemctl" ? args[1] : args[0];
    if (sub === "print" && args[1] === "gui/501") return printed("domain ok\n");
    if (sub === "show" || sub === "print") return handleStateQuery();
    applyLifecycle(sub);
    return OK_RUN;
  };
  const adapter: ServicePlatformAdapter = {
    platform: params.platform,
    execPath: params.platform === "darwin" ? "/opt/homebrew/bin/node" : "/usr/bin/node",
    getUid: () => 501,
    runCommand: (bin, args) => Promise.resolve(onCommand(bin, args)),
    ...memoryFileOps(),
    fetchImpl: () => healthResponse(procPid !== null && (!restarting || (waitingReady && restartPolls >= params.healthyAtPoll)) ? procPid : null),
    sleep: (ms) => { now += ms; return Promise.resolve(); },
    nowMs: () => now,
  };
  return { adapter, beginRestart: () => { restarting = true; waitingReady = false; restartPolls = 0; } };
}

async function runService(platform: Platform, adapter: ServicePlatformAdapter, args: readonly string[]) {
  let stdout = "";
  let stderr = "";
  const homeDir = platform === "linux" ? "/home/alice" : "/Users/alice";
  const deps = createDefaultCliDeps({
    env: { ORCA_LANG: "en", ORCA_SERVER_ENTRY: ENTRY, ORCA_HOME: `/tmp/orca-761-edge-${platform}` },
    homeDir,
    realHomeDir: homeDir,
    writeStdout: (t) => { stdout += t; },
    writeStderr: (t) => { stderr += t; },
    readFileOutcome: () => Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
    serviceAdapter: adapter,
  });
  const exitCode = await runOrcaCli(["service", ...args, "--name", SERVICE_NAME], deps);
  return { exitCode, stdout, stderr };
}

const TRANSIENT_CASES = [
  { platform: "linux", failure: "nonzero_exit" },
  { platform: "linux", failure: "timed_out" },
  { platform: "linux", failure: "spawn_error" },
  { platform: "darwin", failure: "nonzero_exit" },
  { platform: "darwin", failure: "timed_out" },
  { platform: "darwin", failure: "spawn_error" },
] as const;

it.each(TRANSIENT_CASES)(
  "$platform restart keeps waiting when manager query fails transiently ($failure) after observing the new PID",
  async ({ platform, failure }) => {
    const queryCalls: number[] = [];
    const host = createRestartEdgeHost({
      platform,
      healthyAtPoll: 4,
      onPollQuery: (poll) => {
        queryCalls.push(poll);
        // 第 1 次见新 PID，第 2 次查询瞬态失败，第 3 次起恢复。
        if (poll === 2) return transientFailureResult(failure);
        return null;
      },
    });
    const install = await runService(platform, host.adapter, ["install"]);
    expect(install.exitCode, install.stderr).toBe(CLI_EXIT_CODES.OK);
    const installedPid = parseJson(install.stdout, z.object({ pid: z.number() })).pid;

    host.beginRestart();
    const restart = await runService(platform, host.adapter, ["restart"]);
    expect(restart.exitCode, restart.stderr).toBe(CLI_EXIT_CODES.OK);
    expect(parseJson(restart.stdout, z.object({ previousPid: z.number(), pid: z.number() }))).toEqual({
      previousPid: installedPid,
      pid: installedPid + 1,
    });
    expect(queryCalls.length).toBeGreaterThanOrEqual(4);
  },
);

it.each(["linux", "darwin"] as const)(
  "%s restart does not misclassify transitional pre-PID state with no exit code as exited",
  async (platform) => {
    const host = createRestartEdgeHost({
      platform,
      healthyAtPoll: 4,
      onPollQuery: (poll) => {
        if (poll <= 2) {
          return platform === "linux"
            ? printed("LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nExecMainStatus=0\nUnitFileState=enabled\n")
            : printed("\tstate = not running\n\tlast exit code = (never exited)\n");
        }
        return null;
      },
    });
    const install = await runService(platform, host.adapter, ["install"]);
    expect(install.exitCode, install.stderr).toBe(CLI_EXIT_CODES.OK);
    const installedPid = parseJson(install.stdout, z.object({ pid: z.number() })).pid;

    host.beginRestart();
    const restart = await runService(platform, host.adapter, ["restart"]);
    expect(restart.exitCode, restart.stderr).toBe(CLI_EXIT_CODES.OK);
    expect(parseJson(restart.stdout, z.object({ previousPid: z.number(), pid: z.number() }))).toEqual({
      previousPid: installedPid,
      pid: installedPid + 1,
    });
  },
);
