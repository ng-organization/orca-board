import {
  LIAISON_ROLE_ID,
  type Identity,
  type ProjectId,
  type WorkGroupInboxEntry,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { isReportedByLead } from "./work-group-asks.ts";
import type { InboxView } from "./work-group-asks-read.ts";
import { resolveTerminalRef, sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

type Answerer = NonNullable<WorkGroupInboxEntry["answer"]>["by"];

export interface AnswerCaller {
  readonly identity: Identity;
  /** The agent the credential is bound to. What a command says about itself is never used. */
  readonly agentId: string | null;
}

/** The terminals as they are now. */
export interface TerminalsNow {
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
}

/** One `decide` entry and the inbox it is in. */
export interface AskInInbox {
  readonly inbox: InboxView;
  readonly entry: WorkGroupInboxEntry;
}

export type AnswerRecipient =
  | { readonly status: "found"; readonly address: string; readonly terminalId: string; readonly askerClosed: boolean; readonly viaLiaison: boolean }
  | { readonly status: "machine_offline" }
  | { readonly status: "nobody" };

function findLive({ terminals, machineCtx }: TerminalsNow, ref: string): HerdrTerminal | undefined {
  return terminals.find((terminal) => terminal.state === "live" && sameTerminalRef(terminal.address, ref, machineCtx));
}

/** The project an entry is about. In the dispatch inbox each entry names its own. */
export function projectOfAsk({ inbox, entry }: AskInInbox): ProjectId | null {
  return inbox.roster?.projectId ?? entry.ask?.projectId ?? null;
}

/** Whoever leads the group now stands in for the lead who asked; anybody else is the one that asked only by being it. */
function askerRef({ inbox, entry }: AskInInbox): string {
  return inbox.roster !== null && isReportedByLead(entry) ? inbox.roster.leadTerminalId : entry.from;
}

function isDispatcherOf(now: TerminalsNow, ref: string, projectId: ProjectId): boolean {
  const labels = findLive(now, ref)?.labels;
  return (labels?.["orca.dispatch"] ?? "").length > 0 && labels?.["orca.project"] === projectId;
}

/** Who the caller is to this entry, or `null` when they may not answer it. */
export function identifyAnswerer(now: TerminalsNow, caller: AnswerCaller, ask: AskInInbox, received: boolean): Answerer | null {
  const { identity } = caller;
  if (identity.kind === "owner") return { kind: "owner", terminalId: null };
  const terminalId = identity.kind === "standalone_agent" ? identity.agentId : caller.agentId;
  const { roster } = ask.inbox;
  const projectId = projectOfAsk(ask);
  if (terminalId !== null && sameTerminalRef(askerRef(ask), terminalId, now.machineCtx)) {
    return received ? { kind: "self", terminalId } : null;
  }
  if (identity.kind === "role" && identity.role === LIAISON_ROLE_ID) {
    return projectId === identity.projectId ? { kind: "coordinator", terminalId } : null;
  }
  if (roster === null || terminalId === null) return null;
  if (sameTerminalRef(roster.leadTerminalId, terminalId, now.machineCtx)) return { kind: "lead", terminalId };
  return identity.kind === "standalone_agent" && isDispatcherOf(now, terminalId, roster.projectId) ? { kind: "dispatcher", terminalId } : null;
}

/**
 * The live liaison of a project: the newest one while two are handing over. When the project is unknown it is only
 * the liaison if there is exactly one; nobody is guessed.
 * ADR 0034 的对接登记接上以后，这里换成问登记；认对接只有这一处。
 */
export function findLiaison({ terminals }: TerminalsNow, projectId: ProjectId | null): HerdrTerminal | null {
  const live = terminals.filter((terminal) => terminal.state === "live" && terminal.labels["orca.role"] === LIAISON_ROLE_ID);
  if (projectId === null) return live.length === 1 ? live[0] ?? null : null;
  const [newest] = live
    .filter((terminal) => terminal.labels["orca.project"] === projectId)
    .toSorted((left, right) => right.created_ms - left.created_ms);
  return newest ?? null;
}

/** The one that asked, else the current lead, else the liaison. A machine that cannot be reached does not mean its AI is gone. */
export function findRecipient(now: TerminalsNow, ask: AskInInbox): AnswerRecipient {
  const found = (terminal: HerdrTerminal, askerClosed: boolean, viaLiaison: boolean): AnswerRecipient => ({
    status: "found", address: terminal.address, terminalId: resolveTerminalRef(terminal.address, now.machineCtx).terminalId, askerClosed, viaLiaison,
  });
  const ref = askerRef(ask);
  const asker = findLive(now, ref);
  if (asker !== undefined) return found(asker, false, false);
  if (resolveTerminalRef(ref, now.machineCtx).isOffline) return { status: "machine_offline" };
  const { roster } = ask.inbox;
  const lead = roster === null ? undefined : findLive(now, roster.leadTerminalId);
  if (lead !== undefined) return found(lead, true, false);
  const liaison = findLiaison(now, projectOfAsk(ask));
  return liaison === null ? { status: "nobody" } : found(liaison, true, true);
}
