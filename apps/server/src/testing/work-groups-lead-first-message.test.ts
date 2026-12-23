// 验收测试：起负责人、起调度以后送第一句话，跟起成员用同一套：等能收字再送，核实真开始干，送不到撤干净。
// 起成员那条路已由 work-groups-spawn-delivery.test.ts 守着，这里不重测；「停在框上」的在 work-groups-first-trust.test.ts。
// 报错原文不锁，只查写了哪一步没成、终端地址、下一步怎么办，屏幕上的记号和异常原文没有带出来。
import { afterEach, expect, it, vi } from "vitest";
import { call, runCleanups } from "./work-groups-805-test-fixture.ts";
import { DISPATCH_ROUTE, LEAD_ROUTE, PROMPT, bootClaude, createTrustHarness, launchedRole, leftoversOf, readLogs, type Route } from "./work-groups-first-trust-test-fixture.ts";
import { rpcError, runTimed, stillStarting, type Phase, type SendStep } from "./work-groups-spawn-delivery-test-fixture.ts";

afterEach(async () => {
  vi.useRealTimers();
  await runCleanups();
});

const ROUTES = [LEAD_ROUTE, DISPATCH_ROUTE] as const;
const NAMES = { lead: "起负责人", dispatcher: "起调度" } as const;
const CWD = "/srv/orca/worktrees/wk-first-message";
const SCREEN_MARK = "SCREEN-MARK someone@example.invalid";
const at = (seconds: number, state: Phase["state"]): Phase => ({ afterMs: seconds * 1_000, state });

async function start(route: Route, plan: readonly Phase[], steps: readonly SendStep[] = []) {
  const h = await createTrustHarness();
  const server = await bootClaude(h);
  const groupsBefore = (await call(server, "GET", "/work-groups")).text;
  h.delivery.plan = plan;
  h.delivery.sendSteps = [...steps];
  h.delivery.screen = SCREEN_MARK;
  const res = await runTimed(h, () => route.start(server, CWD));
  return { h, server, res, groupsBefore, address: launchedRole(h, route).address };
}

for (const route of ROUTES) {
  it(`${NAMES[route.role]}：先没状态、再在忙，第 8 秒能收字了才发；报 still starting 的再试，第一句话恰好送到一次`, async () => {
    const { h, res, address } = await start(route, [at(1, "unreported"), at(3, "working"), at(8, "idle")], [{ error: stillStarting() }]);
    expect(res.status, res.text.slice(0, 400)).toBe(200);
    expect(h.delivery.attempts.map((a) => a.state)).toEqual(["idle", "idle"]);
    expect(h.delivery.attempts[0]?.atMs ?? -1, "没到能收字的样子不发").toBeGreaterThanOrEqual(8_000);
    const texts = h.core.sendsTo(address).map((send) => send.text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(PROMPT);
  });

  const failures = [
    { name: "一直没报出能收字，不发", plan: [at(0, "unreported")], steps: [], delivered: 0 },
    { name: "程序自己退出了，不发", plan: [at(3, "exited")], steps: [], delivered: 0 },
    { name: "发话时连接断了，不重发", plan: [at(1, "idle")], steps: [{ error: rpcError("unavailable", `delivery link lost ${CWD}`) }], delivered: 0 },
    { name: "字打进去了却一直没开始干，不补发", plan: [at(1, "idle")], steps: [{ started: false }], delivered: 1 },
  ] as const;
  for (const c of failures) it(`${NAMES[route.role]}：${c.name}；终端、凭证、角色目录、名额、工作组都撤干净，报错写明原因`, async () => {
    const { h, server, res, groupsBefore, address } = await start(route, c.plan, c.steps);
    expect(res.status, res.text.slice(0, 400)).toBeGreaterThanOrEqual(400);
    expect(h.core.sendsTo(address)).toHaveLength(c.delivered);
    expect(h.delivery.attempts.length, "最多发一次").toBe(c.steps.length);
    expect(await leftoversOf(h, server, route)).toEqual({ terminals: [], slots: [], files: [], tokenStatus: 401, groups: groupsBefore });
    expect(res.text, "写明哪一步没成").toMatch(/(?:\bnot\b|n't|cannot|fail\w*)[^"]*(?:deliver|sent|send|confirm)/iu);
    expect(res.text, "写明终端地址").toMatch(new RegExp(String.raw`\b${address}\b`, "u"));
    expect(res.text, "写明下一步怎么办").toMatch(/retry|try again|re-?run|\bagain\b/iu);
    const logs = readLogs(h);
    expect(logs.split("\n").filter((line) => new RegExp(String.raw`\b${address}\b`, "u").test(line)), "日志里也写明").not.toEqual([]);
    for (const mark of [SCREEN_MARK, "someone@example.invalid", "delivery link lost", CWD]) {
      expect(res.text, "报错不带屏幕上的字、异常原文、本机路径").not.toContain(mark);
      expect(logs, "日志不带屏幕上的字、异常原文、本机路径").not.toContain(mark);
    }
  });
}
