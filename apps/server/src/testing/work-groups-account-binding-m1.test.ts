// 验收测试：账号绑定写 machine_id = "m1" 就是主控机自己（ADR 0032 第 2 节「统一本机机器键」），起负责人、起调度都认。
import { afterEach, expect, it, vi } from "vitest";
import { statusAndCode } from "../device-pairing-test-fixture.ts";
import { call, runCleanups } from "./work-groups-805-test-fixture.ts";
import { ALIAS, DISPATCH_ROUTE, LEAD_ROUTE, bootClaude, createTrustHarness, launchedRole, type Route } from "./work-groups-first-trust-test-fixture.ts";
import { runTimed } from "./work-groups-spawn-delivery-test-fixture.ts";

afterEach(async () => {
  vi.useRealTimers();
  await runCleanups();
});

const CWD = "/srv/orca/worktrees/wk-binding";
const NAMES = { lead: "起负责人", dispatcher: "起调度" } as const;

async function startWith(route: Route, machineIds: readonly string[]) {
  const h = await createTrustHarness();
  const server = await bootClaude(h, machineIds);
  const res = await runTimed(h, () => route.start(server, CWD));
  return { h, server, res };
}

/** 起它用的命令里，账号那一段（真正的程序名之前）。 */
async function accountPrefix(route: Route, machineId: string): Promise<readonly string[]> {
  const { h, res } = await startWith(route, [machineId]);
  expect(res.status, `machine_id = "${machineId}"：${res.text.slice(0, 400)}`).toBe(200);
  const { argv } = launchedRole(h, route).params;
  return argv.slice(0, argv.indexOf("claude"));
}

for (const route of [LEAD_ROUTE, DISPATCH_ROUTE]) {
  it(`${NAMES[route.role]}：绑定写 m1 起得成，用的账号跟写主控机编号时一样`, async () => {
    const byCode = await accountPrefix(route, "m1");
    expect(byCode, "命令确实套上了账号").not.toEqual([]);
    expect(byCode).toEqual(await accountPrefix(route, "hub-core-id"));
  });

  it(`${NAMES[route.role]}：只给别的电脑配了绑定时照样拒，写明是哪个账号短名、哪台电脑没配，不起终端`, async () => {
    const { h, server, res } = await startWith(route, ["box2-core-id"]);
    expect(statusAndCode(res)).toEqual({ status: 400, code: "INVALID_INPUT" });
    expect(res.text, "写明账号短名").toContain(ALIAS);
    expect(res.text, "写明是主控机没配").toMatch(/\bm1\b/u);
    expect(h.spawn.started().filter((run) => run.params.labels?.["orca.role"] !== "base")).toEqual([]);
    expect((await call(server, "GET", "/work-groups")).text, "没留下起了一半的工作组").not.toContain("wg-1127-");
  });
}
