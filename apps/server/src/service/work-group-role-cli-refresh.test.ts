// 什么时候换、什么时候不再碰、什么时候报。设备上怎么换见 work-group-role-cli-device.integration.test.ts。
import { MachineCodeSchema, WORK_GROUPS_INDEX_DOC_NAME, workGroupRosterDocName } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { FakeWorkGroupCore, REMOTE, REMOTE_ID } from "../testing/work-group-core-test-fixture.ts";
import type { AgentLifecycleListener } from "./board-service.ts";
import { createRecentErrorsService } from "./recent-errors-service.ts";
import { RoleCliRefresh } from "./work-group-role-cli-refresh.part.ts";

const HOUR_MS = 3_600_000;
const LEAD_DIR = "/tmp/orca-role.Lead000001";
const WORKER_DIR = "/tmp/orca-role.Work000001";
const GROUP = "wg-7-abcdef";
const START = new Date("2026-12-23T12:00:00Z");

type Answer = () => ReturnType<FakeWorkGroupCore["client"]["execOnMachine"]>;
const ok: Answer = () => Promise.resolve(fakeHcExecResult());
const denied: Answer = () => Promise.resolve(fakeHcExecResult({ code: 1, stderr: `mktemp: ${LEAD_DIR}: Permission denied` }));
const lost: Answer = () => Promise.reject(new Error(`no answer about ${LEAD_DIR}`));

class Bench {
  readonly core = new FakeWorkGroupCore("/srv/work");
  /** 每次替换落在哪台、哪个目录。 */
  readonly writes: string[] = [];
  readonly warnings: string[] = [];
  readonly errors = createRecentErrorsService();
  /** 产品发过凭证、还没吊销的终端。 */
  readonly credentials = new Set<string>();
  answer: Answer = ok;
  listDown = false;
  processDir = "";
  processAnswer: Answer | null = null;
  private readonly listeners = new Set<AgentLifecycleListener>();
  readonly service: RoleCliRefresh;

  constructor() {
    const warn = (event: string, fields?: Readonly<Record<string, unknown>>): void => { this.warnings.push(`${event} ${JSON.stringify(fields)}`); };
    this.service = new RoleCliRefresh({
      herdrClient: {
        ...this.core.client,
        listTerminals: (all) => (this.listDown ? lost().then(() => this.core.client.listTerminals(all)) : this.core.client.listTerminals(all)),
        execOnMachine: ({ machineName, argv }) => {
          const dir = argv[4] ?? "";
          if (!dir.startsWith("/")) return this.processAnswer?.() ?? Promise.resolve(fakeHcExecResult({ stdout: `${this.processDir}\n` }));
          this.writes.push(`${machineName}:${dir}`);
          return this.answer();
        },
      },
      boardService: {
        listMachineStates: () => [],
        onAgentLifecycleChange: (listener: AgentLifecycleListener) => {
          this.listeners.add(listener);
          return () => { this.listeners.delete(listener); };
        },
      },
      store: {
        ensureMachineCode: ({ hcMachineId }) => MachineCodeSchema.parse(hcMachineId === REMOTE_ID ? "m2" : "m9"),
        hasValidCredentialForAgent: (agentId) => this.credentials.has(agentId),
      },
      logger: { warn, debug: warn },
      now: () => new Date(),
      recentErrorsService: this.errors,
    });
  }

  /** 设备连上或断开，看板跟着对一遍；再过 `ms`。 */
  async turn(state: "connected" | "unreachable", ms = HOUR_MS): Promise<void> {
    await this.core.setRemoteState(state);
    for (const listener of this.listeners) listener({ kind: "snapshot_reconciled", liveAgentIds: new Set(), connectedMachines: new Set(), isInitial: false });
    await vi.advanceTimersByTimeAsync(ms);
  }

  async begin(): Promise<void> {
    await vi.advanceTimersByTimeAsync(1_000);
    this.service.start();
    await vi.advanceTimersByTimeAsync(0);
  }

  reports(): readonly string[] {
    return this.errors.listRecentErrors().items.map((item) => `${String(item.count)}x ${item.summary}`);
  }

  async role(id: string, labels: Readonly<Record<string, string>>, argv: readonly string[]): Promise<void> {
    await this.core.addTerminal(id, labels);
    const { terminals } = await this.core.client.listTerminals(true);
    Object.assign(terminals.find((t) => t.address === id) ?? {}, { argv });
  }

