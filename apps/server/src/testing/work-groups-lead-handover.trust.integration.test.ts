// #1986 验收测试（预写，只新增本测试文件，不改产品代码、现有测试和现有夹具）：
// 在 git worktree 里换号重起负责人时，新账号再次弹出目录信任框：
// - 现在必红（2 条）：主控机、开发设备（box2）上三样核对全对时，换号重起应确认信任框一次、把接手说明送到新终端、名单切到新终端、旧负责人停下。
// - 守住（现在绿、改完还得绿）：框里问的目录不属于本次工作目录所属项目，以及起新组那条路本来就不会确认的其它框，
//   换号重起同样一个键都不按，按现有失败处理，旧负责人照常在岗。
import { homedir } from "node:os";
import {
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_SUMMARY,
  ProjectSummarySchema,
  RESOLVING_PROJECT_SUMMARY,
  WorkGroupRosterDocSchema,
  type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import {
  addDirectoryDialog,
  apiKeyDialog,
  trustDialog,
  type Dialog,
} from "./claude-startup-dialogs-test-fixture.ts";
import { LOCAL_CORE_ID, REMOTE, REMOTE_ID } from "./work-group-core-test-fixture.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { PROJECT_ID, boot, runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  FOREIGN_REPO,
  REMOTE_HOME,
  REPO,
  SECOND_CLONE,
  createTrustHarness,
  type TrustHarness,
} from "./work-groups-first-trust-test-fixture.ts";
import { directOk, startDirect } from "./work-groups-start-dispatch-1127-test-fixture.ts";
import { createFakeClock } from "./work-groups-supervisor-core-test-fixture.ts";
import {
  ALTERNATE_ACCOUNTS,
  LEAD_ACCOUNT,
  QUOTA_PROMPT,
  noticesOf,
  waitAll,
  type Notice,
} from "./work-groups-supervisor-test-fixture.ts";

afterEach(async () => {
  await runCleanups();
});

const CWD = "/srv/orca/worktrees/wk-handover-trust";
const FOREIGN_PROJECT_ID = `repo:${"f".repeat(16)}`;
const MAX_WAIT_ROUNDS = 12;
const TAKEOVER_HEADING = "# Lead Takeover Context";

const worktreeTrust = (
  directory: string,
  openedFrom: string,
  scope: "folder" | "repository" | "repository and home" = "repository",
): Dialog => trustDialog({ directory, openedFrom, scope });

type TargetMachine = typeof LOCAL_MACHINE_CODE | typeof REMOTE;

interface HandoverTrustRig {
  readonly h: TrustHarness;
  readonly groupId: string;
  readonly leadAddress: string;
  readonly exhaust: (address: string) => void;
  readonly waitForOutcome: () => Promise<Notice>;
  readonly rosterLead: () => string;
  readonly liveLeads: () => Promise<readonly string[]>;
  readonly isLive: (address: string) => Promise<boolean>;
  readonly sendsTo: (address: string) => readonly string[];
}

function claudeHandoverToml(machine: TargetMachine): string {
  const accounts = [LEAD_ACCOUNT, ...ALTERNATE_ACCOUNTS];
  const bindingsFor = (machineId: string): readonly string[] => accounts.flatMap((alias, index) => [
    "[[account_bindings]]",
    `machine_id = "${machineId}"`,
    `account_alias = "${alias}"`,
    'adapter = "cswap"',
    `account_ref = "${String(index + 1)}"`,
  ]);
  return [
    "[limits]",
    "stall_minutes = 20",
    "quota_relaunch_gap_minutes = 30",
    "supervisor_interval_seconds = 1",
    "[roles.lead]",
    'ai_program = "claude_code"',
    'model = "claude-sonnet-5-5"',
    'effort = "low"',
    'min_model_tier = "light"',
    ...(machine === REMOTE ? [`machine = "${REMOTE}"`] : []),
    `account_alias = "${LEAD_ACCOUNT}"`,
    ...bindingsFor(LOCAL_CORE_ID),
    ...bindingsFor(REMOTE_ID),
    "",
  ].join("\n");
}

