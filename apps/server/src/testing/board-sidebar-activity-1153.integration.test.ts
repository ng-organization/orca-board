// #1153 验收测试（后台看板快照）：问题 1「一直在干活的 agy 负责人被误标停住」与问题 3「对接手工起的旁活只显示数字」。
// 真后台 startServer + #1124 内存假核心（夹具见 board-sidebar-1153-test-fixture.ts）；时钟由测试拨，默认停住门槛 20 分钟。
// 问题 1 的「真实输出 / 对话记录」信号 = agy 对话记录 transcript.jsonl 末尾记录的 created_at 与文件修改时间（两者一致），
// 以及后台库里这份当前会话的 last_activity_at；终端 status 本身 18 小时没变过。
// 只按快照 JSON 字段名读：status、statusSince、lastActivityAt、anomaly、name；没有异常时 anomaly 缺省或为 null 都算「没有」。
import { afterEach, expect, it, vi } from "vitest";
import { GROUP, MIN, NOW, agentOf, field, iso, type AgentJson } from "../service/board-activity-1124-test-fixture.ts";
import { agyTerminal, bootSidebarScene, nudgeScene, type SceneSpec, type SidebarScene } from "./board-sidebar-1153-test-fixture.ts";

const HOUR = 60 * MIN;
const SETTLE = { timeout: 8_000, interval: 100 } as const;
const LONG = { timeout: 30_000 } as const;
const scenes: SidebarScene[] = [];

afterEach(async () => {
  while (scenes.length > 0) await scenes.pop()?.close();
});

async function boot(spec: SceneSpec): Promise<SidebarScene> {
  const scene = await bootSidebarScene(spec);
  scenes.push(scene);
  return scene;
}

/** 按额度挑号的 agy 负责人 t1：工作组负责人，18 小时前进入 working 后终端状态再没变过。 */
const leadT1 = () => agyTerminal("t1", {
  name: "lead-1153", created_ms: NOW - 19 * HOUR, status_ms: NOW - 18 * HOUR,
  labels: { group: GROUP, "orca.role": "lead", "orca.name": "负责人：按额度挑号" },
});

function lastActivityMs(agent: AgentJson): number {
  const raw = agent["lastActivityAt"];
  return typeof raw === "string" ? Date.parse(raw) : Number.NaN;
}

/** 负责人行的要点：仍是 working、statusSince 仍是 18 小时前，最近动静落在 [NOW-2 分钟, NOW]，没有异常。 */
function freshLeadFacts(agent: AgentJson): Record<string, unknown> {
  const ms = lastActivityMs(agent);
  return {
    status: agent.status, statusSince: agent.statusSince,
    lastActivityAt: agent["lastActivityAt"], lastActivityWithinLast2Min: ms >= NOW - 2 * MIN && ms <= NOW,
    anomaly: agent["anomaly"] ?? null,
  };
}

const freshLeadExpected = (lastActivityAt: unknown) => ({
  status: "working", statusSince: iso(NOW - 18 * HOUR), lastActivityAt, lastActivityWithinLast2Min: true, anomaly: null,
});

it("#1153 问题 1（误报停住）：agy 负责人终端状态 18 小时没变，但对话记录 2 分钟前刚更新——最近动静取对话记录更新时间（约 2 分钟前），不标停住", LONG, async () => {
  const scene = await boot({ terminals: [leadT1()], transcripts: { t1: NOW - 2 * MIN }, leadAddress: "t1", bootAtMs: NOW - MIN, settleAtMs: NOW });
  await vi.waitFor(async () => {
    await nudgeScene(scene);
    const lead = agentOf(scene.server.boardService, "t1");
    expect(freshLeadFacts(lead), "负责人 t1：最近动静应取对话记录 2 分钟前的更新，不是终端状态 18 小时前的变化").toEqual(freshLeadExpected(lead["lastActivityAt"]));
  }, SETTLE);
});

