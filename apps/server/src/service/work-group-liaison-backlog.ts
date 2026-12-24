// 推给对接的这一路：当时没推成的上报留在内存里，对接上线后照原来的先后补推。
// 这份清单不落盘；后台重启后推没推过，只看收件箱里读没读。
import type { SupervisorNotice } from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { pushNoticesToLiveLiaisons, type SupervisorScanOutput } from "./work-group-supervisor-scan.ts";

interface LiaisonBacklogDeps {
  readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: ServerLogger;
}

export class LiaisonBacklog {
  /** 这个进程里推成过的，按去重编号记。 */
  readonly pushedKeys = new Set<string>();
  /** 还没推到对接的。 */
  private readonly unpushed = new Map<string, SupervisorNotice>();
  private readonly deps: LiaisonBacklogDeps;

  constructor(deps: LiaisonBacklogDeps) {
    this.deps = deps;
  }

  /** 别人已经收到的，不用再补。 */
  forget(notices: readonly SupervisorNotice[]): void {
    for (const notice of notices) this.unpushed.delete(notice.dedupeKey);
  }

  /** 把这一轮新来的和以前欠着的一起推，返回推成的。推不成的只有上报留到下一轮。 */
  async push(fresh: readonly SupervisorNotice[], scan: Pick<SupervisorScanOutput, "notices" | "heldKeys" | "terminals">): Promise<readonly SupervisorNotice[]> {
    for (const notice of fresh) this.unpushed.set(notice.dedupeKey, notice);
    // 收件箱里读过了、清掉了、占位换成了正式那句的，不再欠着。在等正式那句的这一轮不推，但还欠着。
    const held = new Set(scan.heldKeys);
    const unread = new Set([...held, ...scan.notices.map((notice) => notice.dedupeKey)]);
    for (const key of this.unpushed.keys()) if (!unread.has(key)) this.unpushed.delete(key);
    // 跨组也照先后推。
    const batch = [...this.unpushed.values()].filter((notice) => !held.has(notice.dedupeKey)).toSorted((left, right) => left.time.localeCompare(right.time));
    await pushNoticesToLiveLiaisons({
      notices: batch,
      terminals: scan.terminals,
      liaisonPushedKeys: this.pushedKeys,
      herdrDispatch: this.deps.herdrDispatch,
      logger: this.deps.logger,
    });
    const pushed = batch.filter((notice) => this.pushedKeys.has(notice.dedupeKey));
    this.forget(batch.filter((notice) => notice.kind !== "report" || this.pushedKeys.has(notice.dedupeKey)));
    return pushed;
  }
}
