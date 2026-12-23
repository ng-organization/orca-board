// 换 `orca` 那一步的测试台：假核心上摆角色终端，设备怎么应答由测试定。
import { MachineCodeSchema, WORK_GROUPS_INDEX_DOC_NAME, workGroupRosterDocName } from "@orca-board/contract";
import { vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { AgentLifecycleListener } from "../service/board-service.ts";
import { createRecentErrorsService } from "../service/recent-errors-service.ts";
import { RoleCliRefresh } from "../service/work-group-role-cli-refresh.part.ts";
import { FakeWorkGroupCore, REMOTE, REMOTE_ID } from "./work-group-core-test-fixture.ts";

export const HOUR_MS = 3_600_000;
export const LEAD_DIR = "/tmp/orca-role.Lead000001";
export const WORKER_DIR = "/tmp/orca-role.Work000001";
export const GROUP = "wg-7-abcdef";
export const START = new Date("2026-12-23T12:00:00Z");

export type Answer = () => ReturnType<FakeWorkGroupCore["client"]["execOnMachine"]>;
export const ok: Answer = () => Promise.resolve(fakeHcExecResult());
export const denied: Answer = () => Promise.resolve(fakeHcExecResult({ code: 1, stderr: `mktemp: ${LEAD_DIR}: Permission denied` }));
export const lost: Answer = () => Promise.reject(new Error(`no answer about ${LEAD_DIR}`));

export class Bench {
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