it("#1153 问题 1（误报停住，后台一直在跑）：起服务后 agy 负责人对话记录持续追加、终端状态始终不变；40 分钟后最近一条记录在 2 分钟前——仍不标停住", LONG, async () => {
  const scene = await boot({
    terminals: [leadT1()], transcripts: { t1: NOW - 40 * MIN }, leadAddress: "t1", bootAtMs: NOW - 40 * MIN, settleAtMs: NOW - 25 * MIN,
  });
  scene.appendTranscript("t1", NOW - 25 * MIN);
  await nudgeScene(scene);
  scene.core.clock.nowMs = NOW - 12 * MIN;
  scene.appendTranscript("t1", NOW - 12 * MIN);
  await nudgeScene(scene);
  scene.core.clock.nowMs = NOW - 2 * MIN;
  scene.appendTranscript("t1", NOW - 2 * MIN);
  await nudgeScene(scene);
  scene.core.clock.nowMs = NOW;
  await vi.waitFor(async () => {
    await nudgeScene(scene);
    const lead = agentOf(scene.server.boardService, "t1");
    expect(freshLeadFacts(lead), "负责人 t1：对话记录一直在追加，最近一条 2 分钟前").toEqual(freshLeadExpected(lead["lastActivityAt"]));
  }, SETTLE);
});

it("#1153 问题 1 反面保护：终端状态 18 小时没变、对话记录 40 分钟前最后更新的 agy 工人，与定位不到对话记录的 agy 工人，照常标停住", LONG, async () => {
  const quiet = (address: string) => agyTerminal(address, { name: `wk-quiet-${address}`, created_ms: NOW - 19 * HOUR, status_ms: NOW - 18 * HOUR });
  const scene = await boot({ terminals: [quiet("t2"), quiet("t3")], transcripts: { t2: NOW - 40 * MIN }, bootAtMs: NOW - MIN, settleAtMs: NOW });
  for (let round = 0; round < 3; round += 1) await nudgeScene(scene);
  await vi.waitFor(() => {
    for (const address of ["t2", "t3"]) {
      const agent = agentOf(scene.server.boardService, address);
      const facts = {
        status: agent.status, lastActivityOlderThanThreshold: lastActivityMs(agent) <= NOW - 20 * MIN,
        anomalyKind: field(agent["anomaly"], "kind") ?? null, anomalySince: field(agent["anomaly"], "since") ?? null,
      };
      expect(facts, `工人 ${address}：确实很久没动静`).toEqual({
        status: "working", lastActivityOlderThanThreshold: true, anomalyKind: "stalled", anomalySince: agent["lastActivityAt"],
      });
    }
  }, SETTLE);
});

it("#1153 问题 3（旁活只显示数字）：对接手工起的旁活（不经工作组、where 为「orca-board / <标签页序号>」）显示终端名或用途标签，不显示纯数字", LONG, async () => {
  const side = (address: string, name: string | null, labels: Record<string, string>) =>
    agyTerminal(address, { name, labels, created_ms: NOW - 30 * MIN, status_ms: NOW - 3 * MIN });
  const scene = await boot({
    terminals: [
      side("t5", "wk-coding-queue", { where: "orca-board / 4" }),
      side("t6", "wk-ci-watch", { where: "orca-board / 18", purpose: "ticket" }),
      side("t7", null, { where: "orca-board / 5", purpose: "ci-watch" }),
    ],
    bootAtMs: NOW - MIN, settleAtMs: NOW,
  });
  await nudgeScene(scene);
  const names = Object.fromEntries(["t5", "t6", "t7"].map((a) => [a, agentOf(scene.server.boardService, a).name]));
  expect(names["t5"], "终端名 wk-coding-queue、where「orca-board / 4」").toBe("wk-coding-queue");
  expect(["wk-ci-watch", "ticket"], "终端名 wk-ci-watch、用途标签 ticket、where「orca-board / 18」").toContain(names["t6"]);
  expect(Object.values(names).filter((name) => /^\s*\d+\s*$/u.test(name)), "没有一个旁活显示成纯数字（标签页序号）").toEqual([]);
  expect(Object.values(names).filter((name) => ["4", "5", "18"].includes(name)), "不取 where 里的标签页序号").toEqual([]);
});