  lead(id = "t1", dir = LEAD_DIR): Promise<void> {
    this.credentials.add(`m1:${id}`);
    return this.role(id, { group: GROUP, "orca.role": "lead", "orca.name": `lead-${id}` }, ["agy", "--add-dir", dir]);
  }

  async remoteWorker(): Promise<void> {
    await this.role(`${REMOTE}/t5`, { group: GROUP, "orca.role": "worker", "orca.name": "far-worker" }, ["codex"]);
    this.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP] });
    this.core.writeDocDirect(workGroupRosterDocName(GROUP), {
      groupId: GROUP, projectId: "local:m1:0123456789abcdef", issueNumber: 7, leadTerminalId: "m1:t1", configVersion: "a".repeat(64), createdAt: START.toISOString(),
      members: [{ terminalId: "m2:t5", address: `${REMOTE}/t5`, role: "worker", deliveredReportSeq: 0, agentId: "m2:t5", stagedDir: WORKER_DIR }],
    });
  }
}

let bench: Bench;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  bench = new Bench();
});

afterEach(() => {
  bench.service.close();
  vi.useRealTimers();
});

it("换好的不再写：来回断线、隔多少个小时都一样", async () => {
  await bench.lead();
  await bench.remoteWorker();
  await bench.begin();
  for (const state of ["unreachable", "connected", "unreachable", "connected"] as const) await bench.turn(state, 5 * HOUR_MS);
  expect([...bench.writes].sort()).toEqual([`${REMOTE}:${WORKER_DIR}`, `m1:${LEAD_DIR}`].sort());
  expect(bench.reports()).toEqual([]);
});

it("设备不在线只报一次；连上就换，换好后再断再连不写也不报", async () => {
  await bench.remoteWorker();
  await bench.core.setRemoteState("unreachable");
  await bench.begin();
  for (let i = 0; i < 5; i += 1) await bench.turn("unreachable", 7 * HOUR_MS);
  expect(bench.writes).toEqual([]);
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x worker \(m2:t5\) .*offline.*reconnects/u)]);
  for (const state of ["connected", "unreachable", "connected"] as const) await bench.turn(state);
  expect(bench.writes).toEqual([`${REMOTE}:${WORKER_DIR}`]);
  expect(bench.reports()).toHaveLength(1);
  expect(bench.reports()[0]).toMatch(/^1x /u);
});

it("连着却不应答：自己隔一阵再试，只报一次，应答了就换好收工", async () => {
  await bench.lead();
  bench.answer = lost;
  await bench.begin();
  await vi.advanceTimersByTimeAsync(3 * HOUR_MS);
  expect(bench.writes.length).toBeGreaterThan(5);
  expect(bench.writes.length, "越试越稀").toBeLessThan(60);
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x lead-t1 \(m1:t1\)/u)]);
  bench.answer = ok;
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  const done = bench.writes.length;
  await bench.turn("connected", 9 * HOUR_MS);
  expect(bench.writes).toHaveLength(done);
  expect(bench.reports()).toHaveLength(1);
});

it("写不进去的定了就不再试、不再报，不耽误别的角色；报的话里没有路径", async () => {
  await bench.lead();
  await bench.remoteWorker();
  bench.answer = () => (bench.writes.at(-1)?.includes(LEAD_DIR) === true ? denied() : ok());
  await bench.begin();
  await bench.turn("unreachable");
  await bench.turn("connected", 9 * HOUR_MS);
  expect(bench.writes).toHaveLength(2);
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x lead-t1 \(m1:t1\) .*denied.*Restart/u)]);
  expect(JSON.stringify([bench.reports(), bench.warnings])).not.toContain("/tmp");
});

it("终端列不出来：照常起来，隔一阵再列，列到了就换；日志不带报错原文", async () => {
  await bench.lead();
  bench.listDown = true;
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.writes).toEqual([]);
  expect(bench.warnings.length).toBeGreaterThan(0);
  expect(bench.warnings.join("\n")).not.toContain("/tmp");
  bench.listDown = false;
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.writes).toEqual([`m1:${LEAD_DIR}`]);
});

it("花名册读不到：启动参数认得出的照换，认不出的先不下结论，读到了再换", async () => {
  await bench.lead();
  await bench.remoteWorker();
  const { value } = bench.core.readDoc(workGroupRosterDocName(GROUP));
  bench.core.writeDocDirect(workGroupRosterDocName(GROUP), { broken: true });
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.writes).toEqual([`m1:${LEAD_DIR}`]);
  expect(bench.warnings[0]).toContain("role_cli_refresh_roster_unreadable");
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x far-worker \(m2:t5\) .*records could not be read/u)]);
  bench.core.writeDocDirect(workGroupRosterDocName(GROUP), value);
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.writes).toEqual([`m1:${LEAD_DIR}`, `${REMOTE}:${WORKER_DIR}`]);
});

