import {
  ORCA_SLOTS_DOC_NAME,
  OrcaSlotsDocSchema,
  type AcquireSlotInput,
  type AcquireSlotOutput,
  type ListSlotsOutput,
  type OrcaSlotsDoc,
  type ReleaseSlotInput,
  type ReleaseSlotOutput,
  type SlotQueueItem,
  type SlotScopeRecord,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import {
  resolveTerminalRef,
  sameTerminalRef,
  type MachineLookupContext,
} from "./work-group-terminal-address.ts";

export interface SlotDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
}

export type ReleaseSlotOutcome =
  | { readonly ok: true; readonly output: ReleaseSlotOutput }
  | { readonly ok: false; readonly code: "OFFLINE_FORCE_REQUIRED" };

const parseSlotsDoc = (raw: unknown): OrcaSlotsDoc => OrcaSlotsDocSchema.parse(raw);
const emptySlotsDoc = (): OrcaSlotsDoc => ({ scopes: [] });

function promoteQueue(
  limit: number,
  holders: readonly SlotQueueItem[],
  queue: readonly SlotQueueItem[],
): { readonly holders: SlotQueueItem[]; readonly queue: SlotQueueItem[]; readonly promoted: string[] } {
  const nextHolders = [...holders];
  const nextQueue = [...queue];
  const promoted: string[] = [];
  while (nextHolders.length < limit && nextQueue.length > 0) {
    const head = nextQueue.shift();
    if (head === undefined) break;
    nextHolders.push(head);
    promoted.push(head.holder);
  }
  return { holders: nextHolders, queue: nextQueue, promoted };
}

function replaceScope(doc: OrcaSlotsDoc, updated: SlotScopeRecord): OrcaSlotsDoc {
  const found = doc.scopes.some((item) => item.scope === updated.scope);
  const scopes = found
    ? doc.scopes.map((item) => (item.scope === updated.scope ? updated : item))
    : [...doc.scopes, updated];
  return { scopes: scopes.filter((s) => s.holders.length > 0 || s.queue.length > 0) };
}

function acquireStatusResult(
  scope: string,
  holder: string,
  holders: readonly SlotQueueItem[],
  queue: readonly SlotQueueItem[],
  machineCtx: MachineLookupContext,
): AcquireSlotOutput {
  if (holders.some((h) => sameTerminalRef(h.holder, holder, machineCtx))) {
    return { scope, holder, status: "acquired", position: 0 };
  }
  const qIdx = queue.findIndex((q) => sameTerminalRef(q.holder, holder, machineCtx));
  return { scope, holder, status: "queued", position: qIdx + 1 };
}

function mutateAcquireSlot(
  current: OrcaSlotsDoc | null,
  input: AcquireSlotInput,
  machineCtx: MachineLookupContext,
): { readonly nextDoc: OrcaSlotsDoc; readonly shouldWrite: boolean; readonly result: AcquireSlotOutput } {
  const doc = current ?? emptySlotsDoc();
  const existing = doc.scopes.find((s) => s.scope === input.scope);
  const limit = input.limit ?? existing?.limit ?? 1;
  const holders = existing?.holders ?? [];
  const queue = existing?.queue ?? [];
  const inHolders = holders.some((h) => sameTerminalRef(h.holder, input.holder, machineCtx));
  const inQueue = !inHolders && queue.some((q) => sameTerminalRef(q.holder, input.holder, machineCtx));
  if (inHolders || inQueue) {
    const limitChanged = existing !== undefined && existing.limit !== limit;
    if (!limitChanged) {
      return { nextDoc: doc, shouldWrite: false, result: acquireStatusResult(input.scope, input.holder, holders, queue, machineCtx) };
    }
    const promoted = promoteQueue(limit, holders, queue);
    return {
      nextDoc: replaceScope(doc, { scope: input.scope, limit, holders: promoted.holders, queue: promoted.queue }),
      shouldWrite: true,
      result: acquireStatusResult(input.scope, input.holder, promoted.holders, promoted.queue, machineCtx),
    };
  }
  const promoted = promoteQueue(limit, holders, [...queue, { holder: input.holder }]);
  return {
    nextDoc: replaceScope(doc, { scope: input.scope, limit, holders: promoted.holders, queue: promoted.queue }),
    shouldWrite: true,
    result: acquireStatusResult(input.scope, input.holder, promoted.holders, promoted.queue, machineCtx),
  };
}

export function acquireSlotInDoc(
  deps: SlotDeps,
  input: AcquireSlotInput,
  machineCtx: MachineLookupContext,
): Promise<AcquireSlotOutput> {
  return casUpdateDoc<OrcaSlotsDoc, AcquireSlotOutput>({
    ...deps,
    docName: ORCA_SLOTS_DOC_NAME,
    parseDoc: parseSlotsDoc,
    mutate: (current) => mutateAcquireSlot(current, input, machineCtx),
  });
}

