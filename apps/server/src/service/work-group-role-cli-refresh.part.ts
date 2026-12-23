import { AgentIdSchema, LOCAL_MACHINE_CODE, RECENT_ERROR_SUMMARY_MAX_LENGTH, type RecentErrorReason } from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { RecentErrorsService } from "./recent-errors-service.ts";
import { defineServicePart } from "./service-parts.ts";
import { readAllWorkGroupRosters } from "./work-group-orphan-cleanup.ts";
import { replaceRoleCli, roleDirFromProcess, type ReplaceOutcome } from "./work-group-role-cli-device.ts";
import { listRoleCliHolders, type RoleCliHolder, type RoleCliHolderDeps, type RoleCliHolders } from "./work-group-role-cli-holders.ts";
import { buildStrictMachineLookupFromViews, resolveTerminalRef } from "./work-group-terminal-address.ts";
import { buildThinOrcaCliScript } from "./work-group-thin-cli.ts";

declare module "./service-parts.ts" {
  interface ServicePartRegistry {
    readonly roleCliRefresh: RoleCliRefresh;
  }
}

const RETRY_INITIAL_MS = 5_000;
const RETRY_MAX_MS = 300_000;
const NAME_MAX_LENGTH = 40;

type Problem = Exclude<ReplaceOutcome, "current"> | "unreachable" | "unknown_dir" | "records_unreadable";
/** 没看到它手里那份，不能断定还是旧的。 */
const UNSEEN: ReadonlySet<Problem> = new Set(["unreachable", "unknown_dir", "records_unreadable"]);
/** 什么时候自己再看：`soon` 从 5 秒起越隔越久；`later` 只剩不在线的，按最长间隔看一眼，免得漏了重连快照。 */
type NextLook = "soon" | "later" | "none";

/** 原因码给页面从词典取字，几种情形怎么办一样的归一个码；英文那句进日志和 `summary`，总共 200 个字符还要列出是哪几个，写短些。 */
const PROBLEMS: Readonly<Record<Problem, { readonly code: RecentErrorReason["code"]; readonly text: string }>> = {
  unreachable: { code: "role_cli_unreachable", text: "its device is offline or not answering. It is replaced automatically when the device reconnects." },
  records_unreadable: { code: "role_cli_records_unreadable", text: "work group records could not be read. It is retried automatically." },
  unknown_dir: { code: "role_cli_launch_files_missing", text: "its role directory could not be identified. Restart this role." },
  missing: { code: "role_cli_launch_files_missing", text: "its role directory or the command in it is gone. Restart this role." },
  not_role_dir: { code: "role_cli_launch_files_missing", text: "the recorded directory is not a role directory of this product. Restart this role." },
  denied: { code: "role_cli_write_failed", text: "writing to its role directory was denied (permission). Restart this role." },
  disk_full: { code: "role_cli_disk_full", text: "its device has no free disk space to write to. Free some space, then restart the backend." },
  write_failed: { code: "role_cli_write_failed", text: "writing to its role directory failed. Restart this role." },
};

interface Tracked {
  settled: boolean;
  /** 问了没应答的次数。 */
  misses: number;
  readonly reported: Set<Problem>;
}

interface Failed {
  readonly holder: RoleCliHolder;
  readonly problem: Problem;
}

interface Looked {
  readonly next: NextLook;
  readonly failed: readonly Failed[];
}

/** 看板这一栏里的一句。名字放不下就只列编号，编号也放不下就在末尾写还有几个。 */
function reportLine(problem: Problem, holders: readonly RoleCliHolder[]): string {
  const tail = ` ${UNSEEN.has(problem) ? "may still have" : "still has"} the old orca command: ${PROBLEMS[problem].text}`;
  const room = RECENT_ERROR_SUMMARY_MAX_LENGTH - tail.length;
  const named = holders.map((holder) => `${holder.name.slice(0, NAME_MAX_LENGTH)} (${holder.id})`).join(", ");
  if (holders.length === 1 || named.length <= room) return `${named}${tail}`;
  const ids = (shown: number): string => {
    const rest = holders.length - shown;
    return [...holders.slice(0, shown).map((holder) => holder.id), ...(rest > 0 ? [`+${String(rest)}`] : [])].join(", ");
  };
  let shown = holders.length;
  while (shown > 1 && ids(shown).length > room) shown -= 1;
  return `${ids(shown)}${tail}`;
}

