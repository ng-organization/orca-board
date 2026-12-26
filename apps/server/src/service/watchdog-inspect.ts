import { basename } from "node:path";
import { AgentProviderSchema, LOCAL_MACHINE_CODE, type AgentProvider, type AgentSummary, type MachineCode, type OrchestrationLimits, type TerminalId } from "@orca-board/contract";
import type { KnownCommandRule } from "../adapters/config-schema.ts";
import type { HerdrClientPort, HerdrListResult, HerdrMachineView, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProcessTreeCpuProbe } from "../adapters/process-cpu-probe.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { isInteractiveBareShell, recognizeAgentProvider } from "./agent-recognition.ts";
import { ORCA_NAME_LABEL, buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import type { BoardService } from "./board-service.ts";
import { inspectTerminals, type WatchdogJudgement, type WatchdogTerminalSnapshot } from "./watchdog-engine.ts";
import type { WatchdogSessionEndReason } from "./watchdog-session-end.ts";
import { hasActiveBackgroundRecords } from "./watchdog-wait-commands.ts";

interface InspectedTerminal extends Omit<WatchdogJudgement, "prompt" | "backgroundHold" | "hasOwnBackground"> {
  readonly terminalId: TerminalId;
  readonly name: string;
}

/** Something herdr-core knows about that this inspection could not judge. */
interface NotInspected {
  readonly kind: "machine" | "terminal";
  /** Machine name or herdr address. */
  readonly name: string;
  readonly reason: string;
}

interface WatchdogInspection {
  readonly scannedAt: string;
  readonly stallMinutes: number;
  readonly terminals: readonly InspectedTerminal[];
  /** Empty only when nothing was left out. */
  readonly notInspected: readonly NotInspected[];
}

/** One round of judgements with what each was made from; the board shows its marks from this. */
interface WatchdogRound {
  readonly scannedAt: string;
  readonly stallMinutes: number;
  readonly terminals: readonly { readonly source: AiTerminal; readonly judgement: WatchdogJudgement }[];
  readonly notInspected: readonly NotInspected[];
}

export interface WatchdogInspectService {
  /** The same judgements unformatted, for repeated rounds: screens of finished terminals, which decide nothing, are not read. */
  judge(): Promise<WatchdogRound>;
  /** Judges every AI terminal herdr-core lists. Read-only; rejects with `WatchdogInspectUnavailableError` when the list cannot be read. */
  inspect(): Promise<WatchdogInspection>;
}

/** Kept apart from an empty result: no list means nothing is known, not that nothing is stuck. */
export class WatchdogInspectUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`Cannot list herdr-core terminals: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "WatchdogInspectUnavailableError";
  }
}

export interface WatchdogInspectOptions {
  readonly herdrClient: Pick<HerdrClientPort, "listTerminals" | "readTerminalScreen">;
  readonly boardService: Pick<BoardService, "listAgents" | "listMachineStates" | "pollMachinesOnce">;
  readonly store: Pick<StoragePort, "getAgentRecord">;
  readonly knownCommands: readonly KnownCommandRule[];
  readonly cpuProbe: ProcessTreeCpuProbe;
  /** Read on every inspection so configuration changes apply at once. */
  readonly getOrchestration: () => Promise<{ readonly limits: Pick<OrchestrationLimits, "stallMinutes" | "backgroundWaitMinutes"> }>;
  readonly getSessionEndReason?: (terminalId: string) => WatchdogSessionEndReason | null;
  readonly logger: Pick<ServerLogger, "warn">;
  readonly now: () => Date;
}

/** One unreachable terminal takes up to 10 s; without a shared limit a few dozen would take minutes. */
const SCREEN_READ_BUDGET_MS = 20_000;

interface AiTerminal {
  readonly terminalId: TerminalId;
  readonly name: string;
  readonly snapshot: WatchdogTerminalSnapshot;
}

const PROGRAM_BY_PROVIDER: Readonly<Record<Exclude<AgentProvider, "other">, string>> = {
  claude_code: "claude",
  agy: "agy",
  codex: "codex",
};

function describeProgram(provider: AgentProvider, terminal: HerdrTerminal): string {
  if (provider !== "other") return PROGRAM_BY_PROVIDER[provider];
  const candidates = [terminal.status?.app, terminal.foreground?.name, terminal.argv[0]];
  return candidates.map((raw) => basename(raw ?? "")).find((name) => name.length > 0) ?? provider;
}

async function listAllTerminals(options: WatchdogInspectOptions): Promise<HerdrListResult> {
  try {
    return await options.herdrClient.listTerminals(true);
  } catch (err: unknown) {
    throw new WatchdogInspectUnavailableError(err);
  }
}

type MachineCodes = ReadonlyMap<string, MachineCode>;

function readMachineCodes(options: WatchdogInspectOptions): MachineCodes {
  return new Map(options.boardService.listMachineStates().map((machine) => [machine.hcMachineName, machine.machineCode]));
}

function machineCodeOf(terminal: HerdrTerminal, codes: MachineCodes): MachineCode | null {
  const { hcMachineName } = parseHerdrAddress(terminal.address);
  return hcMachineName === null ? LOCAL_MACHINE_CODE : (codes.get(hcMachineName) ?? null);
}

/** A machine added moments ago may not be on the board yet; one refresh gives it its code. */
async function resolveMachineCodes(options: WatchdogInspectOptions, terminals: readonly HerdrTerminal[]): Promise<MachineCodes> {
  const known = readMachineCodes(options);
  if (terminals.every((terminal) => machineCodeOf(terminal, known) !== null)) return known;
  try {
    await options.boardService.pollMachinesOnce();
  } catch (err: unknown) {
    options.logger.warn("watchdog_inspect_machine_refresh_failed", { error: err });
  }
  return readMachineCodes(options);
}

/** Silence and waiting come from the board, which already combines output, status and conversation activity. */
function readBoardAgents(options: WatchdogInspectOptions): ReadonlyMap<TerminalId, AgentSummary> {
  const { projects } = options.boardService.listAgents({ kind: "owner" });
  return new Map(projects.flatMap((project) => project.agents.map((agent) => [agent.terminalId, agent] as const)));
}

function parseActivityMs(agent: AgentSummary | undefined): number | null {
  const parsed = Date.parse(agent?.lastActivityAt ?? "");
  return Number.isFinite(parsed) ? parsed : null;
}

/** herdr-core leaves out the terminals of machines it is not connected to (ADR 0026). */
function describeUnreachableMachines(machines: readonly HerdrMachineView[]): readonly NotInspected[] {
  return machines.filter((machine) => machine.state !== "connected").map(({ name, state, why }) => ({
    kind: "machine", name, reason: `machine is ${state}${(why ?? "").length > 0 ? `: ${why ?? ""}` : ""}`,
  }));
}

interface CollectedTerminals {
  readonly aiTerminals: readonly AiTerminal[];
  readonly notInspected: readonly NotInspected[];
}

/**
 * Board's conclusion on whether a resting terminal (`done`/`idle`) is still waiting on active
 * background records; returns `undefined` when the board has no agent or the terminal is not resting.
 */
export function resolveBoardWaitingForBackground(
  agent: Pick<AgentSummary, "status"> | undefined,
  terminal: Pick<HerdrTerminal, "status" | "records">,
): boolean | undefined {
  if (agent === undefined) return undefined;
  const state = terminal.status?.state;
  if (state !== "done" && state !== "idle") return undefined;
  return agent.status === "working" && hasActiveBackgroundRecords(terminal.records);
}

export function buildAiTerminalSnapshot(params: {
  readonly terminal: HerdrTerminal;
  readonly provider: AgentProvider;
  readonly machineCode: MachineCode | null;
  readonly agent: AgentSummary | undefined;
  readonly sessionEndReason?: WatchdogSessionEndReason | null;
}): WatchdogTerminalSnapshot {
  const waitingForBackground = resolveBoardWaitingForBackground(params.agent, params.terminal);
  return {
    terminal: params.terminal,
    aiProgram: describeProgram(params.provider, params.terminal),
    lastActivityAtMs: parseActivityMs(params.agent),
    activityUnread: params.agent !== undefined && params.agent.lastActivityAt === undefined,
    // The board's "waiting on own background" comes from these judgements and must not feed back into them.
    waitingOn: params.agent?.waitingOn?.kind === "own_background" ? null : (params.agent?.waitingOn ?? null),
    onThisMachine: params.machineCode === LOCAL_MACHINE_CODE,
    ...(waitingForBackground !== undefined ? { waitingForBackground } : {}),
    ...(params.sessionEndReason !== undefined && params.sessionEndReason !== null
      ? { sessionEndReason: params.sessionEndReason }
      : {}),
  };
}

function providerFromLabel(terminal: HerdrTerminal): AgentProvider | null {
  const explicitProvider = terminal.labels["orca.provider"];
  if (explicitProvider === undefined) return null;
  const parsed = AgentProviderSchema.safeParse(explicitProvider);
  return parsed.success ? parsed.data : "other";
}

export function recognizeWatchdogProvider(params: {
  readonly terminal: HerdrTerminal;
  readonly persistedProvider: AgentProvider | null;
  readonly extraCommands?: readonly KnownCommandRule[];
}): AgentProvider | null {
  const { terminal, persistedProvider, extraCommands } = params;
  return (
    recognizeAgentProvider({
      terminal,
      persistedProvider,
      ...(extraCommands !== undefined ? { extraCommands } : {}),
    }) ??
    (terminal.state === "live" &&
    terminal.labels["orca.managed"] === "1" &&
    terminal.reported &&
    (terminal.status === null || terminal.status === undefined) &&
    terminal.foreground !== null &&
    terminal.foreground !== undefined &&
    isInteractiveBareShell(terminal.foreground.name, terminal.foreground.argv)
      ? (providerFromLabel(terminal) ?? persistedProvider ?? "claude_code")
      : null)
  );
}

async function collectAiTerminals(options: WatchdogInspectOptions): Promise<CollectedTerminals> {
  const { terminals, machines } = await listAllTerminals(options);
  const machineCodes = await resolveMachineCodes(options, terminals);
  const boardAgents = readBoardAgents(options);
  const notInspected = [...describeUnreachableMachines(machines)];
  const aiTerminals = terminals.flatMap((terminal): AiTerminal[] => {
    const machineCode = machineCodeOf(terminal, machineCodes);
    if (machineCode === null) {
      notInspected.push({ kind: "terminal", name: terminal.address, reason: "its machine is not known to the board" });
      return [];
    }
    const { agentId, terminalId } = buildScopedIds(machineCode, parseHerdrAddress(terminal.address).rawLocalId);
    const persistedProvider = options.store.getAgentRecord(agentId)?.provider ?? null;
    const provider = recognizeWatchdogProvider({
      terminal,
      persistedProvider,
      extraCommands: options.knownCommands,
    });
    if (provider === null) return [];
    const agent = boardAgents.get(terminalId);
    const sessionEndReason = options.getSessionEndReason?.(terminalId) ?? null;
    return [{
      terminalId,
      name: agent?.name ?? terminal.labels[ORCA_NAME_LABEL] ?? terminal.name ?? terminal.address,
      snapshot: buildAiTerminalSnapshot({ terminal, provider, machineCode, agent, sessionEndReason }),
    }];
  });
  return { aiTerminals, notInspected };
}

type ScreenReader = (address: string, lines: number) => Promise<string>;

function skipFinished(read: ScreenReader, terminals: readonly AiTerminal[]): ScreenReader {
  const finished = new Set(terminals.flatMap(({ snapshot: { terminal } }) => (terminal.state === "finished" ? [terminal.address] : [])));
  return (address, lines) => finished.has(address) ? Promise.reject(new Error("not read: the terminal has finished")) : read(address, lines);
}

async function readScreen(options: WatchdogInspectOptions, address: string, lines: number): Promise<string> {
  if (options.herdrClient.readTerminalScreen === undefined) throw new Error("this herdr-core client cannot read screens");
  return (await options.herdrClient.readTerminalScreen({ terminal: address, lines })).text;
}

function toInspectedTerminal({ terminalId, name }: AiTerminal, judgement: WatchdogJudgement): InspectedTerminal {
  const { address, role, aiProgram, verdict, reasonKind, actionKind, eventKey, confirmNextRound, evidence } = judgement;
  return { terminalId, address, name, role, aiProgram, verdict, reasonKind, actionKind, eventKey, confirmNextRound, evidence };
}

export function createWatchdogInspectService(options: WatchdogInspectOptions): WatchdogInspectService {
  const judgeAll = async (finishedScreens: "read" | "skip"): Promise<WatchdogRound> => {
    const now = options.now();
    const { stallMinutes, backgroundWaitMinutes } = (await options.getOrchestration()).limits;
    const { aiTerminals, notInspected } = await collectAiTerminals(options);
    const read: ScreenReader = (address, lines) => readScreen(options, address, lines);
    const judgements = await inspectTerminals({
      snapshots: aiTerminals.map(({ snapshot }) => snapshot),
      probes: {
        readScreen: finishedScreens === "read" ? read : skipFinished(read, aiTerminals), cpu: options.cpuProbe,
        screenDeadline: AbortSignal.timeout(SCREEN_READ_BUDGET_MS),
      },
      stallMinutes, backgroundWaitMinutes, nowMs: now.getTime(),
    });
    return {
      scannedAt: now.toISOString(),
      stallMinutes,
      terminals: judgements.flatMap((judgement, idx) => {
        const source = aiTerminals[idx];
        return source === undefined ? [] : [{ source, judgement }];
      }),
      notInspected,
    };
  };
  return {
    judge: () => judgeAll("skip"),
    async inspect() {
      const round = await judgeAll("read");
      return { ...round, terminals: round.terminals.map(({ source, judgement }) => toInspectedTerminal(source, judgement)) };
    },
  };
}
