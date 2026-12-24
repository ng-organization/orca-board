import {
  ORCA_SLOTS_DOC_NAME,
  type OrcaSlotsDoc,
  type ReleaseSlotInput,
  type ReleaseSlotOutput,
  type SlotQueueItem,
  type SlotScopeRecord,
} from "@orca-board/contract";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";
import { emptySlotsDoc, parseSlotsDoc, promoteQueue, replaceScope, type SlotDeps } from "./work-group-slots.ts";
import {
  findNameCodeClash,
  identifyDevice,
  nameClashMessage,
  resolveTerminalRef,
  sameTerminalRef,
  type MachineLookupContext,
} from "./work-group-terminal-address.ts";

type ReleaseSlotOutcome =
  | { readonly ok: true; readonly output: ReleaseSlotOutput }
  | WorkGroupServiceError;

const NOT_RELEASED: WorkGroupServiceError = {
  ok: false,
  code: "INVALID_INPUT",
  field: "holder",
  message: "Nothing was released: this holder neither holds nor waits for a slot with this scope. List the slots to see who holds what.",
};

/** 只有 `resource:<设备>:…` 的第二段写设备；`project:` 编号里的 `m1` 按格式只能是代号，不查撞名。 */
function devicePart(scope: string): string | null {
  const [kind, device] = scope.split(":");
  return kind === "resource" ? (device ?? null) : null;
}

/** 名额编号里可以手写设备名、代号、设备编号，列表返回给 AI 时设备名又换成代号：按认出的设备比。 */
function scopeKey(scope: string, machineCtx: MachineLookupContext): string {
  const device = devicePart(scope);
  if (device === null) return scope;
  const found = identifyDevice(device, [...machineCtx.byCode.values()]);
  if (found.kind !== "device") return scope;
  return scope.split(":").map((part, index) => (index === 1 ? found.device.hcMachineId : part)).join(":");
}

function refuseClashingScope(scope: string, machineCtx: MachineLookupContext): WorkGroupServiceError | null {
  const device = devicePart(scope);
  if (device === null) return null;
  const named = findNameCodeClash(device, [...machineCtx.byCode.values()]);
  if (named === null) return null;
  return { ok: false, code: "INVALID_INPUT", field: "scope", message: nameClashMessage(device, named.machineCode) };
}

/** 这个占用者占着或排着的那一条；编号原样对得上的优先。 */
function findHeldScope(doc: OrcaSlotsDoc, input: ReleaseSlotInput, machineCtx: MachineLookupContext): SlotScopeRecord | undefined {
  const held = doc.scopes.filter((item) => [...item.holders, ...item.queue].some((one) => sameTerminalRef(one.holder, input.holder, machineCtx)));
  const key = scopeKey(input.scope, machineCtx);
  return held.find((item) => item.scope === input.scope) ?? held.find((item) => scopeKey(item.scope, machineCtx) === key);
}

export async function releaseSlotInDoc(
  deps: SlotDeps,
  input: ReleaseSlotInput,
  machineCtx: MachineLookupContext,
): Promise<ReleaseSlotOutcome> {
  const clash = refuseClashingScope(input.scope, machineCtx);
  if (clash !== null) return clash;
  const targetInfo = resolveTerminalRef(input.holder, machineCtx);
  const matches = (item: SlotQueueItem): boolean => sameTerminalRef(item.holder, input.holder, machineCtx);
  return casUpdateDoc<OrcaSlotsDoc, ReleaseSlotOutcome>({
    ...deps,
    docName: ORCA_SLOTS_DOC_NAME,
    parseDoc: parseSlotsDoc,
    mutate: (current) => {
      const doc = current ?? emptySlotsDoc();
      const existing = findHeldScope(doc, input, machineCtx);
      if (existing === undefined) return { nextDoc: doc, shouldWrite: false, result: NOT_RELEASED };
      if (existing.holders.some(matches) && targetInfo.isOffline && input.force !== true) {
        return { nextDoc: doc, shouldWrite: false, result: { ok: false as const, code: "INVALID_INPUT" as const, field: "force" } };
      }
      const promoted = promoteQueue(existing.limit, existing.holders.filter((h) => !matches(h)), existing.queue.filter((q) => !matches(q)));
      return {
        nextDoc: replaceScope(doc, { scope: existing.scope, limit: existing.limit, holders: promoted.holders, queue: promoted.queue }),
        shouldWrite: true,
        result: { ok: true as const, output: { scope: input.scope, holder: input.holder, released: true, promotedHolders: promoted.promoted } },
      };
    },
  });
}
