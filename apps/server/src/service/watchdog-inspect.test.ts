import { ListAgentsOutputSchema, MachineCodeSchema, OTHER_PROJECT_ID, type AgentWaitingOn, type ListAgentsOutput } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { expect, it } from "vitest";
import type { HerdrMachineView, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ProcessTreeRoot } from "../adapters/process-cpu-probe.ts";
import type { MachineRuntimeInfo } from "./board-machine-registry.ts";
import { WatchdogInspectUnavailableError, createWatchdogInspectService, type WatchdogInspectOptions } from "./watchdog-inspect.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 23, 4);
const iso = (ms: number): string => new Date(ms).toISOString();

function terminalAt(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address, parent: null, labels: {}, argv: ["claude"], cwd: "/work/repo", state: "live", title: "", turn: 0, reported: true,
    created_ms: NOW - 240 * MIN, status_ms: NOW - 25 * MIN, pid: 100, status: { state: "working", app: "claude-code" }, ...patch,
  };
}

interface BoardAgent {
  readonly address: string;
  readonly lastActivityAt?: string;
  readonly waitingOn?: AgentWaitingOn;
}

function boardOutput(agents: readonly BoardAgent[]): ListAgentsOutput {
  return ListAgentsOutputSchema.parse({
    serverTime: iso(NOW), latestSeq: 0, stallMinutes: 20,
    projects: agents.length === 0 ? [] : [{
      kind: "other", id: OTHER_PROJECT_ID, machineCode: null, name: "Other",
      agents: agents.map(({ address, ...rest }) => ({
        id: `m1:${address}`, terminalId: `m1:${address}`, projectId: OTHER_PROJECT_ID, machineCode: "m1", machineLabel: "local",
        name: `board-${address}`, parentTerminalId: null, roleLabel: null, groupLabel: null,
        provider: "claude_code", status: "working", waitingKind: null, statusSince: iso(NOW - 25 * MIN), activity: null, turnSeq: 0, ...rest,
      })),
    }],
  });
}

const REMOTE: MachineRuntimeInfo = {
  machineCode: MachineCodeSchema.parse("m2"), hcMachineName: "box", hcMachineId: "core-2", hcSession: "", host: "box", target: "box", state: "connected",
};

interface Setup {
  readonly terminals?: readonly HerdrTerminal[];
  readonly listError?: Error;
  readonly agents?: readonly BoardAgent[];
  readonly stallMinutes?: () => number;
  readonly getOrchestration?: WatchdogInspectOptions["getOrchestration"];
  readonly machineViews?: readonly HerdrMachineView[];
}

/** 假 herdr-core 只给「列终端」「读屏」两样，别的方法一碰就记下来；远端电脑要刷新一次看板才认得。 */
function rig(setup: Setup) {
  const sampled: ProcessTreeRoot[] = [];
  const touched: string[] = [];
  let machines: readonly MachineRuntimeInfo[] = [];
  const reads = {
    listTerminals: () => setup.listError !== undefined
      ? Promise.reject(setup.listError)
      : Promise.resolve({ terminals: [...(setup.terminals ?? [])], hidden_finished: 0, machines: [...(setup.machineViews ?? [])] }),
    readTerminalScreen: ({ terminal }: { readonly terminal: string }) => terminal === "t-broken"
      ? Promise.reject(new Error("screen read timed out"))
      : Promise.resolve({ text: `screen of ${terminal}`, complete: true, how: "tail", why: null }),
  };
  const herdrClient = new Proxy(reads, {
    get(target, key, receiver) {
      if (!Reflect.has(target, key)) touched.push(String(key));
      const value: unknown = Reflect.get(target, key, receiver);
      return value;
    },
  });
  const service = createWatchdogInspectService({
    herdrClient,
    boardService: {
      listAgents: () => boardOutput(setup.agents ?? []),
      listMachineStates: () => machines,
      pollMachinesOnce: () => { machines = [REMOTE]; return Promise.resolve(); },
    },
    store: { getAgentRecord: () => null },
    knownCommands: [],
    cpuProbe: {
      sample: (roots) => { sampled.push(...roots); return Promise.resolve(roots.map(() => ({ active: false, summary: "idle", processes: [] }))); },
    },
    getOrchestration: setup.getOrchestration ?? (() => Promise.resolve({ limits: { stallMinutes: setup.stallMinutes?.() ?? 20, backgroundWaitMinutes: 60 } })),
    logger: { warn: () => undefined },
    now: () => new Date(NOW),
  });
  return { service, sampled, touched };
}

it("#1168 每个 AI 终端一条：不在工作组里的、已结束的、组长都在，普通命令行不在；整个过程只列终端和读屏，没碰别的", async () => {
  const { service, touched } = rig({ terminals: [
    terminalAt("t1"),
    terminalAt("t2", { argv: ["agy"], status: { state: "idle", app: "agy" }, labels: { group: "wg-1", "orca.role": "lead", "orca.name": "lead-1" } }),
    terminalAt("t3", { argv: ["codex"], state: "finished", exit_code: 1, status: null }),
    terminalAt("t4", { argv: ["bash"], status: null }),
  ] });
  const out = await service.inspect();
  expect(out).toMatchObject({ scannedAt: iso(NOW), stallMinutes: 20 });
  expect(out.terminals.map(({ terminalId, name, role, aiProgram, reasonKind }) => ({ terminalId, name, role, aiProgram, reasonKind }))).toEqual([
    { terminalId: "m1:t1", name: "t1", role: null, aiProgram: "claude", reasonKind: "silent_timeout" },
    { terminalId: "m1:t2", name: "lead-1", role: "lead", aiProgram: "agy", reasonKind: null },
    { terminalId: "m1:t3", name: "t3", role: null, aiProgram: "codex", reasonKind: "unexpected_exit" },
  ]);
  expect(touched).toEqual([]);
});