it("后台起来以后才起的角色不碰", async () => {
  await bench.lead();
  await bench.begin();
  await vi.advanceTimersByTimeAsync(1_000);
  await bench.lead("t2", "/tmp/orca-role.Later00001");
  await bench.role(`${REMOTE}/t9`, { group: GROUP, "orca.role": "worker" }, ["agy", "--add-dir", "/tmp/orca-role.Later00002"]);
  await bench.turn("unreachable");
  await bench.turn("connected");
  expect(bench.writes).toEqual([`m1:${LEAD_DIR}`]);
});

it("启动参数里没有目录的负责人，从它的进程认出来再换", async () => {
  await bench.role("t1", { group: GROUP, "orca.role": "lead" }, ["codex"]);
  bench.credentials.add("m1:t1");
  bench.processDir = LEAD_DIR;
  await bench.begin();
  expect(bench.writes).toEqual([`m1:${LEAD_DIR}`]);
  expect(bench.reports()).toEqual([]);
});

it.each([["超时", { timedOut: true }], ["没有退出码", { code: null }]])("去进程里认目录时%s：当没应答留着再试，不定成认不出", async (kind, output) => {
  await bench.role("t1", { group: GROUP, "orca.role": "lead" }, ["codex"]);
  bench.credentials.add("m1:t1");
  bench.processDir = LEAD_DIR;
  bench.processAnswer = () => Promise.resolve(fakeHcExecResult(output));
  await bench.begin();
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x lead \(m1:t1\) may still have .*not answering/u)]);
  bench.processAnswer = null;
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.writes, kind).toEqual([`m1:${LEAD_DIR}`]);
  expect(bench.reports()).toHaveLength(1);
});

it("设备连回来却没推重连快照：到点自己看一眼照样换上，只换一次、只报一次", async () => {
  await bench.remoteWorker();
  await bench.core.setRemoteState("unreachable");
  await bench.begin();
  await vi.advanceTimersByTimeAsync(3 * HOUR_MS);
  await bench.core.setRemoteState("connected");
  await vi.advanceTimersByTimeAsync(300_000);
  expect(bench.writes).toEqual([`${REMOTE}:${WORKER_DIR}`]);
  await vi.advanceTimersByTimeAsync(9 * HOUR_MS);
  expect(bench.writes).toHaveLength(1);
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x worker \(m2:t5\) may still have/u)]);
});

it("一台设备第一次不应答，这一轮就不再问它别的角色；老卡住的那个排到后面，别人轮得到", async () => {
  const dirs = [LEAD_DIR, "/tmp/orca-role.Lead000002", "/tmp/orca-role.Lead000003"] as const;
  for (const [i, dir] of dirs.entries()) await bench.lead(`t${String(i + 1)}`, dir);
  bench.answer = () => (bench.writes.at(-1)?.includes(LEAD_DIR) === true ? lost() : ok());
  await bench.begin();
  expect(bench.writes).toEqual([`m1:${LEAD_DIR}`]);
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x lead-t1 \(m1:t1\), lead-t2 \(m1:t2\), lead-t3 \(m1:t3\) may still have/u)]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(bench.writes.slice(1)).toEqual([`m1:${dirs[1]}`, `m1:${dirs[2]}`, `m1:${LEAD_DIR}`]);
});

it("旁活手里有 orca 的也换，没有的不报；从看板起的工人、基座终端不碰也不报", async () => {
  const sides = ["/tmp/orca-side-side-0123456789ab", "/tmp/orca-side-side-ba9876543210"] as const;
  for (const [i, dir] of sides.entries()) await bench.role(`t${String(i + 1)}`, { group: "side", "orca.side": "1", "orca.role": "researcher" }, ["claude", "--settings", `${dir}/role-settings.json`]);
  await bench.role("t3", { "orca.managed": "1", "orca.role": "worker" }, ["claude"]);
  await bench.role("t4", { "orca.role": "base" }, ["sh"]);
  bench.answer = () => Promise.resolve(fakeHcExecResult({ code: bench.writes.at(-1)?.includes(sides[1]) === true ? 10 : 0 }));
  await bench.begin();
  expect(bench.writes).toEqual(sides.map((dir) => `m1:${dir}`));
  expect(bench.reports()).toEqual([]);
});