export function releaseSlotInDoc(
  deps: SlotDeps,
  input: ReleaseSlotInput,
  machineCtx: MachineLookupContext,
): Promise<ReleaseSlotOutcome> {
  const targetInfo = resolveTerminalRef(input.holder, machineCtx);
  return casUpdateDoc<OrcaSlotsDoc, ReleaseSlotOutcome>({
    ...deps,
    docName: ORCA_SLOTS_DOC_NAME,
    parseDoc: parseSlotsDoc,
    mutate: (current) => {
      const doc = current ?? emptySlotsDoc();
      const existing = doc.scopes.find((s) => s.scope === input.scope);
      if (existing === undefined) {
        return { nextDoc: doc, shouldWrite: false, result: { ok: true as const, output: { scope: input.scope, holder: input.holder, released: false, promotedHolders: [] } } };
      }
      const isHolder = existing.holders.some((h) => sameTerminalRef(h.holder, input.holder, machineCtx));
      if (isHolder && targetInfo.isOffline && input.force !== true) {
        return { nextDoc: doc, shouldWrite: false, result: { ok: false as const, code: "OFFLINE_FORCE_REQUIRED" as const } };
      }
      const keptHolders = existing.holders.filter((h) => !sameTerminalRef(h.holder, input.holder, machineCtx));
      const keptQueue = existing.queue.filter((q) => !sameTerminalRef(q.holder, input.holder, machineCtx));
      if (keptHolders.length === existing.holders.length && keptQueue.length === existing.queue.length) {
        return { nextDoc: doc, shouldWrite: false, result: { ok: true as const, output: { scope: input.scope, holder: input.holder, released: false, promotedHolders: [] } } };
      }
      const promoted = promoteQueue(existing.limit, keptHolders, keptQueue);
      return {
        nextDoc: replaceScope(doc, { scope: input.scope, limit: existing.limit, holders: promoted.holders, queue: promoted.queue }),
        shouldWrite: true,
        result: { ok: true as const, output: { scope: input.scope, holder: input.holder, released: true, promotedHolders: promoted.promoted } },
      };
    },
  });
}

export async function listSlotsFromDoc(
  herdrClient: HerdrClientPort,
  machineCtx: MachineLookupContext,
): Promise<ListSlotsOutput> {
  const { value } = await readDocOrNull(herdrClient, ORCA_SLOTS_DOC_NAME, parseSlotsDoc);
  const doc = value ?? emptySlotsDoc();
  return {
    slots: doc.scopes.map((s) => ({
      scope: s.scope,
      limit: s.limit,
      holders: s.holders.map((h) => ({ holder: h.holder, offlineOccupied: resolveTerminalRef(h.holder, machineCtx).isOffline })),
      queue: s.queue,
    })),
  };
}

function isProtectedHolder(
  holder: string,
  resolved: ReturnType<typeof resolveTerminalRef>,
  protectedHolders: ReadonlySet<string> | undefined,
): boolean {
  if (protectedHolders === undefined || protectedHolders.size === 0) return false;
  return protectedHolders.has(holder) || protectedHolders.has(resolved.terminalId) || protectedHolders.has(resolved.address);
}

function shouldAutoReclaimHolder(
  holder: string,
  machineCtx: MachineLookupContext,
  terminalsByAddress: ReadonlyMap<string, HerdrTerminal>,
  protectedHolders?: ReadonlySet<string>,
  eligibleHolders?: ReadonlySet<string>,
): boolean {
  if (eligibleHolders !== undefined && !eligibleHolders.has(holder)) return false;
  const resolved = resolveTerminalRef(holder, machineCtx);
  if (isProtectedHolder(holder, resolved, protectedHolders) || resolved.isOffline) return false;
  const terminal = terminalsByAddress.get(resolved.address);
  return terminal === undefined || terminal.state === "finished";
}

export async function readSlotHolderSnapshot(
  herdrClient: HerdrClientPort,
): Promise<{ readonly doc: OrcaSlotsDoc | null; readonly holders: ReadonlySet<string> }> {
  const { value } = await readDocOrNull(herdrClient, ORCA_SLOTS_DOC_NAME, parseSlotsDoc);
  const holders = new Set<string>();
  for (const s of value?.scopes ?? []) {
    for (const h of s.holders) holders.add(h.holder);
    for (const q of s.queue) holders.add(q.holder);
  }
  return { doc: value, holders };
}