/** `listRoleCliHolders` 给没名字也没角色标签的终端填的占位。 */
const UNNAMED = "role";

/** 页面上显示的名字；认不出、分不开的用编号。 */
function reasonNames(holders: readonly RoleCliHolder[]): string[] {
  const shared = (name: string): boolean => holders.filter((holder) => holder.name === name).length > 1;
  return holders.map(({ id, name }) => (name === UNNAMED || name.trim() === "" ? id : shared(name) ? `${name} ${id}` : name));
}

interface RefreshDeps extends RoleCliHolderDeps {
  readonly store: Pick<StoragePort, "ensureMachineCode" | "hasValidCredentialForAgent">;
  readonly boardService: Pick<BoardService, "listMachineStates" | "onAgentLifecycleChange">;
  readonly logger: Pick<ServerLogger, "debug" | "warn">;
  readonly recentErrorsService: Pick<RecentErrorsService, "recordUnexpectedError">;
}

/**
 * 后台起来以后，把正在跑的角色手里的 `orca` 换成这一版（ADR 0010「版本」）。
 *
 * 只管后台起来那一刻已经在跑的角色：每台设备第一次连上时点一次名，之后新起的本来就是这一版。
 * 换好的、定了换不成的不再碰；连不上的等设备连上再换：看板推重连快照时换，没推的按最长间隔自己看一眼。同一个角色同一个原因只报一次。
 * 一轮里原因相同的合成一条。别的工具照产品的写法贴了角色标签的终端不报，见 `dropStrangers`。
 */
export class RoleCliRefresh {
  private readonly deps: RefreshDeps;
  private readonly script = buildThinOrcaCliScript();
  private readonly tracked = new Map<string, Tracked>();
  private readonly countedMachines = new Set<string>();
  private startedMs = 0;
  private running = false;
  private again = false;
  private closed = false;
  private retryMs = RETRY_INITIAL_MS;
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(deps: RefreshDeps) {
    this.deps = deps;
  }

  /** 不等换完：换得慢、换不成都不拖后台起来。 */
  start(): void {
    this.startedMs = this.deps.now().getTime();
    this.unsubscribe = this.deps.boardService.onAgentLifecycleChange((event) => {
      if (event.kind === "snapshot_reconciled") this.trigger();
    });
    this.trigger();
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    if (this.timer !== null) clearTimeout(this.timer);
  }

  private trigger(): void {
    if (this.closed) return;
    this.again = true;
    if (this.running) return;
    this.run().catch((err: unknown) => { this.log("warn", "role_cli_refresh_failed", err); });
  }

  private async run(): Promise<void> {
    this.running = true;
    let next: NextLook = "none";
    while (this.again && !this.isClosed()) {
      this.again = false;
      try {
        next = await this.pass();
      } catch (err: unknown) {
        next = "soon";
        this.log("warn", "role_cli_refresh_list_failed", err);
      }
    }
    this.running = false;
    this.scheduleNext(next);
  }

