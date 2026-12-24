// 验收测试：带沙箱起来就退出的再起一次（标准 4），和三种清法都不剩产出目录（标准 8）。真后台 + 假设备，只经 HTTP。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WorkGroupRosterDocSchema, parseJson, workGroupRosterDocName, WorkGroupDocGroupIdSchema } from "@orca-board/contract";
import { COMMAND_SANDBOX_CHARTER } from "@orca-board/charters";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { REMOTE } from "./work-group-core-test-fixture.ts";
import { call, runCleanups } from "./work-group-server-test-fixture.ts";
import { tokenStatus, stagedAssets } from "./work-group-spawn-test-fixture.ts";
import {
  EXIT_CODE, FAKE_TRACE, bootSandboxWorld, launched, outputDirs, spawnRole, type SandboxWorld,
} from "./work-group-command-sandbox-test-fixture.ts";

const GONE = { timeout: 8_000, interval: 50 } as const;

let world: SandboxWorld;

beforeAll(async () => {
  world = await bootSandboxWorld(true);
});

afterEach(() => {
  world.exits.length = 0;
  Object.assign(world.broken, { send: false, settingsWrite: false, outputDir: false });
});

afterAll(runCleanups);

const OutputSchema = z.looseObject({ terminalId: z.string(), commandSandbox: z.unknown().optional() });
const output = (text: string): z.infer<typeof OutputSchema> => parseJson(text, OutputSchema);
/** 「带沙箱没起来」返回的样子：就这几项，不多不少。 */
const StartFailedSchema = z.strictObject({
  enabled: z.literal(false), reason: z.literal("sandbox_start_failed"), exitCode: z.literal(EXIT_CODE), nextStep: z.string(),
});

function backendLogs(): string {
  const dir = world.server.config.paths.logDir;
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".jsonl")).map((file) => readFileSync(join(dir, file), "utf8")).join("");
}

/** 返回、花名册（连每一次写入）和后台日志里都没有屏幕上的字和报错原文。 */
function expectNoRawText(response: string): void {
  expect(response).not.toContain(FAKE_TRACE);
  expect(JSON.stringify([[...world.h.core.docs], world.h.core.docSets])).not.toContain(FAKE_TRACE);
  expect(backendLogs()).not.toContain(FAKE_TRACE);
}

function roster() {
  const name = workGroupRosterDocName(WorkGroupDocGroupIdSchema.parse(world.groupId));
  return WorkGroupRosterDocSchema.parse(world.h.core.readDoc(name).value);
}

/** 这个终端有没有被收掉。 */
const stopped = (address: string): boolean => world.h.core.kills.includes(address) || world.h.core.removes.includes(address);

describe("标准 4：带沙箱起来、没接到任务就退出，收掉再起一次", () => {
  it.each([
    { label: "起的时候就结束了", when: "at_start", extra: {} },
    { label: "起来以后、发任务之前结束", when: "before_task", extra: {} },
    { label: "没给任务、起的时候就结束了", when: "at_start", extra: { prompt: undefined } },
  ] as const)("$label：照今天的设置再起一次，返回里带原因、退出码和怎么手工起", async ({ when, extra }) => {
    world.exits.push(when);
    const sendsBefore = world.h.core.sends.length;
    const { res, runs } = await spawnRole(world, extra);
    expect(res.status, res.text).toBe(200);
    expect(runs, "只再起一次").toHaveLength(2);
    const [first, second] = runs.map((run) => ({ ...launched(world, run), address: run.address ?? "" }));
    if (first === undefined || second === undefined) throw new Error("unreachable");

    expect(first.settings).toContain('"sandbox"');
    expect(second.settings).not.toContain('"sandbox"');
    expect(second.settings).not.toContain("CLAUDE_CODE_TMPDIR");
    expect(second.charter).not.toContain(COMMAND_SANDBOX_CHARTER);

    expect(stopped(first.address), "第一次的终端没收掉").toBe(true);
    expect(stopped(second.address), "第二次的终端不该收").toBe(false);
    expect(first.left(first.roleDir), "第一次的角色目录还在").toEqual([]);
    expect(first.left(first.outputDir), "第一次的产出目录还在").toEqual([]);
    expect(second.left(second.roleDir).length).toBeGreaterThan(0);
    const [secondRun] = runs.slice(1);
    if (secondRun === undefined) throw new Error("unreachable");
    expect(await tokenStatus(world.server, stagedAssets(world.h, secondRun).token), "第二次的凭证不能用").toBe(200);

    const sent = world.h.core.sends.slice(sendsBefore).map((send) => send.terminal);
    expect(sent).toEqual("prompt" in extra ? [] : [second.address]);

    const { nextStep } = StartFailedSchema.parse(output(res.text).commandSandbox);
    expect(nextStep, "手工起要说清用哪个 AI 程序、在哪台机器").toContain("claude_code");
    expect(nextStep).toContain("m1");
    expect(roster().members.map((member) => member.terminalId)).toContain(output(res.text).terminalId);
    expect(roster().members.filter((member) => member.address === first.address)).toEqual([]);
    expectNoRawText(res.text);
  });

});

