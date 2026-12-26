// 重命令排队门：谁先跑、杀掉和停住的怎么算、停止信号。实现只从 heavy-gate-world 里列的那些约定看。
import { mkdir } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { BUSY, GateWorld, IDLE, writeSettings, type Entrant } from "./heavy-gate-world.integration-helper.ts";

let world: GateWorld;

afterEach(async () => {
  await world.dispose();
});

const codes = async (entrants: readonly Entrant[]): Promise<readonly (number | null)[]> =>
  (await Promise.all(entrants.map((entrant) => world.result(entrant)))).map((run) => run.code);

describe("重命令排队门：先来先到", () => {
  it("验收①：五个工作目录同时发，五条都跑完，一次只跑一条（上一条放行的没跑完、没隔够）", async () => {
    world = await GateWorld.create();
    const entrants = await Promise.all(["a", "b", "c", "d", "e"].map(async (who) => {
      await mkdir(world.path(`tree-${who}`));
      await writeSettings(world.path(`orca-${who}`));
      return world.submit(who, { cwd: world.path(`tree-${who}`), env: { ORCA_HOME: world.path(`orca-${who}`) }, held: true });
    }));
    await Promise.all(entrants.map((entrant) => world.enter(entrant)));

    for (let turn = 1; turn <= entrants.length; turn += 1) {
      await world.until(() => {
        expect(world.started()).toHaveLength(turn);
      });
      await world.polled(entrants.filter((entrant) => !world.started().includes(entrant.who)));
      expect(world.started()).toHaveLength(turn);
      world.finish(world.started()[turn - 1] ?? "");
    }

    expect(await codes(entrants)).toEqual([0, 0, 0, 0, 0]);
    expect(world.log().map((line) => line.split(" ")[0])).toEqual(Array.from({ length: 5 }, () => ["start", "end"]).flat());
  });

  it("验收①④：超线时按先来顺序，只有到点的那一条放；它卡着不动，再过一个时限下一条照样放", async () => {
    world = await GateWorld.create({ maxWaitMinutes: 1 }, BUSY);
    const entrants = ["a", "b", "c", "d", "e"].map((who) => world.submit(who, { held: true }));
    for (const entrant of entrants) {
      await world.enter(entrant);
      await world.polled([entrant], 2);
    }

    await world.advance(40_000, entrants);
    expect(world.started()).toEqual([]);
    await world.advance(30_000, entrants);
    await world.startedIs(["a"]);
    await world.advance(30_000, entrants);
    await world.polled(entrants);
    expect(world.started()).toEqual(["a"]);
    await world.advance(40_000, entrants);
    await world.startedIs(["a", "b"]);

    for (const [index, who] of ["a", "b", "c", "d", "e"].entries()) {
      await world.startedIs(["a", "b", "c", "d", "e"].slice(0, Math.max(index + 1, 2)));
      world.finish(who);
    }
    await world.startedIs(["a", "b", "c", "d", "e"]);
    expect(await codes(entrants)).toEqual([0, 0, 0, 0, 0]);
  });

  it("验收②：一组反复发长命令，别组的短命令排在它下一条前面", async () => {
    world = await GateWorld.create();
    const long = { terminal: "term-long" };
    world.submit("long1", long);
    await world.startedIs(["long1"]);
    await world.queued("short");
    const again = await world.queued("long2", long);

    world.finish("long1");
    await world.startedIs(["long1", "short"]);
    await world.polled([again]);
    expect(world.started()).toEqual(["long1", "short"]);
    world.finish("short");
    await world.startedIs(["long1", "short", "long2"]);
  });
});

