import {
  ReportKindSchema,
  WorkGroupDocGroupIdSchema,
  type ReportKind,
  type WorkGroupDocGroupId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import {
  HerdrLabelsEventDataSchema,
  HerdrTerminalSchema,
  type HerdrClientHandlers,
  type HerdrClientPort,
  type HerdrFactEvent,
  type HerdrSnapshotPayload,
} from "../adapters/herdr-types.ts";
import { deliverWorkGroupReport, parseRoleLabelOrDefault } from "./work-group-inbox.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

const POSITIVE_INT_LABEL_PATTERN = /^[1-9][0-9]{0,14}$/u;

interface ParsedTerminalReportLabels {
  readonly groupId: WorkGroupDocGroupId;
  readonly role: string;
  readonly kind: ReportKind;
  readonly seq: number;
  readonly links: readonly string[];
}

function extractValidReportLabels(
  labels: Readonly<Record<string, string>>,
): ParsedTerminalReportLabels | null {
  const rawGroup = labels["group"];
  const rawKind = labels["orca.report"];
  const rawSeq = labels["orca.report.seq"];
  if (
    rawGroup === undefined ||
    rawKind === undefined ||
    rawSeq === undefined ||
    !POSITIVE_INT_LABEL_PATTERN.test(rawSeq)
  ) {
    return null;
  }
  const parsedGroup = WorkGroupDocGroupIdSchema.safeParse(rawGroup);
  const parsedKind = ReportKindSchema.safeParse(rawKind);
  if (!parsedGroup.success || !parsedKind.success) {
    return null;
  }
  const seq = Number.parseInt(rawSeq, 10);
  if (!Number.isSafeInteger(seq) || seq < 1) {
    return null;
  }
  const rawRef = labels["orca.report.ref"]?.trim();
  const links = rawRef !== undefined && rawRef.length > 0 ? [rawRef.slice(0, 512)] : [];
  return {
    groupId: parsedGroup.data,
    role: parseRoleLabelOrDefault(labels["orca.role"]),
    kind: parsedKind.data,
    seq,
    links,
  };
}

export function extractLabelsFromFactEvent(
  event: HerdrFactEvent,
): Readonly<Record<string, string>> | null {
  if (event.type === "labels") {
    const parsed = HerdrLabelsEventDataSchema.safeParse(event.data);
    return parsed.success ? parsed.data.labels : null;
  }
  if (event.type === "created") {
    const parsed = HerdrTerminalSchema.safeParse(event.data);
    return parsed.success ? parsed.data.labels : null;
  }
  return null;
}

export async function reconcileSingleTerminalReport(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly address: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly machineCtx: MachineLookupContext;
  readonly nowIso: string;
  readonly onReportAdvanced?: (groupId: WorkGroupDocGroupId) => void;
}): Promise<void> {
  const extracted = extractValidReportLabels(params.labels);
  if (extracted === null) return;
  const resolvedMember = resolveTerminalRef(params.address, params.machineCtx);
  await deliverWorkGroupReport({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    groupId: extracted.groupId,
    fromRef: resolvedMember.terminalId,
    resolvedMember,
    role: extracted.role,
    seq: extracted.seq,
    kind: extracted.kind,
    summary: `Recovered ${extracted.kind} report #${String(extracted.seq)} from ${resolvedMember.terminalId}`,
    links: extracted.links,
    recoveredFromLabel: true,
    nowIso: params.nowIso,
    machineCtx: params.machineCtx,
    ...(params.onReportAdvanced !== undefined ? { onReportAdvanced: params.onReportAdvanced } : {}),
  });
}

export interface HerdrActivityObserver {
  onSnapshot(snapshot: HerdrSnapshotPayload): Promise<void>;
  onEvent(event: HerdrFactEvent): Promise<void>;
}

function dispatchObserver(
  getObserver: () => HerdrActivityObserver | null,
  invoke: (obs: HerdrActivityObserver) => Promise<void>,
  onError?: (err: unknown) => void,
): void {
  const obs = getObserver();
  if (obs === null) return;
  try {
    invoke(obs).catch((err: unknown) => {
      onError?.(err);
    });
  } catch (err: unknown) {
    onError?.(err);
  }
}

