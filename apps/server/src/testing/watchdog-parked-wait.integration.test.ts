// 验收测试：#1168 验收标准第 6 条——挂着后台等候的不算卡住，等候坏了仍要报。
// 真后台 + 假 herdr-core（终端状态、屏幕由测试给）；终端 pid 指向测试起的真进程树，静默时长按后台时钟算；
// 只经统一契约 watchdog.inspect（HTTP）读结果。新原因名与新字段见 watchdog-parked-wait-test-fixture.ts 文件头。
// 「第几点」按工单第 6 条里的分点：1 挂着等候不判卡住（含满一小时照旧算），2 照旧判，3 条数对不上要报。
// 埋错守卫：去掉「挂着等候不算」→ 第 1 点必红；去掉「条数对不上要报」→ 第 3 点必红。
import { afterEach, expect, it } from "vitest";
import { MIN, NOW, agyAt, bootWatchdog, herdrStatus, stopWatchdogScenes } from "./watchdog-1168-test-fixture.ts";
import {
  FINE, GREY_HINT, LOST, LOST_WAIT, SILENT, claude, claudeScreen, doneClaude, doneLine, gist, goneProcessId, inspectByAddress,
  lostCounts, parkedScreen, silentClaude, sleeper, sleepers, spawnTree, stopProcessTrees,
} from "./watchdog-parked-wait-test-fixture.ts";

afterEach(async () => {
  await stopWatchdogScenes();
  stopProcessTrees();
});

it("#1168 标准6 第1点：这一轮做完只挂着后台命令（1 条 / 3 条且框里有字 / 12 条且用时带小时 / 活着的比屏幕多），working、25 分钟没新输出，都不判卡住", async () => {
  const [one, three, twelve, extra] = await Promise.all([
    spawnTree(claude(...sleepers(1))), spawnTree(claude(...sleepers(3))), spawnTree(claude(...sleepers(12))), spawnTree(claude(...sleepers(3))),
  ]);
  const { server } = await bootWatchdog({
    terminals: [silentClaude("t1", one.pid), silentClaude("t2", three.pid), silentClaude("t3", twelve.pid), silentClaude("t4", extra.pid)],
    screens: {
      t1: claudeScreen({ said: doneLine(1, "9s", "4:25 PM"), box: "❯" }),
      t2: claudeScreen({ said: doneLine(3), box: "❯ count the quota and report it" }),
      t3: claudeScreen({ said: doneLine(12, "1h 2m 3s", "12:01 AM") }),
      t4: parkedScreen(2),
    },
  });
  const at = await inspectByAddress(server);
  for (const address of ["t1", "t2", "t3", "t4"]) {
    expect({ ...gist(at(address)), actionKind: at(address).actionKind }, address).toEqual({ ...FINE, actionKind: "none" });
  }
});

it("#1168 标准6 第1点：那一句和输入框之间夹一行靠右的灰字仍认得", async () => {
  const tree = await spawnTree(claude(sleeper, sleeper));
  const { server } = await bootWatchdog({
    terminals: [silentClaude("t1", tree.pid)],
    screens: { t1: claudeScreen({ said: doneLine(2), between: [GREY_HINT] }) },
  });
  expect(gist((await inspectByAddress(server))("t1"))).toEqual(FINE);
});

it("#1168 标准6 第1点：挂着等候满一小时没有新输出照旧算卡住（59 分钟不算、61 分钟算），同一件事事件编号不变，不带隔轮标记", async () => {
  const [under, over] = await Promise.all([spawnTree(claude(sleeper)), spawnTree(claude(sleeper))]);
  const { server, scene } = await bootWatchdog({
    terminals: [silentClaude("t1", under.pid, 59), silentClaude("t2", over.pid, 61)],
    screens: { t1: parkedScreen(1), t2: parkedScreen(1) },
  });
  const first = await inspectByAddress(server);
  expect(gist(first("t1")), "59 分钟").toEqual(FINE);
  expect({ ...gist(first("t2")), actionKind: first("t2").actionKind }, "61 分钟").toEqual({ ...SILENT, actionKind: "escalate_parent" });
  expect(first("t2").eventKey).toEqual(expect.any(String));
  scene.core.clock.nowMs = NOW + 10 * MIN;
  const later = await inspectByAddress(server);
  expect(later("t2").eventKey, "隔 10 分钟还是同一件事").toBe(first("t2").eventKey);
  expect(gist(later("t1")), "过了一小时").toEqual(SILENT);
});

