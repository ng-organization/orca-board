// 重命令排队门：什么时候放行（忙闲、间隔、到点），哪些直接跑、不排队。
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { BUSY, CLI_BIN, GateWorld, IDLE, writeSettings } from "./heavy-gate-world.integration-helper.ts";

let world: GateWorld;

afterEach(async () => {
  await world.dispose();
});

describe("重命令排队门：放行条件", () => {
  it("验收⑦：按项目设置里的两条线判忙闲；超负载、缺内存、查不到都不放", async () => {
    world = await GateWorld.create(
      { extraLimits: ["machine_max_load_per_core = 0.5"] },
      { fail: false, loadPerCore: 1, availableMemoryPct: 60 },
    );
    const entrant = await world.queued("a");
    for (const load of [{ ...IDLE, availableMemoryPct: 5 }, { ...IDLE, fail: true }]) {
      await world.polled([entrant]);
      expect(world.started()).toEqual([]);
      world.setLoad(load);
    }
    await world.polled([entrant]);
    expect(world.started()).toEqual([]);

    world.setLoad(IDLE);
    await world.startedIs(["a"]);
  });

  it("验收⑦：上一条放行的还在跑时，机器闲也要隔够 heavy_settle_seconds", async () => {
    world = await GateWorld.create({ settleSeconds: 60 });
    world.submit("a");
    await world.startedIs(["a"]);
    const second = await world.queued("b");

    await world.advance(40_000, [second]);
    expect(world.started()).toEqual(["a"]);
    await world.advance(30_000, [second]);
    await world.startedIs(["a", "b"]);
  });

  it("验收④⑦：刚正常放行、还在跑的那条不挡到点放；查不到忙闲也靠到点放兜底", async () => {
    world = await GateWorld.create({ maxWaitMinutes: 1 }, BUSY);
    const first = await world.queued("a");
    const second = await world.queued("b");
    await world.advance(40_000, [first, second]);
    world.setLoad(IDLE);
    await world.startedIs(["a"]);
    world.setLoad({ ...BUSY, fail: true });

    await world.advance(30_000, [second]);
    await world.startedIs(["a", "b"]);
    expect(world.log()).toEqual(["start a", "start b"]);
  });
});

describe("重命令排队门：直接跑、不排队", () => {
  it("验收⑥：对不上清单的命令直接跑，不被排着的队挡住，也不发票", async () => {
    world = await GateWorld.create({}, BUSY);
    const blocked = await world.queued("blocked");
    const commands = { longerWord: ["heavy-job", "testing"], optionBetween: ["heavy-job", "-v", "test"] };
    for (const [who, command] of Object.entries(commands)) {
      world.finish(who);
      expect((await world.result(world.submit(who, { command }))).code).toBe(0);
      expect(await readFile(world.path(`ticket-${who}`), "utf8")).toBe("");
    }

    // 程序名按文件名比：写全路径、后面多几个参数，照样算重命令要排队。
    const byPath = await world.queued("byPath", { command: [world.path("bin", "heavy-job"), "test", "more"] });
    await world.polled([blocked, byPath]);
    expect(world.started()).toEqual(["longerWord", "optionBetween"]);
  });

  it("验收⑥：没写 heavy_commands 的项目、没带项目的终端，经真实入口直接跑，输入输出和退出码照传", async () => {
    world = await GateWorld.create({}, BUSY);
    await world.queued("blocked");
    for (const [who, project] of [["plain", "plain"], ["unknown", "not-configured"], ["none", undefined]] as const) {
      const run = world.submit(who, { entry: CLI_BIN, command: ["heavy-job", "io"], env: { ORCA_PROJECT_ID: project } });
      run.child.stdin?.end("hello\n");
      expect(await world.result(run)).toEqual({ code: 7, stdout: "got hello\n", stderr: "warn\n" });
      expect(await readFile(world.path(`ticket-${who}`), "utf8")).toBe("");
    }
  });

  it("验收⑦：设置读不懂、队列目录写不了，直接跑命令并打一行原因", async () => {
    world = await GateWorld.create({}, BUSY);
    await writeFile(world.path("not-a-dir"), "", "utf8");
    const settings = await writeSettings(world.path("orca-broken"));
    await writeFile(settings, "[projects.demo\n", "utf8");
    const broken = { noQueue: { ORCA_HEAVY_QUEUE_DIR: world.path("not-a-dir") }, badToml: { ORCA_HOME: world.path("orca-broken") } };

    for (const [who, env] of Object.entries(broken)) {
      world.finish(who);
      const run = await world.result(world.submit(who, { env }));
      expect(run.code).toBe(0);
      expect(run.stderr.trim()).not.toBe("");
    }
    expect(world.started()).toEqual(["noQueue", "badToml"]);
  });
});

describe("重命令排队门：门里再进门", () => {
  it("验收⑤：门里的命令再进门直接跑；那张票过期后照常排（没给队列目录时用默认的那一个）", async () => {
    world = await GateWorld.create();
    const env = { ORCA_HEAVY_QUEUE_DIR: undefined };
    world.finish("inner");
    const outer = world.submit("outer", { env, command: ["heavy-job", "nest"] });
    await world.startedIs(["outer", "inner"]);
    world.finish("outer");
    expect((await world.result(outer)).code).toBe(0);
    const ticket = await readFile(world.path("ticket-outer"), "utf8");
    expect(ticket).not.toBe("");

    world.submit("holder", { env });
    await world.startedIs(["outer", "inner", "holder"]);
    const stale = await world.queued("stale", { env: { ...env, ORCA_HEAVY_TICKET: ticket } });
    await world.polled([stale]);
    expect(world.started()).toEqual(["outer", "inner", "holder"]);
    world.finish("holder");
    await world.startedIs(["outer", "inner", "holder", "stale"]);
  });
});
