import { LOCAL_MACHINE_CODE, type AgentProvider, type ListQuotaOutput, type MachineCode } from "@orca-board/contract";
import type { AgentQuotaRuntimeView } from "./quota-agent.ts";
import type { QuotaService } from "./quota-service.ts";

export const FETCHED_AT = "2026-12-19T12:00:00Z";

/** Board that knows a single agent; every other id resolves to null. */
export function stubBoard(params: {
  readonly agentId: string;
  readonly provider: AgentProvider;
  readonly machineCode?: MachineCode;
  readonly labels?: Readonly<Record<string, string>>;
  readonly argv?: readonly string[];
  readonly pid?: number;
}): { getAgentRuntime(agentId: string): AgentQuotaRuntimeView | null } {
  return {
    getAgentRuntime: (id) =>
      id === params.agentId
        ? {
            summary: { provider: params.provider, machineCode: params.machineCode ?? LOCAL_MACHINE_CODE },
            terminal: { labels: { ...params.labels }, argv: [...(params.argv ?? [])], pid: params.pid ?? 100, foreground: null, created_ms: 0 },
          }
        : null,
  };
}

/** Quota service returning a fixed output and a fixed account attribution. */
export function stubQuotaService(output: ListQuotaOutput, accountId: string | null): QuotaService {
  return {
    listQuota: () => Promise.resolve(output),
    resolveAgentQuotaAccount: () => accountId,
    dispose: () => undefined,
  };
}
