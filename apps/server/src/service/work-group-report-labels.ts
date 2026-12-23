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
import type { ServerLogger } from "../adapters/logger.ts";
import { deliverWorkGroupReport, parseRoleLabelOrDefault, recordReportPlaceholder, type DeliverReportParams } from "./work-group-inbox.ts";
import { claimLabelWake, waitForReportWake, type LabelWakeClaim } from "./work-group-report-wake.ts";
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

type LabelWakeOptions = Pick<Parameters<typeof reconcileSingleTerminalReport>[0], "reportLabelWakeDelayMs" | "closeSignal" | "logger">;

/** 等一小会儿再叫醒负责人；在后台跑，失败自己记一条，不往外抛。 */
async function wakeAfterDelay(report: DeliverReportParams, options: LabelWakeOptions, claim: LabelWakeClaim): Promise<void> {
  try {
    if (await waitForReportWake(claim, options.reportLabelWakeDelayMs, options.closeSignal)) {
      const outcome = await deliverWorkGroupReport(report);
      // 叫醒时的那次通知早于换单收尾；收尾写完再通知一次，看板才看得到。
      if (outcome.ok && outcome.queueAdvanced !== undefined) report.onReportAdvanced?.(report.groupId);
    }
    claim.release(false);
  } catch (err: unknown) {
    const willRetry = claim.release(true);
    options.logger.warn("work_group_report_label_wake_failed", {
      groupId: report.groupId,
      terminal: report.resolvedMember.terminalId,
      seq: report.seq,
      willRetry,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function recordClaimedPlaceholder(report: DeliverReportParams, claim: LabelWakeClaim): Promise<boolean> {
  let awaitingWake = false;
  try {
    awaitingWake = await recordReportPlaceholder(report);
    return awaitingWake;
  } finally {
    if (!awaitingWake) claim.release(false);
  }
}

/**
 * 占位写完就返回，等待和叫醒在后台接着走（`wakeSettled`，从不 reject，不关心的可以不等）。
 * 等的时候正式的到了或被拒了，序号已经推进，到点就什么也不做；
 * 等着或正在叫醒的时候再看到同一个标签，并进已有的那份；叫醒失败了等下次看到标签再试，次数有上限。
 * 后台重启后再看到标签会重新等。
 */
export async function reconcileSingleTerminalReport(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly address: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly machineCtx: MachineLookupContext;
  readonly nowIso: string;
  readonly onReportAdvanced?: (groupId: WorkGroupDocGroupId) => void;
  readonly reportLabelWakeDelayMs?: number;
  readonly closeSignal?: AbortSignal;
  readonly logger: Pick<ServerLogger, "warn">;
}): Promise<{ readonly wakeSettled: Promise<void> }> {
  const extracted = extractValidReportLabels(params.labels);
  if (extracted === null) return { wakeSettled: Promise.resolve() };
  const resolvedMember = resolveTerminalRef(params.address, params.machineCtx);
  const report: DeliverReportParams = {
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
  };
  const claim = claimLabelWake(report);
  if (claim === null || !(await recordClaimedPlaceholder(report, claim))) return { wakeSettled: Promise.resolve() };
  return { wakeSettled: wakeAfterDelay(report, params, claim) };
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