function resolveProjectForTest(h: TrustHarness, cwd: string): ProjectSummary {
  if (h.dialogs.projectResolution === "other") return OTHER_PROJECT_SUMMARY;
  if (h.dialogs.projectResolution === "resolving") return RESOLVING_PROJECT_SUMMARY;
  const realCwd = h.dialogs.resolvePath(cwd);
  const realMain = h.dialogs.mainRepo === null ? "" : h.dialogs.resolvePath(h.dialogs.mainRepo);
  const isOwnClone = realCwd === REPO || realCwd.startsWith(`${REPO}/`)
    || realCwd === SECOND_CLONE || realCwd.startsWith(`${SECOND_CLONE}/`);
  const isForeign = realCwd === FOREIGN_REPO || realCwd.startsWith(`${FOREIGN_REPO}/`)
    || (!isOwnClone && realMain === FOREIGN_REPO);
  const id = isForeign ? FOREIGN_PROJECT_ID : PROJECT_ID;
  return ProjectSummarySchema.parse({ kind: "remote_repo", id, machineCode: null, name: isForeign ? "foreign" : "repo" });
}

async function bootHandoverTrust(options: {
  readonly machine: TargetMachine;
  readonly cwd?: string;
  readonly wrongMachineResolver?: boolean;
}): Promise<HandoverTrustRig> {
  const h = await createTrustHarness();
  const clock = createFakeClock();
  const exhausted = new Set<string>();
  const pushed: Promise<void>[] = [];
  const { client, dispatch } = h.spawn;
  const innerClient = { ...client };
  const innerDispatch = { ...dispatch };

  const patchTerminal = (t: HerdrTerminal): HerdrTerminal => (
    exhausted.has(t.address) && t.state === "live"
      ? { ...t, reported: true, status: { state: "blocked", app: "claude-code" }, status_ms: t.created_ms }
      : t
  );

  const ports = {
    client: {
      ...innerClient,
      listTerminals: async (all?: boolean) => {
        const listed = await innerClient.listTerminals(all);
        return { ...listed, terminals: listed.terminals.map(patchTerminal) };
      },
      readTerminalScreen: (params: { readonly terminal: string; readonly lines?: number }) => (
        exhausted.has(toAddress(params.terminal))
          ? Promise.resolve({ text: QUOTA_PROMPT, complete: true, how: "fake-tail", why: null })
          : (innerClient.readTerminalScreen?.(params) ?? Promise.resolve({ text: "", complete: true, how: "plain", why: null }))
      ),
    },
    dispatch: {
      ...innerDispatch,
      killTerminal: async (params: { readonly terminal: string }) => {
        const killed = await h.core.dispatch.killTerminal?.(params);
        if (killed === undefined) throw new Error("fake core has no terminal.kill");
        pushed.push(h.core.finish(params.terminal));
        return killed;
      },
      removeTerminal: (params: { readonly terminal: string }) => {
        h.core.removes.push(toAddress(params.terminal));
        pushed.push(h.core.remove(params.terminal));
        return Promise.resolve({ removed: toAddress(params.terminal) });
      },
    },
  };

  const projectResolver = {
    resolveProject: ({ cwd, machineCode, hcMachineName }: { readonly cwd: string; readonly machineCode: string; readonly hcMachineName: string | null }) => {
      if (options.wrongMachineResolver === true) return Promise.resolve(OTHER_PROJECT_SUMMARY);
      const sameMachineKind = (machineCode === LOCAL_MACHINE_CODE) === (hcMachineName === null);
      return Promise.resolve(sameMachineKind ? resolveProjectForTest(h, cwd) : OTHER_PROJECT_SUMMARY);
    },
    clearCache: () => undefined,
  };

  const { server } = await boot(h, claudeHandoverToml(options.machine), ports, { projectResolver, now: clock.now });

  // 第一任负责人启动时不弹框；等它上线后再注入新账号要面对的弹窗。
  h.dialogs.dialog = null;
  const cwd = options.cwd ?? CWD;
  const { groupId } = directOk(
    await startDirect(server, {
      name: "lead-trust",
      cwd,
      ...(options.machine === REMOTE ? { machine: REMOTE } : {}),
    }),
    "workGroups.start",
  );
  const firstLead = h.spawn.started().find((run) => run.params.labels?.["orca.name"] === "lead-trust");
  if (firstLead === undefined) throw new Error("initial lead was not started");
  const leadAddress = firstLead.address;

  const listAll = async (): Promise<readonly HerdrTerminal[]> => (await innerClient.listTerminals(true)).terminals;

  return {
    h,
    groupId,
    leadAddress,
    exhaust: (address) => { exhausted.add(toAddress(address)); },
    waitForOutcome: async () => {
      const seen: Notice[] = [];
      for (let round = 0; round < MAX_WAIT_ROUNDS; round += 1) {
        const output = await waitAll(server);
        const hit = [...noticesOf(output, "quota_relaunched"), ...noticesOf(output, "quota_relaunch_failed")][0];
        if (hit !== undefined) {
          await Promise.all(pushed);
          return hit;
        }
        seen.push(...output.notices);
      }
      throw new Error(`no quota relaunch outcome notice; seen: ${JSON.stringify(seen.map((n) => n.kind))}`);
    },
    rosterLead: () => toAddress(WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${groupId}`).value).leadTerminalId),
    liveLeads: async () => (await listAll())
      .filter((t) => t.state === "live" && t.labels["group"] === groupId && t.labels["orca.role"] === "lead")
      .map((t) => t.address),
    isLive: async (address) => (await listAll()).some((t) => t.address === toAddress(address) && t.state === "live"),
    sendsTo: (address) => h.core.sendsTo(address).map((send) => send.text),
  };
}

function newLeadAddressOf(rig: HandoverTrustRig): string {
  const runs = rig.h.spawn.started().filter((run) => run.params.labels?.["orca.role"] === "lead");
  const replacement = runs.at(1);
  if (replacement === undefined) throw new Error("replacement lead was not started");
  return replacement.address;
}

describe("#1986 换号重起负责人：worktree 信任框", () => {
  it.each([
    { label: "主控机（m1）", machine: LOCAL_MACHINE_CODE },
    { label: "开发设备（box2）", machine: REMOTE },
  ] as const)("必红：$label 上的负责人，worktree 目录三样核对全对时，过框一次并把接手说明送到新终端", async ({ machine }) => {
    const rig = await bootHandoverTrust({ machine });
    rig.h.dialogs.mainRepo = REPO;
    rig.h.dialogs.dialog = worktreeTrust(REPO, CWD);

    rig.exhaust(rig.leadAddress);
    const notice = await rig.waitForOutcome();

    expect(notice.kind, `换号应成功，实际：${notice.summary}`).toBe("quota_relaunched");
    const nextLead = newLeadAddressOf(rig);
    expect(rig.h.dialogs.consents, "只确认信任框一次").toEqual([nextLead]);
    expect(rig.h.dialogs.textsIntoDialog, "框未关闭前不发话").toEqual([]);
    const delivered = rig.sendsTo(nextLead);
    expect(delivered, "接手说明应送到新终端").toHaveLength(1);
    expect(delivered[0]).toContain(TAKEOVER_HEADING);
    expect(rig.rosterLead(), "名单应指向新负责人").toBe(toAddress(nextLead));
    expect(await rig.isLive(rig.leadAddress), "旧负责人应停下").toBe(false);
    expect(await rig.liveLeads(), "组里只剩新负责人").toEqual([nextLead]);
  });

  it("换号途中确认了整个仓库的信任：换号通知里写明信任的是整个仓库（决定第 123 条：做完告知）", async () => {
    const rig = await bootHandoverTrust({ machine: LOCAL_MACHINE_CODE });
    rig.h.dialogs.mainRepo = REPO;
    rig.h.dialogs.dialog = worktreeTrust(REPO, CWD);

    rig.exhaust(rig.leadAddress);
    const notice = await rig.waitForOutcome();

    expect(notice.kind).toBe("quota_relaunched");
    expect(rig.h.dialogs.consents, "这次确实确认过信任框").toHaveLength(1);
    expect(notice.summary, "换号通知要写明确认了信任框").toMatch(/trust/iu);
    expect(notice.summary, "要写明信任的是整个仓库").toMatch(/repository/iu);
  });

  const refusedCases: readonly {
    readonly name: string;
    readonly machine: TargetMachine;
    readonly cwd?: string;
    readonly wrongMachineResolver?: boolean;
    readonly setup: (h: TrustHarness) => void;
    readonly expectedReason: RegExp;
  }[] = [
    {
      name: "别的项目：Opened from 与 git 主仓库都对，但该仓库属别的项目",
      machine: LOCAL_MACHINE_CODE,
      setup: (h) => {
        h.dialogs.mainRepo = FOREIGN_REPO;
        h.dialogs.dialog = worktreeTrust(FOREIGN_REPO, CWD);
      },
      expectedReason: /trust/iu,
    },
    {
      name: "项目外的目录：第一行是另一个主仓库，不是 git 查出的实际主仓库",
      machine: LOCAL_MACHINE_CODE,
      setup: (h) => {
        h.dialogs.mainRepo = REPO;
        h.dialogs.dialog = worktreeTrust("/srv/orca/repos/outside-project", CWD);
      },
      expectedReason: /trust/iu,
    },
    {
      name: "另一台设备上同名路径：项目解析判定不是本机对应的项目",
      machine: REMOTE,
      wrongMachineResolver: true,
      setup: (h) => {
        h.dialogs.mainRepo = REPO;
        h.dialogs.dialog = worktreeTrust(REPO, CWD);
      },
      expectedReason: /trust/iu,
    },
    {
      name: "Opened from 与本次工作目录不一致",
      machine: LOCAL_MACHINE_CODE,
      setup: (h) => {
        h.dialogs.mainRepo = REPO;
        h.dialogs.dialog = worktreeTrust(REPO, `${CWD}-other`);
      },
      expectedReason: /trust/iu,
    },
    {
      name: "git 主仓库查不到（exec 失败）",
      machine: LOCAL_MACHINE_CODE,
      setup: (h) => {
        h.dialogs.mainRepo = null;
        h.dialogs.dialog = worktreeTrust(REPO, CWD);
      },
      expectedReason: /trust/iu,
    },
    {
      name: "项目解析结果是 other（认不出所属项目）",
      machine: LOCAL_MACHINE_CODE,
      setup: (h) => {
        h.dialogs.mainRepo = REPO;
        h.dialogs.projectResolution = "other";
        h.dialogs.dialog = worktreeTrust(REPO, CWD);
      },
      expectedReason: /trust/iu,
    },
    {
      name: "范围扩大到主目录（repository and home）",
      machine: LOCAL_MACHINE_CODE,
      setup: (h) => {
        h.dialogs.mainRepo = REPO;
        h.dialogs.dialog = worktreeTrust(REPO, CWD, "repository and home");
      },
      expectedReason: /trust/iu,
    },
    {
      name: "主仓库就是本机主目录",
      machine: LOCAL_MACHINE_CODE,
      setup: (h) => {
        const home = homedir();
        h.dialogs.mainRepo = home;
        h.dialogs.dialog = worktreeTrust(home, CWD);
      },
      expectedReason: /trust/iu,
    },
    {
      name: "远端主仓库就是远端主目录",
      machine: REMOTE,
      setup: (h) => {
        h.dialogs.mainRepo = REMOTE_HOME;
        h.dialogs.remoteHome = REMOTE_HOME;
        h.dialogs.dialog = worktreeTrust(REMOTE_HOME, CWD);
      },
      expectedReason: /trust/iu,
    },
    {
      name: "在子目录里起，屏上只写仓库根、没有 Opened from",
      machine: LOCAL_MACHINE_CODE,
      cwd: `${CWD}/apps/server`,
      setup: (h) => {
        h.dialogs.mainRepo = REPO;
        h.dialogs.dialog = trustDialog({ directory: CWD, scope: "repository" });
      },
      expectedReason: /trust/iu,
    },
    {
      name: "加目录的框（add directory）",
      machine: LOCAL_MACHINE_CODE,
      setup: (h) => {
        h.dialogs.dialog = addDirectoryDialog(CWD);
      },
      expectedReason: /add\w*[ -](?:a )?(?:new )?director|director\w*[ -]add/iu,
    },
    {
      name: "不认识的框（API key 提示框）",
      machine: LOCAL_MACHINE_CODE,
      setup: (h) => {
        h.dialogs.dialog = apiKeyDialog(["sk", "ant", "...789", "fakekey"].join("-"));
      },
      expectedReason: /unrecogni[sz]ed|unknown|not recogni[sz]e/iu,
    },
  ];

  it.each(refusedCases)("守住：$name → 一个键都不按，换号报失败，旧负责人仍在岗", async ({ machine, cwd, wrongMachineResolver, setup, expectedReason }) => {
    const rig = await bootHandoverTrust({
      machine,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(wrongMachineResolver !== undefined ? { wrongMachineResolver } : {}),
    });
    setup(rig.h);

    rig.exhaust(rig.leadAddress);
    const notice = await rig.waitForOutcome();

    expect(notice.kind, "不该确认的框必须拒绝换号").toBe("quota_relaunch_failed");
    expect(notice.summary).toMatch(expectedReason);
    expect(rig.h.dialogs.presses, "一个键都不按").toEqual([]);
    expect(rig.h.dialogs.consents, "不确认任何框").toEqual([]);
    expect(rig.rosterLead(), "名单仍指着旧负责人").toBe(toAddress(rig.leadAddress));
    expect(await rig.isLive(rig.leadAddress), "旧负责人仍在岗").toBe(true);
    expect(await rig.liveLeads(), "不留半截新负责人").toEqual([rig.leadAddress]);
  });
});
