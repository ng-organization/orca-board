// 返回里机器名换成了代号，调用方会拿代号写的地址回来。撞名的地址要在接口上拒掉：这里经真 HTTP 守「接没接上」，
// 哪种算撞名、话怎么说由业务层的单测守。
import { contract, listContractProcedures } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { refuseAmbiguousAddress } from "../service/ai-output-exit.ts";
import { closeExitHarnesses, startExitHarness } from "../testing/ai-output-exit-test-fixture.ts";

afterEach(closeExitHarnesses);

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
