import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrExecResult } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createWorkGroupService } from "./work-group-service.ts";
import { startSideTaskOp } from "./work-group-side.ts";
import { withSideRoleDir, writeSideRoleFiles, type SideRoleDirDeps } from "./work-group-side-role-dir.ts";
import { makeDeps } from "./work-group-side-test-fixture.ts";

const SIDE_ID = "side-0123456789ab";
const DIR = `/tmp/orca-side-${SIDE_ID}.AbCdEf0123`;
const FILES = [
  { relativePath: "a/b/run.sh", content: "x", mode: 0o700 },
  { relativePath: "a/c.md", content: "y", mode: 0o640 },
];

// 编的家目录路径和邮箱：命令的错误输出、核心的异常里都可能有这类东西，报错里一样都不许带。
const LEAKY = "cannot use /home/made-up-user/private: ask made-up@example.com";
const HIDDEN = [LEAKY, "/home/", "made-up", "example.com", "/tmp/", "orca-side-"];

function expectNothingPrivate(message: string): void {
  for (const part of HIDDEN) expect(message).not.toContain(part);
}

const tearDowns: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (tearDowns.length > 0) await tearDowns.pop()?.(); });

type FailStep = (argv: readonly string[]) => HerdrExecResult | undefined;
const failOn = (command: string, result = fakeHcExecResult({ code: 1, stderr: LEAKY })): FailStep => (argv) => (argv[0] === command ? result : undefined);
const TIMED_OUT = fakeHcExecResult({ code: null, stderr: LEAKY, timedOut: true });

function fakeTarget(options: {
  readonly printed?: string;
  readonly failing?: FailStep;
  readonly rejectOn?: string;
  readonly writeError?: string;
} = {}): { readonly deps: SideRoleDirDeps; readonly steps: string[] } {
  const steps: string[] = [];
  const deps: SideRoleDirDeps = {
    target: { machineCode: "m2", hcMachineId: "box2-id", hcMachineName: "box2", isLocal: false },
    client: {
      execOnMachine: ({ argv }) => {
        steps.push(argv.join(" "));
        if (argv[0] === options.rejectOn) return Promise.reject(new Error(LEAKY));
        const made = fakeHcExecResult({ stdout: argv[0] === "mktemp" ? (options.printed ?? `${DIR}\n`) : "" });
        return Promise.resolve(options.failing?.(argv) ?? made);
      },
    },
    dispatch: {
      writeFile: ({ path }) => {
        steps.push(`write ${path}`);
        return options.writeError === undefined ? Promise.resolve({ path, bytes: 1 }) : Promise.reject(new Error(options.writeError));
      },
    },
  };
  return { deps, steps };
}

async function errorOf(run: Promise<unknown>): Promise<Error> {
  return run.then(() => new Error("resolved"), (err: unknown) => (err instanceof Error ? err : new Error("non-error")));
}

async function failureOf(deps: SideRoleDirDeps): Promise<string> {
  return (await errorOf(withSideRoleDir(deps, SIDE_ID, (dir) => writeSideRoleFiles(deps, dir, FILES)))).message;
}

it("closes every directory level first and gives each file its own mode", async () => {
  const { deps, steps } = fakeTarget();
  expect(await failureOf(deps)).toBe("resolved");
  expect(steps).toEqual([
    `mktemp -d /tmp/orca-side-${SIDE_ID}.XXXXXXXXXX`,
    `install -d -m 0700 ${DIR}/a ${DIR}/a/b`,
    `write ${DIR}/a/b/run.sh`, `chmod 0700 ${DIR}/a/b/run.sh`,
    `write ${DIR}/a/c.md`, `chmod 0640 ${DIR}/a/c.md`,
  ]);
});

it.each([
  { what: "nothing", printed: "" },
  { what: "a relative path", printed: `tmp/orca-side-${SIDE_ID}.AbCdEf0123\n` },
  { what: "another parent", printed: `/home/orca-side-${SIDE_ID}.AbCdEf0123\n` },
  { what: "a path that climbs out", printed: `/tmp/orca-side-${SIDE_ID}.x/../../etc\n` },
  { what: "another side task", printed: "/tmp/orca-side-side-ffffffffffff.AbCdEf0123\n" },
  { what: "two lines", printed: `${DIR}\n/etc\n` },
  { what: "two trailing newlines", printed: `${DIR}\n\n` },
  { what: "an error text", printed: `${LEAKY}\n` },
])("refuses $what printed by mktemp, writes nothing and removes nothing", async ({ printed }) => {
  const { deps, steps } = fakeTarget({ printed });
  const message = await failureOf(deps);
  expect(message).toMatch(/^mktemp returned an unexpected side role dir on "box2"/u);
  expectNothingPrivate(message);
  expect(steps).toHaveLength(1);
});

it.each([
  { how: "fails", options: { failing: failOn("mktemp") }, outcome: "exit code 1" },
  { how: "times out", options: { failing: failOn("mktemp", TIMED_OUT) }, outcome: "timed out" },
  { how: "never reaches the machine", options: { rejectOn: "mktemp" }, outcome: "no result" },
])("says only the step and how it ended when mktemp $how", async ({ options, outcome }) => {
  const { deps, steps } = fakeTarget(options);
  expect(await failureOf(deps)).toBe(`side dir mktemp failed on "box2" (${outcome})`);
  expect(steps).toHaveLength(1);
});