function wrapClientHandlers(
  handlers: HerdrClientHandlers,
  getObserver: () => HerdrActivityObserver | null,
  isClosed: () => boolean,
  onObserverError?: (err: unknown) => void,
): HerdrClientHandlers {
  return {
    onSnapshot: async (snapshot) => {
      if (isClosed()) return;
      await handlers.onSnapshot(snapshot);
      if (!isClosed()) dispatchObserver(getObserver, (obs) => obs.onSnapshot(snapshot), onObserverError);
    },
    onEvent: async (event) => {
      if (isClosed()) return;
      await handlers.onEvent(event);
      if (!isClosed()) dispatchObserver(getObserver, (obs) => obs.onEvent(event), onObserverError);
    },
    ...(handlers.onConnectionState !== undefined
      ? { onConnectionState: (connected: boolean) => { if (!isClosed()) handlers.onConnectionState?.(connected); } }
      : {}),
  };
}

function delegateOptionalTerminalMethods(base: HerdrClientPort): Pick<
  HerdrClientPort,
  | "readTerminalScreen"
  | "putTerminalFile"
  | "interruptTerminal"
  | "attachTerminal"
  | "attachTerminalObserve"
> {
  const out: Partial<HerdrClientPort> = {};
  if (base.readTerminalScreen !== undefined) {
    out.readTerminalScreen = (params) => {
      if (base.readTerminalScreen === undefined) throw new Error("readTerminalScreen unavailable");
      return base.readTerminalScreen(params);
    };
  }
  if (base.putTerminalFile !== undefined) {
    out.putTerminalFile = (params) => {
      if (base.putTerminalFile === undefined) throw new Error("putTerminalFile unavailable");
      return base.putTerminalFile(params);
    };
  }
  if (base.interruptTerminal !== undefined) {
    out.interruptTerminal = (params) => {
      if (base.interruptTerminal === undefined) throw new Error("interruptTerminal unavailable");
      return base.interruptTerminal(params);
    };
  }
  if (base.attachTerminal !== undefined) {
    out.attachTerminal = (params) => {
      if (base.attachTerminal === undefined) throw new Error("attachTerminal unavailable");
      return base.attachTerminal(params);
    };
  }
  if (base.attachTerminalObserve !== undefined) {
    out.attachTerminalObserve = (params) => {
      if (base.attachTerminalObserve === undefined) throw new Error("attachTerminalObserve unavailable");
      return base.attachTerminalObserve(params);
    };
  }
  return out;
}

function delegateOptionalCoreMethods(base: HerdrClientPort): Pick<
  HerdrClientPort,
  "syncFramedTerminal" | "setTerminalLabels" | "getDoc" | "readFile" | "waitTerminal"
> {
  const out: Partial<HerdrClientPort> = {};
  if (base.syncFramedTerminal !== undefined) {
    out.syncFramedTerminal = (terminal, session) => {
      if (base.syncFramedTerminal === undefined) throw new Error("syncFramedTerminal unavailable");
      return base.syncFramedTerminal(terminal, session);
    };
  }
  if (base.setTerminalLabels !== undefined) {
    out.setTerminalLabels = (params) => {
      if (base.setTerminalLabels === undefined) throw new Error("setTerminalLabels unavailable");
      return base.setTerminalLabels(params);
    };
  }
  if (base.getDoc !== undefined) {
    out.getDoc = (params) => {
      if (base.getDoc === undefined) throw new Error("getDoc unavailable");
      return base.getDoc(params);
    };
  }
  if (base.readFile !== undefined) {
    out.readFile = (params) => {
      if (base.readFile === undefined) throw new Error("readFile unavailable");
      return base.readFile(params);
    };
  }
  if (base.waitTerminal !== undefined) {
    out.waitTerminal = (params) => {
      if (base.waitTerminal === undefined) throw new Error("waitTerminal unavailable");
      return base.waitTerminal(params);
    };
  }
  return out;
}

export function wrapHerdrClientWithObserver(
  base: HerdrClientPort,
  getObserver: () => HerdrActivityObserver | null,
  onObserverError?: (err: unknown) => void,
): HerdrClientPort {
  let closed = false;
  return {
    start: (handlers: HerdrClientHandlers) => {
      closed = false;
      return base.start(wrapClientHandlers(handlers, getObserver, () => closed, onObserverError));
    },
    listTerminals: (all?: boolean) => base.listTerminals(all),
    listMachines: () => base.listMachines(),
    execOnMachine: (params) => base.execOnMachine(params),
    isConnected: () => base.isConnected(),
    close: () => {
      closed = true;
      return base.close();
    },
    ...delegateOptionalTerminalMethods(base),
    ...delegateOptionalCoreMethods(base),
  };
}
