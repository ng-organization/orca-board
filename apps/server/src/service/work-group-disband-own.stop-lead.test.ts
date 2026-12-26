// 验收测试：解散工作组时若关闭本组自起负责人终端失败，不应只记日志后让负责人终端（及空闲底座）永久残留。
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { toAddress } from "../testing/work-group-core-test-fixture.ts";
import { PROJECT } from "../testing/work-group-memory-service-test-fixture.ts";
import { closeMemorySpawns, startMemorySpawn, type MemorySpawn } from "../testing/work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

const DirectGroupSchema = z.looseObject({
  groupId: z.string().regex(/^wg-101-[a-z0-9]{6}$/u),
  workGroup: z.looseObject({ leadTerminalId: z.string().min(1) }),
});
const GroupListSchema = z.looseObject({
  workGroups: z.array(z.looseObject({ groupId: z.string() })),
});

async function liveAddresses(env: MemorySpawn): Promise<readonly string[]> {
  return (await env.core.client.listTerminals(false)).terminals.map((item) => item.address).sort();
}

async function listedGroupIds(env: MemorySpawn): Promise<readonly string[]> {
  const res = await env.send("GET", "/work-groups");
  expect(res.status, res.text).toBe(200);
  return GroupListSchema.parse(parseJson(res.text, z.unknown())).workGroups.map((group) => group.groupId);
}

async function bootWithLeadKillFault(shouldFailLeadKill: () => boolean, afterList: () => Promise<void> = () => Promise.resolve()) {
  let leadAddress = "";
  let failedAttempts = 0;
  const env = await startMemorySpawn({
    wrap: ({ client, dispatch }) => ({
      client: {
        ...client,
        listTerminals: async (all) => {
          const listed = await client.listTerminals(all);
          await afterList();
          return listed;
        },
      },
      dispatch: {
        ...dispatch,
        killTerminal: (params) => {
          if (dispatch.killTerminal === undefined) return Promise.reject(new Error("missing killTerminal"));
          if (leadAddress !== "" && toAddress(params.terminal) === leadAddress && shouldFailLeadKill()) {
            failedAttempts += 1;
            return Promise.reject(new Error("transient herdr killTerminal failure"));
          }
          return dispatch.killTerminal(params);
        },
      },
    }),
  });
  env.core.herdrRules = true;
  const started = await env.send("POST", "/work-groups", {
    projectId: PROJECT, issueNumber: 101, name: "lead-own",
  });
  expect(started.status, started.text).toBe(200);
  const parsed = DirectGroupSchema.parse(parseJson(started.text, z.unknown()));
  leadAddress = toAddress(parsed.workGroup.leadTerminalId);
  return { env, groupId: parsed.groupId, leadAddress, getFailedAttempts: () => failedAttempts };
}

describe("解散时关自起负责人终端失败不永久留残", () => {
  it("关负责人终端首次瞬时失败、随后恢复：重试或巡检后负责人与空闲底座都收干净，无关终端保留", async () => {
    let remainingFailures = 1;
    const { env, groupId, leadAddress, getFailedAttempts } = await bootWithLeadKillFault(() => {
      if (remainingFailures <= 0) return false;
      remainingFailures -= 1;
      return true;
    });
    expect(await liveAddresses(env), "前提：无关终端 t1、底座与自起负责人都已运行").toContain(leadAddress);

    const disbanded = await env.send("POST", `/work-groups/${groupId}/disband`, {});
    expect(disbanded.status, disbanded.text).toBe(200);
    const patrolled = await env.send("POST", "/work-groups/wait-all", { timeoutSeconds: 0.01 });
    expect(patrolled.status, patrolled.text).toBe(200);

    expect(getFailedAttempts(), "前提：关负责人终端确实遇到过一次失败").toBe(1);
    expect(await listedGroupIds(env), "工作组应已解散").toEqual([]);
    expect(await liveAddresses(env), "自起负责人与空闲底座都不应留下").toEqual(["t1"]);
  });

  it("整次解散调用期间关负责人终端一直失败，端口恢复后经重试或巡检也能把残留负责人和底座收掉", async () => {
    let down = true;
    const { env, groupId, leadAddress, getFailedAttempts } = await bootWithLeadKillFault(() => down);

    const first = await env.send("POST", `/work-groups/${groupId}/disband`, {});
    expect(getFailedAttempts(), "前提：解散期间尝试过关负责人终端并失败").toBeGreaterThan(0);
    expect(await liveAddresses(env), "故障未恢复时负责人终端仍在").toContain(leadAddress);

    down = false;
    const finalDisband = first.status === 200 ? first : await env.send("POST", `/work-groups/${groupId}/disband`, {});
    expect(finalDisband.status, finalDisband.text).toBe(200);
    const patrolled = await env.send("POST", "/work-groups/wait-all", { timeoutSeconds: 0.01 });
    expect(patrolled.status, patrolled.text).toBe(200);

    expect(await listedGroupIds(env), "工作组应已解散").toEqual([]);
    expect(await liveAddresses(env), "故障恢复后负责人终端与空闲底座不应永久残留").toEqual(["t1"]);
  });

  it.each([
    { what: "另一个组的组文档读不出来", corrupt: (env: MemorySpawn) => {
      env.core.writeDocDirect("owg-index", { groups: ["wg-102-abc002"] });
      env.core.writeDocDirect("owg-wg-102-abc002", { broken: true });
    } },
    { what: "组的索引读不出来", corrupt: (env: MemorySpawn) => { env.core.writeDocDirect("owg-index", { groups: "broken" }); } },
  ])("巡检重试时$what：查不出还有没有别的组在用，负责人和底座都不关；读得出来以后再收", async ({ corrupt }) => {
    let down = true;
    const { env, groupId, leadAddress } = await bootWithLeadKillFault(() => down);
    const disbanded = await env.send("POST", `/work-groups/${groupId}/disband`, {});
    expect(disbanded.status, disbanded.text).toBe(200);
    const before = await liveAddresses(env);
    expect(before, "前提：负责人还没关掉").toContain(leadAddress);

    corrupt(env);
    down = false;
    expect((await env.send("POST", "/work-groups/wait-all", { timeoutSeconds: 0.01 })).status).toBe(200);
    expect(await liveAddresses(env)).toEqual(before);

    env.core.writeDocDirect("owg-index", { groups: [] });
    expect((await env.send("POST", "/work-groups/wait-all", { timeoutSeconds: 0.01 })).status).toBe(200);
    expect(await liveAddresses(env)).toEqual(["t1"]);
  });

  it("巡检重试时，这一轮开头还没有的组刚用这个负责人终端起来：他已经是别组的负责人，不许关", async () => {
    let down = true;
    let armed = false;
    let restarted = { status: 0, text: "" };
    const { env, groupId, leadAddress } = await bootWithLeadKillFault(() => down, async () => {
      if (!armed) return;
      armed = false;
      restarted = await env.send("POST", "/work-groups", { projectId: PROJECT, issueNumber: 102, leadTerminalId: `m1:${leadAddress}` });
    });
    expect((await env.send("POST", `/work-groups/${groupId}/disband`, {})).status).toBe(200);
    expect(await liveAddresses(env), "前提：负责人还没关掉").toContain(leadAddress);

    down = false;
    armed = true;
    expect((await env.send("POST", "/work-groups/wait-all", { timeoutSeconds: 0.01 })).status).toBe(200);
    expect(restarted.status, restarted.text).toBe(200);
    expect(await listedGroupIds(env), "前提：新组在").toHaveLength(1);
    expect(await liveAddresses(env)).toContain(leadAddress);
  });
});