it.each([
  { step: "install", options: { failing: failOn("install") }, expected: 'side dir install failed on "box2" (exit code 1)' },
  { step: "chmod", options: { failing: failOn("chmod", TIMED_OUT) }, expected: 'side dir chmod failed on "box2" (timed out)' },
  { step: "file write", options: { writeError: LEAKY }, expected: 'side dir write of "a/b/run.sh" failed on "box2"' },
])("removes only the directory it just made when $step fails, and says only which step", async ({ options, expected }) => {
  const { deps, steps } = fakeTarget(options);
  expect(await failureOf(deps)).toBe(expected);
  expect(steps.filter((text) => text.startsWith("rm "))).toEqual([`rm -rf -- ${DIR}`]);
  expect(steps.at(-1)).toBe(`rm -rf -- ${DIR}`);
});

it("names the side task, not the path, when the directory could not be removed, and keeps both errors", async () => {
  const { deps } = fakeTarget({ writeError: LEAKY, failing: failOn("rm") });
  const err = await errorOf(withSideRoleDir(deps, SIDE_ID, (dir) => writeSideRoleFiles(deps, dir, FILES)));
  for (const part of ['write of "a/b/run.sh" failed', "rm failed", "exit code 1", "not removed", SIDE_ID]) expect(err.message).toContain(part);
  expectNothingPrivate(err.message);
  expect(err).toBeInstanceOf(AggregateError);
  expect(err instanceof AggregateError ? err.errors : []).toHaveLength(2);
});

it("does not repeat an unknown error when the directory could not be removed either", async () => {
  const { deps } = fakeTarget({ failing: failOn("rm") });
  const original = new Error(LEAKY);
  const err = await errorOf(withSideRoleDir(deps, SIDE_ID, () => Promise.reject(original)));
  for (const part of ["launching the side task failed", "rm failed", "not removed", SIDE_ID]) expect(err.message).toContain(part);
  expectNothingPrivate(err.message);
  expect(err instanceof AggregateError ? err.errors[0] : null).toBe(original);
});

it.each(["mktemp", "install", "chmod"])("the service answer and the log carry nothing private when %s fails", async (command) => {
  const { deps } = makeDeps({ exec: failOn(command) });
  const core = new FakeWorkGroupCore("/tmp/work-side-role-dir");
  const logged: string[] = [];
  const logger = { ...createNoopLogger(), warn: (event: string, fields?: unknown) => { logged.push(`${event} ${JSON.stringify(fields)}`); } };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const herdrClient = { ...core.client, ...deps.herdrClient };
  const boardService = createBoardService({
    herdrClient, store, logger, eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 }),
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
    },
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const service = createWorkGroupService({
    herdrClient, herdrDispatch: { ...core.dispatch, ...deps.herdrDispatch }, boardService, store, logger,
    configVersion: (await loadOrchestrationConfig()).version, roles: deps.roles, aiPrograms: deps.aiPrograms, stateDir: "/state",
  });
  tearDowns.push(async () => { service.close(); await boardService.stop(); core.detach(); store.close(); });

  // 用 side_reviewer：它走 agy，章程在子目录里，才会走到 install。
  const res = await service.startSideTask({ kind: "owner" }, { role: "side_reviewer", purpose: "p", prompt: "x", cwd: "/o", outputFile: "/o/r.md" });
  expect(res).toEqual({ ok: false, code: "BACKEND_UNAVAILABLE", message: `side dir ${command} failed on "m1" (exit code 1). Check that machine, then retry.` });
  const answers = logged.filter((line) => line.startsWith("work_group_service_error"));
  expect(answers).toHaveLength(1);
  expectNothingPrivate(answers.join("\n"));
});

// 两种错照真实接口的样子写：核心回报起不来，和等核心回话超时。
it.each([
  { how: "is refused", err: new HerdrRpcError(-32000, "spawn_failed", { kind: "spawn_failed" }) },
  { how: "times out", err: new Error("herdr RPC timeout after 30000ms on run:terminal.run") },
])("startSideTaskOp removes the role directory it made when starting the terminal $how, and names that step without repeating the error", async ({ err }) => {
  const prompt = "Side task body.";
  const { deps, writes, execs, order } = makeDeps({
    machines: [{ name: "box2", target: "ssh://box2", id: "box2-id", host: "box2", version: "1", state: "connected" }],
  });
  const runTerminal = (): Promise<never> => {
    order.push("run");
    return Promise.reject(err);
  };
  const answer = await startSideTaskOp({ ...deps, herdrDispatch: { ...deps.herdrDispatch, runTerminal } }, {
    role: "researcher", purpose: "p", prompt, machine: "box2", cwd: "/o", outputFile: "/o/r.md",
  });

  const taskFile = writes.find((file) => file.content.includes(prompt))?.path ?? "";
  expect(taskFile).toMatch(/^\/tmp\/orca-side-side-[0-9a-f]{12}\.AbCdEf0123\/task-prompt\.md$/u);
  const dir = taskFile.slice(0, -"/task-prompt.md".length);
  expect(execs.filter((argv) => argv[0] === "rm")).toEqual([["rm", "-rf", "--", dir]]);
  expect(order.slice(-2)).toEqual(["run", "rm"]);
  expect(answer.ok).toBe(false);
  expect(JSON.stringify(answer)).toMatch(/start\w* the terminal/iu);
  expect(JSON.stringify(answer)).not.toContain(err.message);
});