function sweepSlotsDoc(
  doc: OrcaSlotsDoc,
  shouldDrop: (holder: string) => boolean,
): { readonly nextDoc: OrcaSlotsDoc; readonly droppedHolders: string[] } {
  const dropped: string[] = [];
  const keep = (item: SlotQueueItem): boolean => {
    if (shouldDrop(item.holder)) { dropped.push(item.holder); return false; }
    return true;
  };
  const nextScopes: SlotScopeRecord[] = [];
  for (const item of doc.scopes) {
    const promoted = promoteQueue(item.limit, item.holders.filter(keep), item.queue.filter(keep));
    if (promoted.holders.length > 0 || promoted.queue.length > 0) {
      nextScopes.push({ scope: item.scope, limit: item.limit, holders: promoted.holders, queue: promoted.queue });
    }
  }
  return { nextDoc: { scopes: nextScopes }, droppedHolders: dropped };
}

export async function reconcileSlotsInDoc(
  deps: SlotDeps,
  machineCtx: MachineLookupContext,
  terminals: readonly HerdrTerminal[],
  protectedHolders?: ReadonlySet<string>,
  eligibleHolders?: ReadonlySet<string>,
): Promise<void> {
  if (eligibleHolders !== undefined && eligibleHolders.size === 0) return;
  const existing = await readDocOrNull(deps.herdrClient, ORCA_SLOTS_DOC_NAME, parseSlotsDoc);
  if (existing.value === null || existing.value.scopes.length === 0) return;
  const byAddress = new Map(terminals.map((t) => [t.address, t]));
  await casUpdateDoc({
    ...deps,
    docName: ORCA_SLOTS_DOC_NAME,
    parseDoc: parseSlotsDoc,
    mutate: (current) => {
      if (current === null || current.scopes.length === 0) return { nextDoc: current, shouldWrite: false, result: undefined };
      const swept = sweepSlotsDoc(current, (h) => shouldAutoReclaimHolder(h, machineCtx, byAddress, protectedHolders, eligibleHolders));
      return { nextDoc: swept.nextDoc, shouldWrite: swept.droppedHolders.length > 0, result: undefined };
    },
  });
}

export async function releaseGroupHoldersInDoc(
  deps: SlotDeps,
  memberRefs: readonly string[],
  machineCtx: MachineLookupContext,
): Promise<readonly string[]> {
  if (memberRefs.length === 0) return [];
  const existing = await readDocOrNull(deps.herdrClient, ORCA_SLOTS_DOC_NAME, parseSlotsDoc);
  if (existing.value === null || existing.value.scopes.length === 0) return [];
  const matches = (holder: string): boolean => memberRefs.some((m) => sameTerminalRef(holder, m, machineCtx));
  return casUpdateDoc({
    ...deps,
    docName: ORCA_SLOTS_DOC_NAME,
    parseDoc: parseSlotsDoc,
    mutate: (current) => {
      if (current === null || current.scopes.length === 0) {
        return { nextDoc: current, shouldWrite: false, result: [] };
      }
      const swept = sweepSlotsDoc(current, matches);
      return { nextDoc: swept.nextDoc, shouldWrite: swept.droppedHolders.length > 0, result: [...new Set(swept.droppedHolders)] };
    },
  });
}

function replaceQueueItemList(
  items: readonly SlotQueueItem[],
  fromHolder: string,
  toHolder: string,
  machineCtx: MachineLookupContext,
): { readonly next: SlotQueueItem[]; readonly changed: boolean } {
  let changed = false;
  const next: SlotQueueItem[] = [];
  for (const item of items) {
    const candidate = sameTerminalRef(item.holder, fromHolder, machineCtx) ? toHolder : item.holder;
    if (candidate !== item.holder) changed = true;
    if (!next.some((existing) => sameTerminalRef(existing.holder, candidate, machineCtx))) {
      next.push({ holder: candidate });
    } else {
      changed = true;
    }
  }
  return { next, changed };
}

export async function rebindSlotHolderInDoc(
  deps: SlotDeps,
  fromHolder: string,
  toHolder: string,
  machineCtx: MachineLookupContext,
): Promise<void> {
  await casUpdateDoc({
    ...deps,
    docName: ORCA_SLOTS_DOC_NAME,
    parseDoc: parseSlotsDoc,
    mutate: (current) => {
      if (current === null || current.scopes.length === 0) {
        return { nextDoc: current, shouldWrite: false, result: undefined };
      }
      let anyChanged = false;
      const scopes = current.scopes.map((scope) => {
        const holders = replaceQueueItemList(scope.holders, fromHolder, toHolder, machineCtx);
        const queue = replaceQueueItemList(scope.queue, fromHolder, toHolder, machineCtx);
        if (!holders.changed && !queue.changed) return scope;
        anyChanged = true;
        return { ...scope, holders: holders.next, queue: queue.next };
      });
      return { nextDoc: { scopes }, shouldWrite: anyChanged, result: undefined };
    },
  });
}