it("#1168 标准6 第1点（决定第 141 条）：上限读配置 background_wait_minutes；对接自己的后台命令超时是叫醒它自己", async () => {
  const [under, over, liaison] = await Promise.all([spawnTree(claude(sleeper)), spawnTree(claude(sleeper)), spawnTree(claude(sleeper))]);
  const { server } = await bootWatchdog({
    terminals: [
      silentClaude("t1", under.pid, 25),
      silentClaude("t2", over.pid, 35),
      silentClaude("t3", liaison.pid, 35, { labels: { "orca.role": "liaison", "orca.name": "liaison-desk" } }),
    ],
    screens: { t1: parkedScreen(1), t2: parkedScreen(1), t3: parkedScreen(1) },
    toml: "[limits]\nbackground_wait_minutes = 30",
  });
  const at = await inspectByAddress(server);
  expect(gist(at("t1")), "没到配置的上限").toEqual(FINE);
  expect({ ...gist(at("t2")), actionKind: at("t2").actionKind }).toEqual({ ...SILENT, actionKind: "escalate_parent" });
  expect({ ...gist(at("t3")), actionKind: at("t3").actionKind }, "对接").toEqual({ ...SILENT, actionKind: "wake_self" });
});

/** 长得像、但不算「挂着等候」的屏幕。 */
const NOT_PARKED: Readonly<Record<string, string>> = {
  "那句不在最末，后面又有新内容": claudeScreen({ said: doneLine(2), between: ["⏺ Bash(pnpm test)", "  ⎿  Running…"] }),
  "一轮做到一半": claudeScreen({ said: "✽ Baking… (20m 3s · esc to interrupt)", between: [] }),
  "做到一半，上一轮那句还在屏上": claudeScreen({ said: doneLine(2), between: ["❯ go on", "✽ Baking… (20m 3s · esc to interrupt)"] }),
  "还挂着 shell 以外的东西": claudeScreen({ said: "✻ Baked for 11s · done 4:14 PM · 2 shells, 1 agent still running" }),
  "挂着的不是 shell": claudeScreen({ said: "✻ Baked for 11s · done 4:14 PM · 2 monitors still running" }),
  "工具输出里引着那句话": claudeScreen({ said: `  ⎿  log.txt:12: "${doneLine(2)}"` }),
  "做完了但没挂后台": claudeScreen({ said: "✻ Baked for 11s · done 4:14 PM" }),
  "屏上没有输入框": ["⏺ I will rebase once it has merged.", "", doneLine(2)].join("\n"),
};

it.each(Object.entries(NOT_PARKED))("#1168 标准6 第2点（%s）：照旧判——子进程够数也算静默超时；子进程一个没有也不当成条数对不上", async (why, screen) => {
  const [enough, none] = await Promise.all([spawnTree(claude(sleeper, sleeper)), spawnTree(claude())]);
  const { server } = await bootWatchdog({
    terminals: [silentClaude("t1", enough.pid), silentClaude("t2", none.pid), doneClaude("t3", none.pid)],
    screens: { t1: screen, t2: screen, t3: screen },
  });
  const at = await inspectByAddress(server);
  expect(gist(at("t1")), `${why}：working、子进程够数`).toEqual(SILENT);
  expect(gist(at("t2")), `${why}：working、没有子进程`).toEqual(SILENT);
  expect(gist(at("t3")), `${why}：done、没有子进程`).toEqual(FINE);
});

it("#1168 标准6 第1点：只认 Claude 终端——agy 终端屏上是同样的字，照旧判", async () => {
  const [enough, none] = await Promise.all([spawnTree(claude(sleeper)), spawnTree(claude())]);
  const { server } = await bootWatchdog({
    terminals: [
      agyAt("t1", { pid: enough.pid, status_ms: NOW - 25 * MIN }),
      agyAt("t2", { pid: none.pid, status_ms: NOW - 25 * MIN, status: herdrStatus("done", "agy") }),
    ],
    screens: { t1: parkedScreen(1), t2: parkedScreen(1) },
  });
  const at = await inspectByAddress(server);
  expect(gist(at("t1"))).toEqual(SILENT);
  expect(gist(at("t2"))).toEqual(FINE);
});