it("#1168 某个终端读屏失败，别的照样有结果，失败写进它自己的证据", async () => {
  const { service } = rig({ terminals: [terminalAt("t-broken"), terminalAt("t2")] });
  const [broken, fine] = (await service.inspect()).terminals;
  expect(broken).toMatchObject({ verdict: "stuck", evidence: { screenTailLines: [], screenError: "screen read timed out" } });
  expect(fine?.evidence).toMatchObject({ screenTailLines: ["screen of t2"], screenError: null });
});

it("#1168 herdr-core 连不上时报错，不返回空列表；真的一个终端都没有才是空列表", async () => {
  await expect(rig({ listError: new Error("socket closed") }).service.inspect()).rejects.toThrow(WatchdogInspectUnavailableError);
  expect((await rig({ terminals: [] }).service.inspect()).terminals).toEqual([]);
});

it("#1168 阈值每次现读配置：改成 30 分钟后，静默 25 分钟的不再算卡住", async () => {
  let configured = 20;
  const { service } = rig({ terminals: [terminalAt("t1")], stallMinutes: () => configured });
  expect((await service.inspect()).terminals[0]?.verdict).toBe("stuck");
  configured = 30;
  expect(await service.inspect()).toMatchObject({ stallMinutes: 30, terminals: [{ verdict: "healthy" }] });
});

it("#1168 静默时长和「在等什么」用看板算好的结果", async () => {
  const waitingOn: AgentWaitingOn = { kind: "children", names: ["wk"], count: 1, since: iso(NOW - 30 * MIN) };
  const { service } = rig({
    terminals: [terminalAt("t1"), terminalAt("t2")],
    agents: [{ address: "t1", lastActivityAt: iso(NOW - 3 * MIN) }, { address: "t2", lastActivityAt: iso(NOW - 25 * MIN), waitingOn }],
  });
  const [recent, waiting] = (await service.inspect()).terminals;
  expect(recent).toMatchObject({ name: "board-t1", verdict: "healthy", evidence: { silentMinutes: 3 } });
  expect(waiting).toMatchObject({ verdict: "healthy", evidence: { silentMinutes: 25, waitingOn } });
});

it("#1168 别的电脑上的终端也在结果里，编号带对应电脑，进程号不拿到本机去量", async () => {
  const { service, sampled } = rig({ terminals: [terminalAt("box/t1"), terminalAt("gone/t1")] });
  const out = await service.inspect();
  expect(out.terminals).toMatchObject([{ terminalId: "m2:t1", address: "box/t1", evidence: { cpuActive: false } }]);
  expect(sampled).toEqual([]);
  expect(out.notInspected, "刷新后仍认不出是哪台电脑的，写明没查到").toEqual([
    { kind: "terminal", name: "gone/t1", reason: "its machine is not known to the board" },
  ]);
});

it("#1168 断线电脑上的终端 herdr-core 不会列出来：返回里写明哪台没查到、为什么；都连着就是空的", async () => {
  const view = (name: string, state: HerdrMachineView["state"], why: string | null): HerdrMachineView =>
    ({ id: `core-${name}`, name, target: name, host: name, version: "1", state, why });
  const { service } = rig({ terminals: [terminalAt("t1")], machineViews: [view("box", "connected", null), view("lab", "unreachable", "ssh timed out"), view("mini", "needs_login", null)] });
  const out = await service.inspect();
  expect(out.terminals).toHaveLength(1);
  expect(out.notInspected).toEqual([
    { kind: "machine", name: "lab", reason: "machine is unreachable: ssh timed out" },
    { kind: "machine", name: "mini", reason: "machine is needs_login" },
  ]);
  expect((await rig({ terminals: [terminalAt("t1")], machineViews: [view("box", "connected", null)] }).service.inspect()).notInspected).toEqual([]);
});

it("#1168 看板还没读完对话、不给动静时间的 AI，不拿旧的状态时间判无输出", async () => {
  const { service } = rig({ terminals: [terminalAt("t1"), terminalAt("t2")], agents: [{ address: "t1" }, { address: "t2", lastActivityAt: iso(NOW - 25 * MIN) }] });
  expect((await service.inspect()).terminals).toMatchObject([{ verdict: "healthy" }, { verdict: "stuck", reasonKind: "silent_timeout" }]);
});

it("#1168 后台命令满多久叫上级，从真配置里读：本机覆写成 30 分钟就按 30 叫，不覆写按 60", async () => {
  const records = { b1x: { state: "working", app: "claude-code", title: "waiting" } } as const;
  const actionAfter = async (minutes: number, localOverrideToml?: string) => {
    const { service } = rig({
      terminals: [terminalAt("t1", { records })], agents: [{ address: "t1", lastActivityAt: iso(NOW - minutes * MIN) }],
      getOrchestration: () => loadOrchestrationConfig(localOverrideToml === undefined ? {} : { localOverrideToml, localOverridePath: "/srv/orca/demo/orchestration.toml" }),
    });
    return (await service.inspect()).terminals[0]?.actionKind;
  };
  const override = "[limits]\nbackground_wait_minutes = 30\n";
  expect(await actionAfter(29, override)).toBe("none");
  expect(await actionAfter(30, override)).toBe("escalate_parent");
  expect(await actionAfter(30)).toBe("none");
  expect(await actionAfter(60)).toBe("escalate_parent");
});
