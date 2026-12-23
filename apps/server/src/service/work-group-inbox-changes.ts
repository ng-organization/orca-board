import type { ProjectId } from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { BoardEventBus } from "./event-bus.ts";

/** Which inbox changed, never what is in it. `groupId` is `dispatch` for the dispatch inbox. */
interface InboxChange {
  readonly projectId: ProjectId | null;
  readonly groupId: string;
}

interface InboxPush {
  readonly eventBus: Pick<BoardEventBus, "publishInboxChanged">;
  readonly logger: Pick<ServerLogger, "warn">;
}

const pushesByClient = new WeakMap<HerdrClientPort, Set<InboxPush>>();

/** Tells the board that an inbox was written. The write has already happened, so a failure is only logged. */
export function pushInboxChanged({ eventBus, logger }: InboxPush, { projectId, groupId }: InboxChange): void {
  try {
    eventBus.publishInboxChanged(projectId, groupId);
  } catch (err: unknown) {
    logger.warn("work_group_inbox_push_failed", { groupId, errorName: err instanceof Error ? err.name : typeof err });
  }
}

/**
 * Sends every change reported with `notifyInboxChanged` for this backend to the board, until `closeSignal`. Reports,
 * labels and disbanding all change inboxes; they share the herdr port, so the board is tied to that once.
 */
export function connectInboxPush(
  { herdrClient, eventBus, logger }: Partial<Pick<InboxPush, "eventBus">> & Pick<InboxPush, "logger"> & { readonly herdrClient: HerdrClientPort },
  closeSignal: AbortSignal,
): void {
  if (eventBus === undefined) return;
  const push: InboxPush = { eventBus, logger };
  const pushes = pushesByClient.get(herdrClient) ?? new Set<InboxPush>();
  pushesByClient.set(herdrClient, pushes.add(push));
  closeSignal.addEventListener("abort", () => { pushes.delete(push); }, { once: true });
}

export function notifyInboxChanged(herdrClient: HerdrClientPort, change: InboxChange): void {
  for (const push of pushesByClient.get(herdrClient) ?? []) pushInboxChanged(push, change);
}