it("换的当口角色正好收掉：不算没换成", async () => {
  await bench.lead();
  bench.answer = async () => {
    await bench.core.finish("t1");
    return fakeHcExecResult({ code: 10 });
  };
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.writes).toHaveLength(1);
  expect(bench.reports()).toEqual([]);
});

it("后台停了就不再试", async () => {
  await bench.lead();
  bench.answer = lost;
  await bench.begin();
  bench.service.close();
  const before = bench.writes.length;
  await bench.turn("connected", 9 * HOUR_MS);
  expect(bench.writes).toHaveLength(before);
});

/** 别的工具起的终端：标签照产品的写法贴，产品没给过它角色目录，也没记过它。 */
async function strangers(): Promise<void> {
  await bench.role("t1", { group: GROUP, "orca.role": "worker", "orca.name": "theirs-worker" }, ["codex"]);
  await bench.role("t2", { "orca.managed": "1", "orca.role": "dispatcher", "orca.dispatch": "d1", "orca.name": "theirs-dispatcher" }, ["codex"]);
  await bench.role(`${REMOTE}/t5`, { group: GROUP, "orca.role": "worker", "orca.name": "theirs-far" }, ["codex"]);
}

it.each([["认不出目录", null], ["设备不应答", lost]] as const)("不是产品起的终端%s：不进「最近出错」", async (_case, processAnswer) => {
  await strangers();
  const { terminals } = await bench.core.client.listTerminals(true);
  for (const terminal of terminals) Object.assign(terminal, { pid: 4242 });
  bench.processAnswer = processAnswer;
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  await bench.turn("unreachable");
  await bench.turn("connected");
  expect(bench.reports()).toEqual([]);
  expect(bench.writes).toEqual([]);
});

it("产品起的、目录找不到：凭证或花名册里记着负责人，任一样都照旧报，几个合成一条", async () => {
  // 调度只在凭证里记着；换过号的负责人只在花名册里记着。
  await bench.role("t1", { "orca.role": "dispatcher", "orca.dispatch": "d1", "orca.name": "ours-dispatcher" }, ["codex"]);
  bench.credentials.add("m1:t1");
  await bench.role("t2", { group: GROUP, "orca.role": "lead", "orca.name": "ours-lead" }, ["codex"]);
  bench.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP] });
  bench.core.writeDocDirect(workGroupRosterDocName(GROUP), {
    groupId: GROUP, projectId: "local:m1:0123456789abcdef", issueNumber: 7, leadTerminalId: "m1:t2", configVersion: "a".repeat(64), createdAt: START.toISOString(), members: [],
  });
  await bench.role("t3", { group: GROUP, "orca.role": "worker", "orca.name": "theirs-worker" }, ["codex"]);
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x ours-dispatcher \(m1:t1\), ours-lead \(m1:t2\) may still have .*could not be identified/u)]);
});

it("花名册读不到、分不清是不是产品起的：先报记录读不到；读到了确认不是，不再报别的", async () => {
  await bench.role("t1", { group: GROUP, "orca.role": "worker", "orca.name": "unsure" }, ["codex"]);
  bench.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP] });
  bench.core.writeDocDirect(workGroupRosterDocName(GROUP), { broken: true });
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x unsure \(m1:t1\) .*records could not be read/u)]);
  bench.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [] });
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.reports()).toHaveLength(1);
});

it.each([
  ["名字放不下就只列编号", 6, /m1:t101, m1:t102, m1:t103, m1:t104, m1:t105, m1:t106 may still have/u],
  ["编号也放不下就写还有几个，全部记进日志", 30, /^1x m1:t101, m1:t102, .*, \+\d+ may still have/u],
])("一次好几个没换成、超过 200 个字符：%s", async (_case, count, expected) => {
  const ids = Array.from({ length: count }, (_, i) => `t${String(101 + i)}`);
  for (const id of ids) {
    bench.credentials.add(`m1:${id}`);
    await bench.role(id, { group: GROUP, "orca.role": "worker", "orca.name": `a-rather-long-role-name-${id}` }, ["codex"]);
  }
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  const [line = "", ...others] = bench.reports();
  expect(others).toEqual([]);
  expect(line).toMatch(expected);
  expect(line, "怎么办没被截掉").toMatch(/Restart this role\.$/u);
  const listed = line.match(/m1:t\d+/gu) ?? [];
  expect(listed.length + Number(/\+(\d+) may/u.exec(line)?.[1] ?? 0)).toBe(count);
  for (const id of ids) expect(bench.warnings.join("\n")).toContain(`m1:${id}`);
});
