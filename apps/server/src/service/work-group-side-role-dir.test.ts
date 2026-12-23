import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrExecResult } from "../adapters/herdr-types.ts";
import { startSideTaskOp } from "./work-group-side.ts";
import { withSideRoleDir, writeSideRoleFiles, type SideRoleDirDeps } from "./work-group-side-role-dir.ts";
import { makeDeps } from "./work-group-side-test-fixture.ts";

const SIDE_ID = "side-0123456789ab";
const DIR = `/tmp/orca-side-${SIDE_ID}.AbCdEf0123`;
const FILES = [
  { relativePath: "a/b/run.sh", content: "x", mode: 0o700 },
  { relativePath: "a/c.md", content: "y", mode: 0o640 },
];

function fakeTarget(options: {
  readonly printed?: string;
  readonly failing?: (argv: readonly string[]) => HerdrExecResult | undefined;
  readonly writeError?: string;
} = {}): { readonly deps: SideRoleDirDeps; readonly steps: string[] } {
  const steps: string[] = [];
  const deps: SideRoleDirDeps = {
    target: { machineCode: "m2", hcMachineId: "box2-id", hcMachineName: "box2", isLocal: false },
    client: {
      execOnMachine: ({ argv }) => {
        steps.push(argv.join(" "));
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

async function failureOf(deps: SideRoleDirDeps): Promise<string> {
  return withSideRoleDir(deps, SIDE_ID, (dir) => writeSideRoleFiles(deps, dir, FILES)).then(
    () => "resolved",
    (err: unknown) => (err instanceof Error ? err.message : "non-error"),
  );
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
])("refuses $what printed by mktemp, writes nothing and removes nothing", async ({ printed }) => {
  const { deps, steps } = fakeTarget({ printed });
  expect(await failureOf(deps)).toMatch(/^mktemp returned an unexpected side role dir on "box2"/u);
  expect(steps).toHaveLength(1);
});

it("names the machine, the directory and the step when mktemp itself fails", async () => {
  const { deps, steps } = fakeTarget({ failing: () => fakeHcExecResult({ code: 1, stderr: "No space left" }) });
  const message = await failureOf(deps);
  for (const part of ["box2", `/tmp/orca-side-${SIDE_ID}.`, "mktemp", "No space left"]) expect(message).toContain(part);
  expect(steps).toHaveLength(1);
});

it.each([
  ["install", { failing: (argv: readonly string[]) => (argv[0] === "install" ? fakeHcExecResult({ code: 1 }) : undefined) }],
  ["chmod", { failing: (argv: readonly string[]) => (argv[0] === "chmod" ? fakeHcExecResult({ code: null, timedOut: true }) : undefined) }],
  ['writing "a/b/run.sh"', { writeError: "disk full" }],
])("removes only the directory it just made when %s fails, and says which step", async (step, options) => {
  const { deps, steps } = fakeTarget(options);
  const message = await failureOf(deps);
  for (const part of ["box2", DIR, step]) expect(message).toContain(part);
  expect(steps.filter((text) => text.startsWith("rm "))).toEqual([`rm -rf -- ${DIR}`]);
  expect(steps.at(-1)).toBe(`rm -rf -- ${DIR}`);
});

it("reports both the failure and the directory left behind when removal fails too", async () => {
  const { deps } = fakeTarget({
    writeError: "disk full",
    failing: (argv) => (argv[0] === "rm" ? fakeHcExecResult({ code: 1, stderr: "busy" }) : undefined),
  });
  const message = await failureOf(deps);
  for (const part of [DIR, "disk full", "could not be removed", "busy"]) expect(message).toContain(part);
});

// 两种错照真实接口的样子写：核心回报起不来，和等核心回话超时。
it.each([
  { how: "is refused", err: new HerdrRpcError(-32000, "spawn_failed", { kind: "spawn_failed" }), step: "spawn_failed" },
  { how: "times out", err: new Error("herdr RPC timeout after 30000ms on run:terminal.run"), step: "terminal.run" },
])("startSideTaskOp removes the role directory it made when starting the terminal $how", async ({ err, step }) => {
  const prompt = "Side task body that must stay out of errors.";
  const { deps, writes, execs, order } = makeDeps({
    machines: [{ name: "box2", target: "ssh://box2", id: "box2-id", host: "box2", version: "1", state: "connected" }],
  });
  const runTerminal = (): Promise<never> => {
    order.push("run");
    return Promise.reject(err);
  };
  const message = await startSideTaskOp({ ...deps, herdrDispatch: { ...deps.herdrDispatch, runTerminal } }, {
    role: "researcher", purpose: "Private purpose", prompt, machine: "box2", cwd: "/o", outputFile: "/o/r.md",
  }).then(() => "resolved", (caught: unknown) => (caught instanceof Error ? caught.message : "non-error"));

  const taskFile = writes.find((file) => file.content.includes(prompt))?.path ?? "";
  expect(taskFile).toMatch(/^\/tmp\/orca-side-side-[0-9a-f]{12}\.AbCdEf0123\/task-prompt\.md$/u);
  const dir = taskFile.slice(0, -"/task-prompt.md".length);
  expect(execs.filter((argv) => argv[0] === "rm")).toEqual([["rm", "-rf", "--", dir]]);
  expect(order.slice(-2)).toEqual(["run", "rm"]);
  for (const part of ["box2", dir, step]) expect(message).toContain(part);
  for (const secret of [prompt, "Private purpose"]) expect(message).not.toContain(secret);
});
