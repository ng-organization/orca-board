import {
  LOCAL_MACHINE_CODE,
  type AgentId,
  type AgentProvider,
  type ListAgentSlashCommandsInput,
  type ListAgentSlashCommandsOutput,
  type MachineCode,
} from "@orca-board/contract";
import {
  probeAgySlashCommands,
  type ProbeAgySlashCommandsOptions,
  type ProbeAgySlashCommandsResult,
} from "../adapters/agy-slash-commands-probe.ts";
import {
  probeClaudeSlashCommands,
  type ProbeClaudeSlashCommandsOptions,
  type ProbeClaudeSlashCommandsResult,
} from "../adapters/claude-slash-commands-probe.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { normalizeWorkingDirKey, resolveAgentWorkingDir } from "./agent-working-dir.ts";
import type { BoardService } from "./board-service.ts";

const SLASH_COMMANDS_CACHE_TTL_MS = 10 * 60 * 1000;

type SlashSupportedProvider = Extract<AgentProvider, "claude_code" | "agy">;

function isSlashSupportedProvider(provider: AgentProvider): provider is SlashSupportedProvider {
  return provider === "claude_code" || provider === "agy";
}

export type AgentSlashCommandsError =
  | { readonly ok: false; readonly code: "AGENT_NOT_FOUND"; readonly agentId: AgentId }
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode }
  | { readonly ok: false; readonly code: "SLASH_COMMANDS_UNAVAILABLE"; readonly reason: string };

type ListAgentSlashCommandsResult =
  | { readonly ok: true; readonly output: ListAgentSlashCommandsOutput }
  | AgentSlashCommandsError;

export interface AgentSlashCommandsServiceOptions {
  readonly boardService: BoardService;
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly probeTimeoutSeconds: number;
  readonly homeDir?: string;
  readonly now?: () => Date;
  readonly probeClaude?: (
    options: ProbeClaudeSlashCommandsOptions,
  ) => Promise<ProbeClaudeSlashCommandsResult>;
  readonly probeAgy?: (
    options: ProbeAgySlashCommandsOptions,
  ) => Promise<ProbeAgySlashCommandsResult>;
}

export interface AgentSlashCommandsService {
  listSlashCommands(input: ListAgentSlashCommandsInput): Promise<ListAgentSlashCommandsResult>;
}

interface CacheEntry {
  readonly fetchedAtMs: number;
  readonly seq: number;
  readonly output: ListAgentSlashCommandsOutput;
}

type ProbeTargetResolution =
  | {
      readonly kind: "probe";
      readonly provider: SlashSupportedProvider;
      readonly machineName: string | null;
      readonly machineCode: MachineCode;
      readonly cwd: string;
      readonly cacheKey: string;
    }
  | { readonly kind: "done"; readonly result: ListAgentSlashCommandsResult };

class AgentSlashCommandsServiceImpl implements AgentSlashCommandsService {
  private readonly options: AgentSlashCommandsServiceOptions;
  private readonly now: () => Date;
  private readonly probeClaude: (
    options: ProbeClaudeSlashCommandsOptions,
  ) => Promise<ProbeClaudeSlashCommandsResult>;
  private readonly probeAgy: (
    options: ProbeAgySlashCommandsOptions,
  ) => Promise<ProbeAgySlashCommandsResult>;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflightNormal = new Map<string, Promise<ListAgentSlashCommandsResult>>();
  private readonly inflightRefresh = new Map<string, Promise<ListAgentSlashCommandsResult>>();
  private nextProbeSeq = 0;

  constructor(options: AgentSlashCommandsServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.probeClaude = options.probeClaude ?? probeClaudeSlashCommands;
    this.probeAgy = options.probeAgy ?? probeAgySlashCommands;
  }

