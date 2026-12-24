// 起旁活停在信任框上时，目录按起它的那台电脑核，不按主控机。同一个路径在两台电脑上的真实位置可以不同。
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { trustDialog } from "../testing/claude-startup-dialogs-test-fixture.ts";
import { runCleanups } from "../testing/work-group-server-test-fixture.ts";
import {
  SIDE_CWD, bootSide, createSideHarness, launchedSide, startSide, type SideHarness,
} from "../testing/work-groups-side-launch-test-fixture.ts";
import { makeDeps } from "./work-group-side-test-fixture.ts";
import { startSideTaskOp } from "./work-group-side.ts";

afterEach(async () => {
  vi.useRealTimers();
  await runCleanups();
});

const REAL_ON_MASTER = "/srv/master-disk/side-task";
const REAL_ON_BOX2 = "/srv/box2-disk/side-task";

/** 问要起的目录的真实位置时，两台电脑各答各的。 */
function splitRealPaths({ spawn: { client } }: SideHarness): void {
  const exec = client.execOnMachine.bind(client);
  client.execOnMachine = (params) => {
    if (!params.argv.includes(SIDE_CWD) || !params.argv.join(" ").includes("pwd -P")) return exec(params);
    const real = params.machineName === LOCAL_MACHINE_CODE ? REAL_ON_MASTER : REAL_ON_BOX2;
    return Promise.resolve(fakeHcExecResult({ stdout: `${real}\n` }));
  };
}

async function startOnBox2(shownDirectory: string) {
  const h = await createSideHarness();
  const server = await bootSide(h);
  splitRealPaths(h);
  h.named.dialogFor = () => trustDialog({ directory: shownDirectory });
  return { h, res: await startSide(h, server, { machine: "box2" }) };
}

it("屏上是那台电脑上的真实位置：确认一次，起成", async () => {
  const { h, res } = await startOnBox2(REAL_ON_BOX2);
  expect(res.status, res.text).toBe(200);
  expect(h.dialogs.consents).toEqual([launchedSide(h).address]);
});

it("屏上是主控机上同一路径的真实位置：一个键都不按，不回成功", async () => {
  const { h, res } = await startOnBox2(REAL_ON_MASTER);
  expect(res.status, res.text).toBeGreaterThanOrEqual(400);
  expect(h.dialogs.presses).toEqual([]);
});

it("程序不报状态：起成的返回里写明没法确认送到", async () => {
  const h = await createSideHarness();
  const server = await bootSide(h, ["[ai_programs.claude_code]", 'status_reporting = "unknown"']);
  const res = await startSide(h, server);
  expect(res.status, res.text).toBe(200);
  expect(res.text).toMatch(/"warning":"[^"]*cannot be confirmed/u);
});

const RAW = "RAW-TEXT /srv/orca/private";

it.each(["mkdir", "chmod", "mktemp"])("放文件时 %s 没成：写明哪一步和下一步，不带异常原文", async (command) => {
  const h = await createSideHarness();
  const server = await bootSide(h);
  const { client } = h.spawn;
  const exec = client.execOnMachine.bind(client);
  client.execOnMachine = (params) => params.argv[0] === command ? Promise.reject(new Error(RAW)) : exec(params);
  const res = await startSide(h, server, { cwd: undefined });
  expect(res.status, res.text).toBeGreaterThanOrEqual(400);
  expect(res.text).toContain(`side dir ${command} failed`);
  expect(res.text).toMatch(/retry\./u);
  expect(res.text).not.toContain("RAW-TEXT");
});

it("没料到的异常：写固定的话，不放原文", async () => {
  const { deps } = makeDeps();
  const input = { role: "researcher", prompt: "x", cwd: "/o", outputFile: "/o/r.md", get purpose(): string { throw new Error(RAW); } };
  const answer = await startSideTaskOp(deps, input);
  expect(answer).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
  expect(JSON.stringify(answer)).toMatch(/retry/iu);
  expect(JSON.stringify(answer)).not.toContain("RAW-TEXT");
});
