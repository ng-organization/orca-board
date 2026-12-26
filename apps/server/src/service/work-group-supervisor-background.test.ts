// #1951 预写验收测试：负责人停着等后台命令时，看护不报 lead_stalled、额度满 100% 也不马上换号重起。
// 只从 WorkGroupSupervisor 对外入口（waitAll / patrol）打进去，纯内存假核心 + 假时钟。
import {
  DEFAULT_ORCHESTRATION_LIMITS,
  ProjectIdSchema,
  workGroupRosterDocName,
  type AccountBindingEntry,
  type AiProgramEntry,
  type ListQuotaOutput,
  type RoleEntry,
  type SupervisorNotice,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { describe, expect, it, onTestFinished } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrStatus, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { SpawnCore } from "../testing/work-group-spawn-core-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { SupervisorCore, createFakeClock } from "../testing/work-groups-supervisor-core-test-fixture.ts";
import type { BoardService } from "./board-service.ts";
import type { QuotaService } from "./quota-service.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { WorkGroupSupervisor } from "./work-group-supervisor.ts";

const PROJECT_A = ProjectIdSchema.parse("repo:0123456789abcdef");
const GROUP_A = "wg-1951-bgwait";
const LEAD_ADDR = "t1";
const LIAISON_ADDR = "t9";
const SHA = "a".repeat(64);
const STALL_MINUTES = DEFAULT_ORCHESTRATION_LIMITS.stallMinutes;
const BACKGROUND_WAIT_MINUTES = DEFAULT_ORCHESTRATION_LIMITS.backgroundWaitMinutes;

const AI_PROGRAMS: readonly AiProgramEntry[] = [
  { id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy", command: ["agy"], modelVendorRules: { gemini: "google" }, statusReporting: "osc7501" },
];

const ROLES: readonly RoleEntry[] = [
  {
    id: "liaison", layer: 1, displayName: "Liaison", summary: "Liaison", invocation: "cli", aiProgram: "agy",
    model: "gemini-helium-high", canSpawnChildren: false, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
  },
  {
    id: "lead", layer: 2, displayName: "Lead", summary: "Lead", invocation: "cli", aiProgram: "agy",
    model: "gemini-4-neon-high", canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
  },
];

const BINDINGS: readonly AccountBindingEntry[] = [
  { machineId: "m1", accountAlias: "acct-alpha", adapter: "custom", command: "acct-run", extraArgs: ["--account", "acct-alpha"] },
  { machineId: "m1", accountAlias: "acct-bravo", adapter: "custom", command: "acct-run", extraArgs: ["--account", "acct-bravo"] },
];

const STUB_BOARD: Pick<BoardService, "listMachineStates"> = { listMachineStates: () => [] };
const STUB_STORE: Pick<StoragePort, "ensureMachineCode"> = { ensureMachineCode: () => "m2" };

const BG_BUILD: HerdrStatus = { state: "working", app: "claude-code", title: "pnpm build" };
const DEV_SERVER: HerdrStatus = { state: "working", app: "claude-code", title: "pnpm dev" };

type TerminalRecords = HerdrTerminal["records"];

function makeRoster(leadTerminalId: string, createdAt: string): WorkGroupRosterDoc {
  return {
    groupId: GROUP_A,
    projectId: PROJECT_A,
    issueNumber: 1951,
    issueQueue: [1951],
    completedIssues: [],
    leadTerminalId,
    configVersion: SHA,
    createdAt,
    members: [],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
}

function makeQuotaOutput(usedPct: number, atIso: string): ListQuotaOutput {
  const measured = (pct: number) => ({ status: "measured" as const, usedPct: pct, resetsAt: null });
  return {
    fetchedAt: atIso,
    cacheTtlSeconds: 300,
    nextManualRefreshAt: null,
    providers: [{
      provider: "claude_code",
      status: "ok",
      unavailableReason: null,
      dataUpdatedAt: atIso,
      accounts: [{
        accountId: "41",
        slotNumber: 41,
        shortName: "acct-alpha",
        active: true,
        disabled: false,
        planLabel: "Max",
        fiveHour: measured(usedPct),
        sevenDay: measured(30),
        extraPools: [],
        status: "ok",
        unavailableReason: null,
        dataUpdatedAt: atIso,
        lastKnownAt: atIso,
        retryAt: null,
      }],
    }],
  };
}

interface Harness {
  readonly base: FakeWorkGroupCore;
  readonly core: SupervisorCore;
  readonly clock: ReturnType<typeof createFakeClock>;
  readonly supervisor: WorkGroupSupervisor;
  readonly stoppedTerminals: string[];
  readonly setRecords: (address: string, records: TerminalRecords) => void;
  readonly setQuotaPct: (pct: number) => void;
  readonly scanNotices: () => Promise<readonly SupervisorNotice[]>;
  readonly leadState: () => Promise<HerdrTerminal["state"] | undefined>;
}

async function createHarness(options: { readonly initialQuotaPct?: number } = {}): Promise<Harness> {
  const base = new FakeWorkGroupCore("/tmp/fake-supervisor-1951");
  const clock = createFakeClock();
  const core = new SupervisorCore(base, clock);
  const logger = createNoopLogger();
  const recordsByAddr = new Map<string, TerminalRecords>();
  const stoppedTerminals: string[] = [];
  let quotaPct = options.initialQuotaPct ?? 20;

  await base.addTerminal(LEAD_ADDR, { "orca.role": "lead", "orca.name": "lead-1951", "orca.account": "acct-alpha" });
  await base.addTerminal(LIAISON_ADDR, { "orca.role": "liaison" });
  base.writeDocDirect("owg-index", { groups: [GROUP_A] });
  base.writeDocDirect(workGroupRosterDocName(GROUP_A), makeRoster(`m1:${LEAD_ADDR}`, clock.now().toISOString()));

  const devices = new SpawnCore(base);
  const herdrClient: HerdrClientPort = {
    ...core.client,
    execOnMachine: (params: RemoteExecParams) => devices.client.execOnMachine(params),
    listTerminals: async (all) => {
      const listed = await core.client.listTerminals(all);
      return {
        ...listed,
        terminals: listed.terminals.map((term) => {
          if (!recordsByAddr.has(term.address)) return term;
          const records = recordsByAddr.get(term.address);
          if (records === undefined) {
            const copy = { ...term };
            delete copy.records;
            return copy;
          }
          return { ...term, records };
        }),
      };
    },
  };
  const innerKill = core.dispatch.killTerminal?.bind(core.dispatch);
  const herdrDispatch: HerdrDispatchPort = {
    ...core.dispatch,
    killTerminal: (params) => {
      stoppedTerminals.push(params.terminal);
      return innerKill?.(params) ?? Promise.reject(new Error("fake core has no killTerminal"));
    },
    writeFile: (params) => devices.dispatch.writeFile?.(params) ?? Promise.reject(new Error("fake devices have no file.write")),
  };
  const board = createMemoryBoard(herdrClient, logger);
  const quotaService: QuotaService = {
    listQuota: () => Promise.resolve(makeQuotaOutput(quotaPct, clock.now().toISOString())),
    resolveAgentQuotaAccount: () => null,
    dispose: () => undefined,
  };
  const supervisor = new WorkGroupSupervisor({
    herdrClient,
    herdrDispatch,
    boardService: STUB_BOARD,
    store: STUB_STORE,
    authService: board.authService,
    getApiBaseUrl: () => "local-api",
    cleanupTracker: new WorkGroupCleanupTracker({ herdrClient, authService: board.authService, logger }),
    roles: ROLES,
    aiPrograms: AI_PROGRAMS,
    accountBindings: BINDINGS,
    quotaService,
    enablePeriodicPatrol: false,
    limits: { ...DEFAULT_ORCHESTRATION_LIMITS, quotaRelaunchGapMinutes: 30 },
    getLocalCoreId: () => "hub-core-id",
    logger,
    now: clock.now,
  });

  onTestFinished(async () => {
    supervisor.close();
    await board.close();
  });

  const scanNotices = async (): Promise<readonly SupervisorNotice[]> => {
    const out = await supervisor.waitAll({
      timeoutSeconds: 0.05,
      includeMainAhead: false,
      requestedGroupIds: undefined,
      resolvePermittedGroupIds: () => null,
    });
    return out.notices;
  };

  const leadState = async (): Promise<HerdrTerminal["state"] | undefined> => {
    const listed = await herdrClient.listTerminals(true);
    return listed.terminals.find((t) => t.address === LEAD_ADDR)?.state;
  };

  return {
    base,
    core,
    clock,
    supervisor,
    stoppedTerminals,
    setRecords: (address, records) => {
      recordsByAddr.set(address, records);
    },
    setQuotaPct: (pct) => {
      quotaPct = pct;
    },
    scanNotices,
    leadState,
  };
}

describe("#1951 停着等后台命令的负责人", () => {
  it("1. 负责人停在 done 且终端上有算在等的后台命令 → 不报 lead_stalled", async () => {
    const h = await createHarness();
    // 前提：负责人刚停下（done），终端 records 里有一条仍在 working 的后台构建命令，静止时间超过 stallMinutes 但未到后台上限。
    h.setRecords(LEAD_ADDR, { build: BG_BUILD });
    await h.core.setStatus(LEAD_ADDR, "done");
    h.clock.advanceMinutes(STALL_MINUTES + 1);

    const notices = await h.scanNotices();
    expect(notices.filter((n) => n.kind === "lead_stalled")).toEqual([]);
  });

  it("2. 负责人停在 done 等后台、额度读数 100% → 这一轮不换号重起（终端没被停、没起新的）", async () => {
    const h = await createHarness({ initialQuotaPct: 100 });
    // 前提：额度 5h 窗口实测 100%，负责人停在 done，终端 records 里有仍在 working 的后台命令。
    h.setRecords(LEAD_ADDR, { build: BG_BUILD });
    await h.core.setStatus(LEAD_ADDR, "done");

    const notices = await h.scanNotices();
    expect(notices.filter((n) => n.kind === "quota_relaunched")).toEqual([]);
    expect(h.core.runs).toHaveLength(0);
    expect(h.stoppedTerminals).not.toContain(LEAD_ADDR);
    expect(await h.leadState()).toBe("live");
  });

  it("3a. 后台跑完后停顿超过 stallMinutes → 照常报 lead_stalled，且只报一次", async () => {
    const h = await createHarness();
    // 前提：先有后台命令在跑，随后后台跑完（records 清空），负责人再次停在 done 并超过 stallMinutes。
    h.setRecords(LEAD_ADDR, { build: BG_BUILD });
    await h.core.setStatus(LEAD_ADDR, "done");
    h.setRecords(LEAD_ADDR, {});
    await h.core.setStatus(LEAD_ADDR, "done");
    h.clock.advanceMinutes(STALL_MINUTES + 1);

    const first = await h.scanNotices();
    expect(first.filter((n) => n.kind === "lead_stalled")).toHaveLength(1);
    h.clock.advanceMinutes(STALL_MINUTES + 1);
    const second = await h.scanNotices();
    expect(second.filter((n) => n.kind === "lead_stalled")).toEqual([]);
  });

  it("3b. 后台跑完且额度 100% → 照常换号重起，且只重起一次", async () => {
    const h = await createHarness({ initialQuotaPct: 100 });
    // 前提：先挂着后台命令，随后后台跑完（records 清空），额度仍为 100%。
    h.setRecords(LEAD_ADDR, { build: BG_BUILD });
    await h.core.setStatus(LEAD_ADDR, "done");
    h.setRecords(LEAD_ADDR, {});
    await h.core.setStatus(LEAD_ADDR, "done");

    const first = await h.scanNotices();
    expect(first.filter((n) => n.kind === "quota_relaunched")).toHaveLength(1);
    expect(h.core.runs).toHaveLength(1);

    h.clock.advanceMinutes(5);
    const second = await h.scanNotices();
    expect(second.filter((n) => n.kind === "quota_relaunched")).toEqual([]);
    expect(h.core.runs).toHaveLength(1);
  });

  it("4. 超过 backgroundWaitMinutes 上限后台仍在跑 → 照旧报 lead_stalled 和换号重起", async () => {
    const h = await createHarness({ initialQuotaPct: 100 });
    // 前提：后台命令仍在 working，但静止时长超过 DEFAULT_ORCHESTRATION_LIMITS.backgroundWaitMinutes（决定第 141 条）。
    h.setRecords(LEAD_ADDR, { build: BG_BUILD });
    await h.core.setStatus(LEAD_ADDR, "done");
    h.clock.advanceMinutes(BACKGROUND_WAIT_MINUTES + 1);

    const notices = await h.scanNotices();
    expect(notices.filter((n) => n.kind === "quota_relaunched")).toHaveLength(1);
    expect(h.core.runs).toHaveLength(1);

    const stallOnly = await createHarness({ initialQuotaPct: 20 });
    stallOnly.setRecords(LEAD_ADDR, { build: BG_BUILD });
    await stallOnly.core.setStatus(LEAD_ADDR, "done");
    stallOnly.clock.advanceMinutes(BACKGROUND_WAIT_MINUTES + 1);

    const stallNotices = await stallOnly.scanNotices();
    expect(stallNotices.filter((n) => n.kind === "lead_stalled")).toHaveLength(1);
  });

  it("5. 常驻不停的命令（按 #1378 的 done → working → done 同记录判为不算在等）→ 照常报 lead_stalled 和换号重起", async () => {
    const stallH = await createHarness({ initialQuotaPct: 20 });
    // 前提：按 BackgroundWaitTracker 规则走完一次基线（done 带 dev → working 带 dev → done 仍带同一 dev），此时不算在等。
    stallH.setRecords(LEAD_ADDR, { dev: DEV_SERVER });
    await stallH.core.setStatus(LEAD_ADDR, "done");
    await stallH.supervisor.patrol({ includeMainAhead: false });
    await stallH.core.setStatus(LEAD_ADDR, "working");
    await stallH.supervisor.patrol({ includeMainAhead: false });
    await stallH.core.setStatus(LEAD_ADDR, "done");
    await stallH.supervisor.patrol({ includeMainAhead: false });
    stallH.clock.advanceMinutes(STALL_MINUTES + 1);

    const stallNotices = await stallH.scanNotices();
    expect(stallNotices.filter((n) => n.kind === "lead_stalled")).toHaveLength(1);

    const quotaH = await createHarness({ initialQuotaPct: 20 });
    quotaH.setRecords(LEAD_ADDR, { dev: DEV_SERVER });
    await quotaH.core.setStatus(LEAD_ADDR, "done");
    await quotaH.supervisor.patrol({ includeMainAhead: false });
    await quotaH.core.setStatus(LEAD_ADDR, "working");
    await quotaH.supervisor.patrol({ includeMainAhead: false });
    await quotaH.core.setStatus(LEAD_ADDR, "done");
    await quotaH.supervisor.patrol({ includeMainAhead: false });
    quotaH.setQuotaPct(100);

    const quotaNotices = await quotaH.scanNotices();
    expect(quotaNotices.filter((n) => n.kind === "quota_relaunched")).toHaveLength(1);
    expect(quotaH.core.runs).toHaveLength(1);
  });

  it("6. 查不到后台记录（终端没给 records）→ 照旧报 lead_stalled 和换号重起", async () => {
    // 当前 WorkGroupSupervisor 对外返回值与日志没有「没查到后台记录」字段，本条只核照旧处理。
    const stallH = await createHarness({ initialQuotaPct: 20 });
    stallH.setRecords(LEAD_ADDR, undefined);
    await stallH.core.setStatus(LEAD_ADDR, "done");
    stallH.clock.advanceMinutes(STALL_MINUTES + 1);

    const stallNotices = await stallH.scanNotices();
    expect(stallNotices.filter((n) => n.kind === "lead_stalled")).toHaveLength(1);

    const quotaH = await createHarness({ initialQuotaPct: 100 });
    quotaH.setRecords(LEAD_ADDR, undefined);
    await quotaH.core.setStatus(LEAD_ADDR, "done");

    const quotaNotices = await quotaH.scanNotices();
    expect(quotaNotices.filter((n) => n.kind === "quota_relaunched")).toHaveLength(1);
    expect(quotaH.core.runs).toHaveLength(1);
  });
});
