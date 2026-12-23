// 验收测试：给角色临时目录写 .metadata_never_index 出问题时只记一条 warn，角色照常投放、照常起（标准 4）；
// 标记已经在时再写一次不算出问题（标准 3）。真后台 + 假 herdr-core，经 HTTP 派角色；投放命令落在沙盒目录里真跑。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import {
  RoleDirSandbox, resetSandboxes, setHostPlatform, type SandboxFault, type SandboxOptions,
} from "../testing/work-group-role-dir-sandbox-test-fixture.ts";
import { boot, runCleanups, startGroup } from "../testing/work-groups-805-test-fixture.ts";
import type { SpawnCore } from "../testing/work-groups-855-core-test-fixture.ts";
import { createSpawnHarness, spawn, spawnOk, workerBody } from "../testing/work-groups-855-test-fixture.ts";

const REMOTE = "box2";
const AGY_MODELS = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]\n';

afterEach(async () => {
  resetSandboxes();
  await runCleanups();
});

/** 投放这一段（从读目标机器 PATH 到起终端）的命令与文件交给沙盒，其余照旧走 #855 的假设备。 */
function sandboxedPorts(inner: SpawnCore, sandbox: RoleDirSandbox): { readonly client: HerdrClientPort; readonly dispatch: HerdrDispatchPort } {
  let staging = false;
  const isStaging = (text: string): boolean =>
    text.includes(sandbox.root) || (staging && (text === "printenv PATH" || text.includes("orca-role.") || text.includes("uname")));
  return {
    client: {
      ...inner.client,
      execOnMachine: (params) => {
        const text = params.argv.join(" ");
        if (text === "printenv PATH") staging = true;
        return isStaging(text) ? sandbox.exec(params) : inner.client.execOnMachine(params);
      },
    },
    dispatch: {
      ...inner.dispatch,
      runTerminal: (params) => { staging = false; return inner.dispatch.runTerminal(params); },
      writeFile: (params) => params.path.startsWith(sandbox.root)
        ? sandbox.writeFile(params)
        : (inner.dispatch.writeFile?.(params) ?? Promise.reject(new Error("fake core has no file.write"))),
    },
  };
}

interface Problem { readonly level: "warn" | "error"; readonly event: string }

/** 起后台、开组；返回的函数每调一次就往 `machine` 派一个工人，交回这一次记下的 warn / error。 */
async function bootSandboxed(machine: string, options: SandboxOptions) {
  const sandbox = new RoleDirSandbox(options);
  const h = await createSpawnHarness();
  const problems: Problem[] = [];
  const logger: ServerLogger = {
    ...createNoopLogger(),
    warn: (event) => { problems.push({ level: "warn", event }); },
    error: (event) => { problems.push({ level: "error", event }); },
  };
  const { server } = await boot(h, AGY_MODELS, sandboxedPorts(h.spawn, sandbox), { logger });
  const { groupId } = await startGroup(server);
  const spawnWorker = async (name: string): Promise<readonly Problem[]> => {
    problems.length = 0;
    // 本机按 process.platform 判；派远端时主控机装成 Linux，证明判的是远端。
    setHostPlatform(machine === "m1" ? "darwin" : "linux");
    spawnOk(await spawn(server, groupId, workerBody({ machine, name })), `spawn ${name} → ${machine}`);
    return [...problems];
  };
  return { h, sandbox, spawnWorker };
}

const HOWS: readonly SandboxFault["how"][] = ["exit", "timeout", "reject"];
const FAULTS: readonly { readonly machine: string; readonly fault: SandboxFault }[] = [
  ...HOWS.map((how) => ({ machine: "m1", fault: { at: "marker", how } as const })),
  ...HOWS.map((how) => ({ machine: REMOTE, fault: { at: "marker", how } as const })),
  ...HOWS.map((how) => ({ machine: REMOTE, fault: { at: "uname", how } as const })),
];

it.each(FAULTS)("标准4：$machine 上 $fault.at 这一步 $fault.how 时只记一条 warn，角色照常投放、照常起", async ({ machine, fault }) => {
  const { h, sandbox, spawnWorker } = await bootSandboxed(machine, { os: "Darwin", fault });
  const problems = await spawnWorker("wk-fault");
  expect(problems.map((p) => p.level), `记下的 warn / error：${JSON.stringify(problems)}`).toEqual(["warn"]);
  expect(existsSync(sandbox.markerPath)).toBe(false);
  expect(sandbox.hasRoleFiles(), "角色目录还在、文件齐全").toBe(true);
  expect(h.spawn.started()).toHaveLength(1);
  expect(h.spawn.started()[0]?.params.env?.["PATH"]?.split(":")[0]).toBe(sandbox.roleDir);
});

it.each(["m1", REMOTE])("标准3：%s 上标记写成功、以及已经有标记再写一次，都不记 warn，已有内容不动", async (machine) => {
  const { h, sandbox, spawnWorker } = await bootSandboxed(machine, { os: "Darwin", reuseRoleDir: true });
  expect(await spawnWorker("wk-first")).toEqual([]);
  expect(existsSync(sandbox.markerPath), "第一次投放后应有标记").toBe(true);
  writeFileSync(sandbox.markerPath, "keep me\n");
  expect(await spawnWorker("wk-second")).toEqual([]);
  expect(readFileSync(sandbox.markerPath, "utf8")).toBe("keep me\n");
  expect(h.spawn.started()).toHaveLength(2);
});
