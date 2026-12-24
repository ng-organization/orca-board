// 返回里机器名换成了代号，调用方会拿代号写的地址回来。撞名的地址要在接口上拒掉：这里经真 HTTP 守「接没接上」，
// 哪种算撞名、话怎么说由业务层的单测守。
import { contract, listContractProcedures, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { refuseAmbiguousAddress } from "../service/ai-output-exit.ts";
import { closeExitHarnesses, startExitHarness } from "../testing/ai-output-exit-test-fixture.ts";
import { startGroup } from "../testing/work-group-api-test-fixture.ts";
import { call, runCleanups } from "../testing/work-group-server-test-fixture.ts";
import { bootSpawn, createSpawnHarness, spawn, workerBody } from "../testing/work-group-spawn-test-fixture.ts";

afterEach(closeExitHarnesses);
afterEach(runCleanups);

const SCOPE = "resource:box2-core-id:gemini_app";

it("按名字和按代号认出两台设备的地址：回 400、服务没收到；没带凭证仍是 401；不撞的照常", async () => {
  const h = await startExitHarness();
  h.logger.registerRemoteMachines([
    { machineCode: "m2", name: "box2", host: "", target: "" },
    { machineCode: "m3", name: "m2", host: "", target: "" },
  ]);
  const release = listContractProcedures(contract).find(({ keyPath }) => keyPath === "slots.release");
  if (release === undefined) throw new Error("契约里没有接口 slots.release");
  let served = 0;
  h.answerWith(() => {
    served += 1;
    return { ok: true, output: { scope: SCOPE, holder: "box2/t5", released: true, promotedHolders: [] } };
  });
  const body = (holder: string): object => ({ scope: SCOPE, holder });

  const refused = await h.call(release, "role", body("m2/t5"));
  expect([refused.status, served]).toEqual([400, 0]);
  expect(refused.body).toMatchObject({ code: "INVALID_INPUT", data: { params: { field: "holder" }, aiHint: "fix_input" } });

  expect((await h.call(release, null, body("m2/t5"))).status).toBe(401);
  expect((await h.call(release, "role", body("box2/t5"))).status).toBe(200);
  expect(served).toBe(1);
});

// 两个字的设备名清洗本来就不在散文里换，三个字起才换：用 m12 才看得出话里有没有会被换掉的东西。
it("撞名的话经出口清洗后一字不改", async () => {
  const h = await startExitHarness();
  const remoteMachines = [
    { machineCode: "m12", name: "box2", host: "", target: "" },
    { machineCode: "m3", name: "m12", host: "", target: "" },
  ];
  h.logger.registerRemoteMachines(remoteMachines);
  const release = listContractProcedures(contract).find(({ keyPath }) => keyPath === "slots.release");
  if (release === undefined) throw new Error("契约里没有接口 slots.release");
  const input = { scope: SCOPE, holder: "m12/t5" };
  let thrown = "";
  try {
    refuseAmbiguousAddress(input, { getSanitizerContext: () => ({ homeDir: "/srv/people/alice", hostName: "secret-workstation", remoteMachines }) });
  } catch (error: unknown) {
    thrown = error instanceof Error ? error.message : "";
  }
  expect(thrown).toContain("ambiguous");
  expect((await h.call(release, "role", input)).body).toMatchObject({ code: "INVALID_INPUT", message: thrown });
});

/** 匹配器的类型是 any，收成 unknown 再放进对象里。 */
const objectWith = (shape: object): unknown => expect.objectContaining(shape);

const AMBIGUOUS_MACHINE =
  "This machine value is ambiguous: it is the name of one device and also the machine code of another device. Nothing was done. Ask the owner which device is meant; it can only be targeted after the owner renames the device so the two no longer collide.";

it.each(["前", "后"])("machine 认出两台设备、撞名那台排在列表%s面：起人和设备检查都在动任何东西之前回 400", async (order) => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  // box2 启动时已经编成 m2；之后再冒出一台设备名叫 m2 的。
  const list = await h.core.client.listMachines();
  const [box2] = list;
  if (box2 === undefined) throw new Error("假 herdr-core 没有远端设备");
  const extra = { ...box2, name: "m2", id: "extra-core-id", host: "extra.invalid" };
  Reflect.set(h.core, "machines", () => (order === "前" ? [extra, box2] : [box2, extra]));
  await h.core.snapshot("reconnect");
  const before = { execs: h.spawn.devices.execs.length, runs: h.spawn.runs.length };
  const refusal = [400, expect.objectContaining({
    code: "INVALID_INPUT", message: AMBIGUOUS_MACHINE, data: objectWith({ params: { field: "machine" } }),
  })];
  const spawned = await spawn(server, groupId, workerBody({ machine: "m2" }));
  expect([spawned.status, parseJson(spawned.text, z.unknown())]).toEqual(refusal);
  const checked = await call(server, "POST", "/work-groups/devices/m2/check", {});
  expect([checked.status, parseJson(checked.text, z.unknown())]).toEqual(refusal);
  expect({ execs: h.spawn.devices.execs.length, runs: h.spawn.runs.length }).toEqual(before);
  // 不撞名的写法照常。
  expect((await spawn(server, groupId, workerBody({ machine: "box2" }))).status).toBe(200);
});