  private resolveProbeTarget(agentId: AgentId): ProbeTargetResolution {
    const runtime = this.options.boardService.getAgentRuntime(agentId);
    if (runtime === null) {
      return { kind: "done", result: { ok: false, code: "AGENT_NOT_FOUND", agentId } };
    }
    const { provider } = runtime.summary;
    if (!isSlashSupportedProvider(provider)) {
      return {
        kind: "done",
        result: { ok: true, output: { supported: false, commands: [], fetchedAt: null } },
      };
    }
    const { machineCode, hcMachineName, machineConnected } = runtime.machineInfo;
    if (
      !machineConnected ||
      runtime.summary.machineReachable === false ||
      (machineCode !== LOCAL_MACHINE_CODE && hcMachineName === null)
    ) {
      return { kind: "done", result: { ok: false, code: "MACHINE_UNREACHABLE", machineCode } };
    }
    const cwd = resolveAgentWorkingDir(runtime.terminal);
    if (cwd === null) {
      return {
        kind: "done",
        result: { ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "terminal_cwd_unavailable" },
      };
    }
    return {
      kind: "probe",
      provider,
      machineName: hcMachineName,
      machineCode,
      cwd,
      cacheKey: `${provider}\0${machineCode}\0${normalizeWorkingDirKey(cwd)}`,
    };
  }

  private async runProbeAndCache(params: {
    readonly provider: SlashSupportedProvider;
    readonly cacheKey: string;
    readonly seq: number;
    readonly machineName: string | null;
    readonly machineCode: MachineCode;
    readonly cwd: string;
  }): Promise<ListAgentSlashCommandsResult> {
    const probeOptions = {
      herdrClient: this.options.herdrClient,
      machineName: params.machineName,
      machineCode: params.machineCode,
      cwd: params.cwd,
      timeoutSeconds: this.options.probeTimeoutSeconds,
      logger: this.options.logger,
      ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
    };
    const res =
      params.provider === "claude_code"
        ? await this.probeClaude(probeOptions)
        : await this.probeAgy(probeOptions);
    if (!res.ok) return res;

    const fetchedAtMs = this.now().getTime();
    const output: ListAgentSlashCommandsOutput = {
      supported: true,
      commands: [...res.commands],
      fetchedAt: new Date(fetchedAtMs).toISOString(),
    };
    const existing = this.cache.get(params.cacheKey);
    if (existing === undefined || params.seq >= existing.seq) {
      this.cache.set(params.cacheKey, { fetchedAtMs, seq: params.seq, output });
    }
    return { ok: true, output };
  }

  async listSlashCommands(
    input: ListAgentSlashCommandsInput,
  ): Promise<ListAgentSlashCommandsResult> {
    const target = this.resolveProbeTarget(input.agentId);
    if (target.kind === "done") return target.result;

    const nowMs = this.now().getTime();
    const isRefresh = input.refresh === true;
    if (!isRefresh) {
      const cached = this.cache.get(target.cacheKey);
      if (cached !== undefined && nowMs - cached.fetchedAtMs < SLASH_COMMANDS_CACHE_TTL_MS) {
        return { ok: true, output: cached.output };
      }
      const pending =
        this.inflightRefresh.get(target.cacheKey) ?? this.inflightNormal.get(target.cacheKey);
      if (pending !== undefined) return pending;
    } else {
      const pendingRefresh = this.inflightRefresh.get(target.cacheKey);
      if (pendingRefresh !== undefined) return pendingRefresh;
    }

    this.nextProbeSeq += 1;
    const inflightMap = isRefresh ? this.inflightRefresh : this.inflightNormal;
    const probePromise = this.runProbeAndCache({
      provider: target.provider,
      cacheKey: target.cacheKey,
      seq: this.nextProbeSeq,
      machineName: target.machineName,
      machineCode: target.machineCode,
      cwd: target.cwd,
    });
    inflightMap.set(target.cacheKey, probePromise);
    try {
      return await probePromise;
    } finally {
      if (inflightMap.get(target.cacheKey) === probePromise) {
        inflightMap.delete(target.cacheKey);
      }
    }
  }
}

export function createAgentSlashCommandsService(
  options: AgentSlashCommandsServiceOptions,
): AgentSlashCommandsService {
  return new AgentSlashCommandsServiceImpl(options);
}