it("#1168 标准6 第3点：挂着 2 条、其中一条没了——从不算卡住变成报出来，证据写明屏幕 2 条活着 1 条，叫上级，带隔轮标记，事件编号不随再查而变", async () => {
  const tree = await spawnTree(claude({ name: "sh" }, sleeper));
  const { server, scene } = await bootWatchdog({ terminals: [silentClaude("t1", tree.pid)], screens: { t1: parkedScreen(2) } });
  expect(gist((await inspectByAddress(server))("t1")), "两条都活着").toEqual(FINE);
  await tree.killOne("sleep");
  const lost = (await inspectByAddress(server))("t1");
  expect({ ...gist(lost), actionKind: lost.actionKind }).toEqual({ ...LOST, actionKind: "escalate_parent" });
  expect(lostCounts(lost)).toEqual({ onScreen: 2, alive: 1 });
  expect(lost.eventKey).toEqual(expect.any(String));
  scene.core.clock.nowMs = NOW + 10 * MIN;
  expect((await inspectByAddress(server))("t1").eventKey, "隔 10 分钟还是同一件事").toBe(lost.eventKey);
});

it("#1168 标准6 第3点：终端状态是 done 的也查（屏幕 1 条、活着 0 条要报；够数的 done 终端不报）", async () => {
  const [none, enough] = await Promise.all([spawnTree(claude()), spawnTree(claude(sleeper))]);
  const { server } = await bootWatchdog({
    terminals: [doneClaude("t1", none.pid), doneClaude("t2", enough.pid)],
    screens: { t1: parkedScreen(1), t2: parkedScreen(1) },
  });
  const at = await inspectByAddress(server);
  expect(gist(at("t1"))).toEqual(LOST);
  expect(lostCounts(at("t1"))).toEqual({ onScreen: 1, alive: 0 });
  expect(at("t1").eventKey).toEqual(expect.any(String));
  expect(gist(at("t2"))).toEqual(FINE);
});

it("#1168 标准6 第3点：终端有了新一轮输出后又坏一次，是另一件事，事件编号换一个", async () => {
  const tree = await spawnTree(claude());
  const { server, scene } = await bootWatchdog({ terminals: [silentClaude("t1", tree.pid)], screens: { t1: parkedScreen(1) } });
  const first = (await inspectByAddress(server))("t1");
  expect(gist(first)).toEqual(LOST);
  scene.core.clock.nowMs = NOW + 30 * MIN;
  await scene.core.setStatus("t1", herdrStatus("working", "claude-code", { msg: "Running the second round" }), NOW + 30 * MIN);
  scene.core.clock.nowMs = NOW + 55 * MIN;
  const second = (await inspectByAddress(server))("t1");
  expect(gist(second)).toEqual(LOST);
  expect(second.eventKey).not.toBe(first.eventKey);
});

it("#1168 标准6 第3点：只数直接子进程——一条后台壳底下又起了两个，仍只算 1 条；后台本身是另一个 claude 也照算 1 条", async () => {
  const [deep, nested] = await Promise.all([
    spawnTree(claude({ name: "sh", kids: [sleeper, sleeper] })),
    spawnTree(claude({ name: "claude" }, sleeper)),
  ]);
  const { server } = await bootWatchdog({
    terminals: [silentClaude("t1", deep.pid), silentClaude("t2", nested.pid)],
    screens: { t1: parkedScreen(2), t2: parkedScreen(2) },
  });
  const at = await inspectByAddress(server);
  expect(gist(at("t1")), "子孙 3 个、直接的 1 个").toEqual(LOST);
  expect(lostCounts(at("t1"))).toEqual({ onScreen: 2, alive: 1 });
  expect(gist(at("t2")), "直接子进程 2 个，其中一个是 claude").toEqual(FINE);
});

