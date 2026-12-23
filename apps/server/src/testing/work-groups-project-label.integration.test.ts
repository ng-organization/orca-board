// 验收第 6 条：`orca` 起的负责人、组里角色、旁活，终端标签里都有 `orca.project`，值是项目号。
// 黑盒：真后台 + 假 herdr-core，只经 HTTP 调用，只看 terminal.run 收到的标签。自动换号重起的负责人不在这里测。
import { LOCAL_MACHINE_CODE, ProjectIdSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { api } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { PROJECT_ID, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { bootSpawn, createSpawnHarness, spawn, spawnOk, startedRun, workerBody } from "./work-groups-855-test-fixture.ts";
import {
  bootLaunch, createLaunchHarness, directOk, launchedNamed, runLaunchCleanups, startDirect,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";

afterEach(async () => {
  await runLaunchCleanups();
  await runCleanups();
});

const SIDE_BODY = { role: "side_reviewer", purpose: "Review the draft", prompt: "Review the draft and write the conclusion file." } as const;

/** 对接的角色凭证，绑在项目 `PROJECT_ID` 上。 */
function liaisonToken(server: RunningServer): string {
  return server.authService.issueCredential({
    kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE, projectId: ProjectIdSchema.parse(PROJECT_ID),
    workGroupId: null, issueNumber: null,
  }).token;
}

it("验收 6 负责人：一条命令起组时，负责人终端的标签里有 orca.project", async () => {
  const h = await createLaunchHarness();
  const { server } = await bootLaunch(h);
  directOk(await startDirect(server, { name: "lead-labelled" }), "workGroups.start");
  expect(launchedNamed(h, "lead-labelled").params.labels).toMatchObject({ "orca.role": "lead", "orca.project": PROJECT_ID });
});

it.each(["box2", "m1"])("验收 6 组里角色：派到 %s 的工人，终端标签里有本组的 orca.project", async (machine) => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody({ machine })), `spawn worker on ${machine}`);
  expect(startedRun(h).params.labels).toMatchObject({ group: groupId, "orca.role": "worker", "orca.project": PROJECT_ID });
});

it("验收 6 旁活：交办人起旁活时写了项目号，终端标签里有 orca.project", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  okJson(await api(server, "POST", "/side/start", { token: server.ownerToken, body: { ...SIDE_BODY, projectId: PROJECT_ID } }), "side.start");
  expect(startedRun(h).params.labels).toMatchObject({ "orca.side": "1", "orca.project": PROJECT_ID });
});

it("验收 6 旁活：对接起旁活时没另写项目号，终端标签里的 orca.project 是对接自己的项目", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  okJson(await api(server, "POST", "/side/start", { token: liaisonToken(server), body: SIDE_BODY }), "side.start");
  expect(startedRun(h).params.labels).toMatchObject({ "orca.side": "1", "orca.project": PROJECT_ID });
});