  private scheduleNext(next: NextLook): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.closed || next === "none") return;
    this.timer = setTimeout(() => { this.trigger(); }, next === "soon" ? this.retryMs : RETRY_MAX_MS);
    this.timer.unref();
    this.retryMs = next === "soon" ? Math.min(this.retryMs * 2, RETRY_MAX_MS) : RETRY_INITIAL_MS;
  }

  private async pass(): Promise<NextLook> {
    const found = await listRoleCliHolders(this.deps);
    for (const failure of found.rosterFailures) this.log("warn", "role_cli_refresh_roster_unreadable", failure);
    const rostersComplete = found.rosterFailures.length === 0;
    const pending = this.takeRollCall(found);
    const byMachine = Map.groupBy(pending, (holder) => holder.machineCode);
    const looked = await Promise.all([...byMachine.values()].map((holders) => this.refreshMachine(holders, rostersComplete)));
    await this.report(looked.flatMap((machine) => machine.failed), rostersComplete);
    const looks = looked.map((machine) => machine.next);
    if (!rostersComplete || looks.includes("soon")) return "soon";
    return looks.includes("later") ? "later" : "none";
  }

  /** 记下这一轮新见到的老角色，返回还没定下来的。 */
  private takeRollCall(found: RoleCliHolders): readonly RoleCliHolder[] {
    for (const holder of found.holders) {
      const startedLater = holder.machineCode === LOCAL_MACHINE_CODE && holder.createdMs !== null && holder.createdMs > this.startedMs;
      if (this.tracked.has(holder.id) || this.countedMachines.has(holder.machineCode) || startedLater) continue;
      this.tracked.set(holder.id, { settled: false, misses: 0, reported: new Set() });
    }
    for (const machineCode of found.connectedMachines) this.countedMachines.add(machineCode);
    // 上次没应答的排到后面：老是它先卡住的话，同一台的别人就一直轮不到。
    const misses = (holder: RoleCliHolder): number => this.tracked.get(holder.id)?.misses ?? 0;
    return found.holders.filter((holder) => this.tracked.get(holder.id)?.settled === false).sort((a, b) => misses(a) - misses(b));
  }

  /** 一台设备有一次不应答，这一轮就不再问它剩下的角色，免得一个个等到超时。 */
  private async refreshMachine(holders: readonly RoleCliHolder[], rostersComplete: boolean): Promise<Looked> {
    let next: NextLook = "none";
    let silent = false;
    const failed: Failed[] = [];
    for (const holder of holders) {
      const outcome: Problem | "current" = holder.online && !silent ? await this.refreshOne(holder, rostersComplete) : "unreachable";
      if (this.isClosed()) return { next: "none", failed: [] };
      if (outcome === "unreachable" || outcome === "records_unreadable") next = holder.online ? "soon" : "later";
      else this.settle(holder);
      silent ||= outcome === "unreachable";
      if (outcome !== "current") failed.push({ holder, problem: outcome });
    }
    return { next, failed };
  }

  private async refreshOne(holder: RoleCliHolder, rostersComplete: boolean): Promise<Problem | "current"> {
    const { herdrClient } = this.deps;
    if (this.closed) return "unreachable";
    try {
      const dir = holder.dir ?? (holder.pid !== null ? await roleDirFromProcess(herdrClient, holder.machine, holder.pid) : null);
      if (dir === null) return rostersComplete ? "unknown_dir" : "records_unreadable";
      return await replaceRoleCli(herdrClient, holder.machine, dir, this.script);
    } catch (err: unknown) {
      this.log("debug", "role_cli_refresh_no_answer", err);
      const entry = this.tracked.get(holder.id);
      if (entry !== undefined) entry.misses += 1;
      return "unreachable";
    }
  }

  private settle(holder: RoleCliHolder): void {
    const entry = this.tracked.get(holder.id);
    if (entry !== undefined) entry.settled = true;
  }

  private async report(failed: readonly Failed[], rostersComplete: boolean): Promise<void> {
    const fresh = failed.filter(({ holder, problem }) => {
      const reported = this.tracked.get(holder.id)?.reported;
      const nothingToReplace = holder.side && (problem === "missing" || problem === "unknown_dir");
      return reported !== undefined && !reported.has(problem) && !nothingToReplace;
    });
    if (fresh.length === 0) return;
    const due = await this.dropFinished(await this.dropStrangers(fresh, rostersComplete));
    if (this.isClosed()) return;
    for (const [code, same] of Map.groupBy(due, (item) => PROBLEMS[item.problem].code)) {
      const holders = same.map((item) => item.holder);
      for (const { holder, problem } of same) this.markReported(holder, problem);
      // 看板那一句放不下时，是哪几个以这条日志为准。
      const problems = [...new Set(same.map((item) => item.problem))].join(" ");
      this.deps.logger.warn("role_cli_not_refreshed", { problem: problems, terminals: holders.map((holder) => holder.id).join(" ") });
      const [first] = same;
      if (first === undefined) continue;
      const reason = { code, names: reasonNames(holders), count: holders.length };
      this.deps.recentErrorsService.recordUnexpectedError({ step: "workGroups.refreshRoleCli", event: "role_cli_not_refreshed", error: reportLine(first.problem, holders), reason });
    }
  }

  private markReported(holder: RoleCliHolder, problem: Problem): void {
    this.tracked.get(holder.id)?.reported.add(problem);
  }

  /**
   * 去掉不是产品起的：它手里本来就没有产品给的 `orca`，没什么可换。
   * 产品起过的会留下记录：角色目录、还有效的凭证、花名册里的负责人（换号重起的只记在这里）。认得出目录或有任一样就照报。
   * 花名册读不全时分不清，照报：多报看得见、能去查，漏掉产品的角色就一直拿着旧命令没人知道。
   */
  private async dropStrangers(failed: readonly Failed[], rostersComplete: boolean): Promise<readonly Failed[]> {
    const noDir = ({ holder, problem }: Failed): boolean => holder.dir === null && (problem === "unknown_dir" || problem === "unreachable");
    if (!rostersComplete || !failed.some(noDir)) return failed;
    const [leads] = await Promise.allSettled([this.listLeadIds()]);
    if (leads.status === "rejected") {
      this.log("warn", "role_cli_refresh_roster_unreadable", leads.reason);
      return failed;
    }
    const nowIso = this.deps.now().toISOString();
    return failed.filter((item) => {
      const agentId = AgentIdSchema.safeParse(item.holder.id);
      const known = !noDir(item) || leads.value.has(item.holder.id) || (agentId.success && this.deps.store.hasValidCredentialForAgent(agentId.data, nowIso));
      if (!known) {
        this.markReported(item.holder, item.problem);
        this.deps.logger.debug("role_cli_refresh_not_ours", { terminal: item.holder.id });
      }
      return known;
    });
  }

  private async listLeadIds(): Promise<ReadonlySet<string>> {
    const { herdrClient, boardService, store, now } = this.deps;
    const [rosters, listed] = await Promise.all([readAllWorkGroupRosters(herdrClient), herdrClient.listTerminals(true)]);
    const ctx = buildStrictMachineLookupFromViews({ boardService, store, machines: listed.machines, nowIso: now().toISOString() });
    return new Set(rosters.map((roster) => resolveTerminalRef(roster.leadTerminalId, ctx).terminalId));
  }

  /** 换的当口角色正好收掉，目录跟着没了，这不算没换成。 */
  private async dropFinished(failed: readonly Failed[]): Promise<readonly Failed[]> {
    const mayHaveFinished = ({ holder, problem }: Failed): boolean => holder.online && problem !== "unreachable";
    if (!failed.some(mayHaveFinished)) return failed;
    const [listed] = await Promise.allSettled([listRoleCliHolders(this.deps)]);
    if (listed.status === "rejected") return failed;
    const running = new Set(listed.value.holders.map((holder) => holder.id));
    return failed.filter((item) => !mayHaveFinished(item) || running.has(item.holder.id));
  }

  /** 收尾是在等应答的空当里来的，等完要重新看。 */
  private isClosed(): boolean {
    return this.closed;
  }

  /** 报错原文可能带路径，只记种类。 */
  private log(level: "debug" | "warn", event: string, err: unknown): void {
    if (this.closed) return;
    this.deps.logger[level](event, { kind: extractHerdrRpcErrorKind(err) ?? (err instanceof Error ? err.name : "unknown") });
  }
}

export const part = defineServicePart({
  name: "roleCliRefresh",
  create: (deps) => {
    const service = new RoleCliRefresh(deps);
    return { service, start: () => { service.start(); }, close: () => { service.close(); } };
  },
});