it("#1168 标准6 第3点：已经退出、还没被收走的子进程不算活着", async () => {
  const tree = await spawnTree({ name: "claude", kids: [sleeper], exited: true });
  const { server } = await bootWatchdog({ terminals: [silentClaude("t1", tree.pid)], screens: { t1: parkedScreen(2) } });
  const at = await inspectByAddress(server);
  expect(gist(at("t1"))).toEqual(LOST);
  expect(lostCounts(at("t1"))).toEqual({ onScreen: 2, alive: 1 });
});

it("#1168 标准6 第3点：caffeinate 不算后台命令", async () => {
  const caffeinate = { name: "caffeinate" } as const;
  const [short, only, fine] = await Promise.all([
    spawnTree(claude(sleeper, caffeinate)), spawnTree(claude(caffeinate)), spawnTree(claude(sleeper, caffeinate)),
  ]);
  const { server } = await bootWatchdog({
    terminals: [silentClaude("t1", short.pid), silentClaude("t2", only.pid), silentClaude("t3", fine.pid)],
    screens: { t1: parkedScreen(2), t2: parkedScreen(1), t3: parkedScreen(1) },
  });
  const at = await inspectByAddress(server);
  expect(gist(at("t1")), "一条命令 + caffeinate，屏幕 2 条").toEqual(LOST);
  expect(lostCounts(at("t1"))).toEqual({ onScreen: 2, alive: 1 });
  expect(gist(at("t2")), "只剩 caffeinate").toEqual(LOST);
  expect(lostCounts(at("t2"))).toEqual({ onScreen: 1, alive: 0 });
  expect(gist(at("t3")), "一条命令 + caffeinate，屏幕 1 条").toEqual(FINE);
});

it("#1168 标准6 第3点：外面包着一层启动器时数 Claude 自己的子进程，不数启动器的", async () => {
  const [fine, short] = await Promise.all([
    spawnTree({ name: "cswap", kids: [claude(sleeper, sleeper)] }),
    spawnTree({ name: "cswap", kids: [claude(sleeper), sleeper] }),
  ]);
  const launched = { argv: ["cswap", "run", "4"] };
  const { server } = await bootWatchdog({
    terminals: [silentClaude("t1", fine.pid, 25, launched), silentClaude("t2", short.pid, 25, launched)],
    screens: { t1: parkedScreen(2), t2: parkedScreen(2) },
  });
  const at = await inspectByAddress(server);
  expect(gist(at("t1")), "启动器只有 1 个子进程，Claude 有 2 个").toEqual(FINE);
  expect(gist(at("t2")), "启动器有 2 个子进程，Claude 只有 1 个").toEqual(LOST);
  expect(lostCounts(at("t2"))).toEqual({ onScreen: 2, alive: 1 });
});

it("#1168 标准6 第3点：取不到进程不下结论——没有进程号、进程号查不到，都不说条数对不上", async () => {
  const gone = await goneProcessId();
  const { server } = await bootWatchdog({
    terminals: [silentClaude("t1", null), silentClaude("t2", gone), doneClaude("t3", null), doneClaude("t4", gone)],
    screens: { t1: parkedScreen(2), t2: parkedScreen(2), t3: parkedScreen(2), t4: parkedScreen(2) },
  });
  const at = await inspectByAddress(server);
  for (const address of ["t1", "t2"]) {
    expect({ lost: at(address).reasonKind === LOST_WAIT, confirm: at(address).confirmNextRound === true }, address).toEqual({ lost: false, confirm: false });
  }
  for (const address of ["t3", "t4"]) expect(gist(at(address)), address).toEqual(FINE);
});

it("#1168 标准6 第3点：别的电脑上的终端进程取不到——不拿它的进程号在本机数", async () => {
  const unrelated = await spawnTree(claude());
  const box = { id: "core-2", name: "box", session: "", host: "box", target: "box", state: "connected", why: null } as const;
  const { server } = await bootWatchdog({
    terminals: [doneClaude("box/t1", unrelated.pid)],
    screens: { "box/t1": parkedScreen(2) },
    prepare: (scene) => {
      Object.assign(scene.client, { listMachines: () => Promise.resolve([box]) });
      return Promise.resolve({});
    },
  });
  expect(gist((await inspectByAddress(server))("box/t1"))).toEqual(FINE);
});
