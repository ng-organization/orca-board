// 停后台时认到一半：在跑的那条命令做完后不起下一条（首次识别、远端机器两路；后台重核那一路见 stop.integration）。
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrClientPort, HerdrExecResult } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";
import { createProjectResolver } from "./project-resolver.ts";

it.each([
  ["本机首次识别", { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null }],
  ["远端机器", { machineCode: "m2", hcMachineName: "box" }],
] as const)("第 2 条 %s：第一条命令还没回来就停，之后不起下一条，也不记告警", async (...[, machine]) => {
  let commands = 0;
  const warnings: string[] = [];
  const gate = Promise.withResolvers<undefined>();
  const answered = async <T>(value: T): Promise<T> => {
    commands += 1;
    await gate.promise;
    return value;
  };
  const remoteAnswer: HerdrExecResult = {
    code: 0, stdout: Buffer.from("/work/widgets/.git\n"), stderr: Buffer.alloc(0), truncated: false, timed_out: false, ms: 1,
  };
  const herdrClient: HerdrClientPort = {
    start: () => Promise.resolve(),
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => answered(remoteAnswer),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
  const resolver = createProjectResolver({
    herdrClient, cacheTtlMs: 300_000, remoteExecTimeoutSeconds: 5,
    logger: { ...createNoopLogger(), warn: (event) => { warnings.push(event); } },
    resolveLocalRealpath: (cwd) => Promise.resolve(cwd),
    runLocalGit: () => answered({ ok: true, stdout: "/work/widgets/.git" }),
  });

  const lookup = resolver.resolveProject({ ...machine, cwd: "/work/widgets", machineConnected: true });
  await expect.poll(() => commands).toBe(1);
  resolver.dispose?.();
  gate.resolve(undefined);
  await resolver.settled?.();
  await lookup;

  expect(commands).toBe(1);
  expect(warnings).toEqual([]);
});