describe("重命令排队门：被停后重敲", () => {
  it("验收③：等着时被停掉，同一终端、目录、命令再来接回原号和已等的时间；别的终端接不到", async () => {
    world = await GateWorld.create({ maxWaitMinutes: 1 }, BUSY);
    const first = await world.queued("a", { terminal: "term-a" });
    const second = await world.queued("b");
    await world.advance(40_000, [first, second]);
    first.child.kill("SIGTERM");
    await world.exited(first);
    const other = await world.queued("d");
    const again = await world.queued("a2", { terminal: "term-a" });

    await world.advance(30_000, [second, other, again]);
    await world.startedIs(["a2"]);
    world.setLoad(IDLE);
    world.finish("a2");
    await world.startedIs(["a2", "b"]);
    world.finish("b");
    await world.startedIs(["a2", "b", "d"]);
    expect((await world.result(again)).code).toBe(0);
  });

  it("验收③：换目录、换命令接不到原号；同样的两条同时来，只有一条接到", async () => {
    world = await GateWorld.create({}, BUSY);
    const terminal = "term-a";
    const first = await world.queued("a", { terminal });
    const second = await world.queued("b");
    first.child.kill("SIGKILL");
    await world.exited(first);
    const rest = [
      second,
      await world.queued("otherDir", { terminal, cwd: world.path("wt-b") }),
      await world.queued("otherCommand", { terminal, command: ["heavy-job", "test", "more"] }),
    ];
    const twins = ["p", "q"].map((who) => world.submit(who, { terminal, held: true }));
    await Promise.all(twins.map((twin) => world.enter(twin)));
    await world.polled([...rest, ...twins]);

    world.finish("all");
    world.setLoad(IDLE);
    await codes([...rest, ...twins]);
    const order = world.started();
    expect(order.slice(1, 4)).toEqual(["b", "otherDir", "otherCommand"]);
    expect([order[0], order[4]].sort()).toEqual(["p", "q"]);
  });
});

describe("重命令排队门：被杀、被停住、刚睡醒", () => {
  it("验收③：停住的 30 秒内还算在、之后不挡后面，它的号别人接不走", async () => {
    world = await GateWorld.create({}, BUSY);
    const stopped = await world.queued("a", { terminal: "term-a" });
    const second = await world.queued("b");
    stopped.child.kill("SIGSTOP");
    const same = await world.queued("a2", { terminal: "term-a" });
    world.setLoad(IDLE);

    await world.advance(20_000, [second, same]);
    expect(world.started()).toEqual([]);
    await world.advance(20_000, [second, same]);
    await world.startedIs(["b"]);
    world.finish("b");
    await world.startedIs(["b", "a2"]);
  });

  it("验收③：被杀的马上不挡后面；留着的号过了 10 分钟作废", async () => {
    world = await GateWorld.create({}, BUSY);
    const first = await world.queued("a", { terminal: "term-a" });
    await world.queued("b");
    first.child.kill("SIGKILL");
    await world.exited(first);
    world.setLoad(IDLE);
    await world.startedIs(["b"]);

    const third = await world.queued("c");
    world.jump(11 * 60_000);
    await world.polled([third]);
    const late = await world.queued("a2", { terminal: "term-a" });
    world.finish("b");
    await world.startedIs(["b", "c"]);
    await world.polled([late]);
    world.finish("c");
    await world.startedIs(["b", "c", "a2"]);
    expect(late.child.exitCode).toBeNull();
  });

  it("验收⑦：假钟一下跳过很久（机器刚睡醒），醒来的先等一轮再判别人，不抢到前面去", async () => {
    world = await GateWorld.create({}, BUSY);
    const front = await world.queued("a");
    const behind = await world.queued("b");
    front.child.kill("SIGSTOP");
    world.setLoad(IDLE);
    world.jump(60_000);
    await world.polled([behind], 1);
    front.child.kill("SIGCONT");
    await world.polled([front], 1);

    await world.startedIs(["a"]);
    expect(behind.child.exitCode).toBeNull();
  });
});

describe("重命令排队门：跑着的那条和它的门", () => {
  it("验收③：门被强杀、命令还在跑，仍算在跑，后面的要等它", async () => {
    world = await GateWorld.create();
    const gate = world.submit("a");
    await world.startedIs(["a"]);
    gate.child.kill("SIGKILL");
    await world.exited(gate);
    const second = await world.queued("b");

    await world.polled([second]);
    expect(world.started()).toEqual(["a"]);
    world.finish("a");
    await world.startedIs(["a", "b"]);
    expect(world.log()).toEqual(["start a", "end a", "start b"]);
  });

  it("验收③：INT、TERM、HUP 转给命令，门等命令退出再走，退出码照传", async () => {
    world = await GateWorld.create();
    for (const signal of ["INT", "TERM", "HUP"] as const) {
      const gate = world.submit(signal);
      await world.logHas(`start ${signal}`);
      gate.child.kill(`SIG${signal}`);
      await world.logHas(`sig ${signal} ${signal}`);
      expect(gate.child.exitCode).toBeNull();
      world.finish(signal);
      expect((await world.result(gate)).code).toBe(42);
    }
  });
});