describe("标准 4：只再起一次，只在没接到任务时", () => {
  it("第二次也退出：报失败，一共只起两次，两次的目录和花名册都不留", async () => {
    world.exits.push("before_task", "before_task", "before_task");
    const membersBefore = roster().members.length;
    const { res, runs } = await spawnRole(world);
    expect(res.status, res.text).not.toBe(200);
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      const { roleDir, outputDir, left } = launched(world, run);
      expect([...left(roleDir), ...left(outputDir)]).toEqual([]);
    }
    expect(runs.slice(0, 1).map((run) => launched(world, run).settings.includes('"sandbox"'))).toEqual([true]);
    expect(roster().members).toHaveLength(membersBefore);
    expectNoRawText(res.text);
  });

  it("任务发到以后才退出：不再起", async () => {
    world.exits.push("after_task");
    const { res, runs } = await spawnRole(world);
    expect(res.status, res.text).toBe(200);
    expect(runs).toHaveLength(1);
    expect(output(res.text).commandSandbox).toEqual({ enabled: true });
  });
});

/** 起好一个带沙箱的审查，确认产出目录真建出来了。 */
async function started(extra: Readonly<Record<string, unknown>> = {}) {
  const { res, runs } = await spawnRole(world, extra);
  expect(res.status, res.text).toBe(200);
  const [run] = runs;
  if (run === undefined) throw new Error("没有起终端");
  const assets = launched(world, run);
  expect(assets.left(assets.outputDir), "产出目录没建").toContain(assets.outputDir);
  return { ...assets, address: run.address ?? "" };
}

describe("标准 8：三种清法都不剩产出目录", () => {
  it("正常退出", async () => {
    const role = await started();
    await world.h.core.finish(role.address);
    await vi.waitFor(() => { expect([...role.left(role.roleDir), ...role.left(role.outputDir)]).toEqual([]); }, GONE);
  });

  it("机器离线时退出了，连回来以后补清", async () => {
    const role = await started({ machine: REMOTE });
    expect(role.machine).toBe(REMOTE);
    await world.h.core.setRemoteState("unreachable");
    try {
      await world.h.core.finish(role.address);
    } finally {
      await world.h.core.setRemoteState("connected");
    }
    await vi.waitFor(() => { expect([...role.left(role.roleDir), ...role.left(role.outputDir)]).toEqual([]); }, GONE);
  });

  it("解散整个组", async () => {
    const role = await started();
    const res = await call(world.server, "POST", `/work-groups/${world.groupId}/disband`, { force: true });
    expect(res.status, res.text).toBe(200);
    expect([...role.left(role.roleDir), ...role.left(role.outputDir)]).toEqual([]);
  });
});

describe("标准 8：起到一半失败也不剩", () => {
  // 解散过的组不能再起角色，这一段换一个新组。
  beforeAll(async () => {
    world = await bootSandboxWorld(true);
  });

  it.each([
    { label: "任务发不出去", step: "send" },
    { label: "设置文件写不下去", step: "settingsWrite" },
  ] as const)("$label", async ({ step }) => {
    const before = outputDirs(world, "m1");
    const tried = world.argvs().length;
    world.broken[step] = true;
    const { res } = await spawnRole(world);
    expect(res.status, res.text).not.toBe(200);
    const made = world.argvs().slice(tried).flat().filter((arg) => /^\/tmp\/orca-out\./u.test(arg));
    expect(made.length, "没走到建产出目录").toBeGreaterThan(0);
    expect(outputDirs(world, "m1")).toEqual(before);
    expectNoRawText(res.text);
  });

  it("产出目录建不出来：角色目录和产出目录都不留", async () => {
    world.broken.outputDir = true;
    const before = world.h.spawn.leftovers("m1", "/tmp").filter((path) => path.startsWith("/tmp/orca-"));
    const tried = world.argvs().length;
    const { res, runs } = await spawnRole(world);
    expect(world.argvs().slice(tried).flat().some((arg) => arg.includes("orca-out.")), "没走到建产出目录").toBe(true);
    // 起不起得来都行（照今天的样子起，或者报失败）；起来了就不许带沙箱。
    for (const run of runs) expect(launched(world, run).settings).not.toContain('"sandbox"');
    const after = world.h.spawn.leftovers("m1", "/tmp").filter((path) => path.startsWith("/tmp/orca-"));
    const kept = runs.slice(-1).map((run) => launched(world, run).roleDir);
    expect(after.filter((path) => !before.includes(path) && !kept.some((dir) => path === dir || path.startsWith(`${dir}/`)))).toEqual([]);
    expectNoRawText(res.text);
  });
});
