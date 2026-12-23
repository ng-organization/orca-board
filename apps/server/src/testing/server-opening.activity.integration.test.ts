// #1388 开门以后补动静时间：远程每次 0.3 秒，60 个远端终端一分钟内补齐；补的过程里不误标「停住」，次序不来回跳。
// 对话文件是临时目录里的真文件，读文件的远程命令原样在本机跑。造法见 server-opening-*-test-fixture.ts。
import { join } from "node:path";
import type { AgentSummary } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { MIN, NOW, iso } from "../service/board-activity-1124-test-fixture.ts";
import { BOX, POLL_MS, worker, writeRecord } from "../service/board-queue-lag-test-fixture.ts";
import {
  agentOf, closeServer, closeWorlds, createWorld, openServer, projectsOf, runFor, watch, type Watch, type World,
} from "./server-opening-test-fixture.ts";

const REMOTE = 60;
const LOCAL = 5;
/** 对话真的很久没动的，几分钟；其余 1 分钟前刚动过。两个时间不一样，先读到谁都不会让它俩的次序换两次。 */
const QUIET = new Map([["box/t7", 45], ["box/t33", 40]]);
/** 页面自己也拿动静时间判「停住」，所以推出去的时间太旧跟标了一样。 */
const STALLED_AFTER = 20 * MIN;
const QUIET_IDS = ["m2:t33", "m2:t7"];
const idOf = (address: string): string => (address.startsWith("box/") ? `m2:${address.slice(4)}` : `m1:${address}`);
const recordAt = (address: string): number => NOW - (QUIET.get(address) ?? 1) * MIN;

afterEach(closeWorlds);

/** 状态都是 3 小时前的：没读到对话就拿它当动静时间的话，会全标成「停住」。 */
async function restartedWorld(): Promise<{ readonly world: World; readonly addresses: readonly string[] }> {
  const world = createWorld([BOX], []);
  const addresses = [
    ...[...Array(LOCAL).keys()].map((i) => `t${String(i + 1)}`), ...[...Array(REMOTE).keys()].map((i) => `box/t${String(i + 1)}`),
  ];
  const folderOf = (address: string): string => join(world.root, "local", address);
  world.core.terminals = addresses.map((address) => worker(address, { cwd: folderOf(address) }));
  for (const address of addresses) {
    const file = join(world.root, "conversations", `${address}.jsonl`);
    writeRecord(file, recordAt(address));
    world.files.set(folderOf(address), file);
  }
  await openServer(world);
  await runFor(world, 1_000);
  await closeServer(world);
  return { world, addresses };
}

type Shown = Pick<AgentSummary, "anomaly" | "lastActivityAt">;

const looksStalled = ({ anomaly, lastActivityAt }: Shown): boolean =>
  anomaly?.kind === "stalled" || (lastActivityAt !== undefined && Date.parse(lastActivityAt) < NOW - STALLED_AFTER);

/** 刚开门时列着的，和之后推过的，只要有一次看着像停住就算。 */
function everStalled(atOpening: readonly AgentSummary[], seen: Watch): string[] {
  const pushed = seen.events.flatMap((event) => {
    if (event.kind === "agent_upserted") return looksStalled(event.agent) ? [event.agent.id] : [];
    return event.kind === "agent_activity" && looksStalled(event) ? [event.agentId] : [];
  });
  return [...new Set([...atOpening.filter(looksStalled).map(({ id }) => id), ...pushed])].sort();
}

/** 前后次序换过不止一次的行对数：0 就是没有来回跳。 */
function pairsThatFlipBack(seen: Watch): number {
  const orders = seen.lists.map((rows) => new Map(rows.map(([, id], index) => [id, index])));
  const ids = [...(orders[0]?.keys() ?? [])];
  const flips = (a: string, b: string): number => {
    const above = orders.map((order) => (order.get(a) ?? -1) < (order.get(b) ?? -1));
    return above.filter((now, index) => index > 0 && now !== above[index - 1]).length;
  };
  return ids.flatMap((a, index) => ids.slice(index + 1).filter((b) => flips(a, b) > 1)).length;
}

it("远程每次 0.3 秒：一分钟内动静时间全补对，只有真的很久没动的标停住，次序不来回跳，读文件一轮一条命令", async () => {
  const { world, addresses } = await restartedWorld();
  world.core.commandMs = 300;
  const server = await openServer(world);
  const readsBefore = world.core.count("read");
  const atOpening = projectsOf(server).flatMap((project) => project.agents);
  const seen = watch(server);
  for (let round = 1; round <= MIN / POLL_MS; round += 1) {
    await runFor(world, POLL_MS);
    expect(world.core.count("read") - readsBefore, "读文件的远程命令").toBeLessThanOrEqual(round + 2);
  }
  const wrong = addresses.filter((address) => agentOf(server, idOf(address))?.lastActivityAt !== iso(recordAt(address)));
  expect(wrong, "一分钟后时间还没补对的").toEqual([]);
  expect(everStalled(atOpening, seen)).toEqual(QUIET_IDS);
  expect(pairsThatFlipBack(seen)).toBe(0);
});
