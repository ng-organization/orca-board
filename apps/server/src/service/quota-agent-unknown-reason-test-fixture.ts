// 单个 AI 的额度「没查到」测试共用：假的额度服务（账号认成谁由测试给），自报文件是临时目录里的真文件，用真的 createSessionQuotaStore 读。
// 终端里两层进程：zsh（TERMINAL_PID）下面一个 claude（CLAUDE_PID）。不起子进程，不碰本机的真工具和真数据。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema, GetAgentQuotaOutputSchema, LOCAL_MACHINE_CODE, MachineCodeSchema,
  type AgentProvider, type GetAgentQuotaOutput, type QuotaProvider, type QuotaProviderGroup, type QuotaUnavailableReason,
} from "@orca-board/contract";
import { CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME, CLAUDE_SESSION_QUOTA_DIR_NAME } from "@orca-board/host-runtime";
import { resolveAgentQuota } from "./quota-agent.ts";
import { createSessionQuotaStore } from "./quota-session-store.ts";

const NOW = "2026-12-23T12:00:00.000Z";
export const NOW_MS = Date.parse(NOW);
/** 终端一小时前起的：索引早于它就是别的进程留下的旧文件。 */
export const TERMINAL_CREATED_MS = NOW_MS - 60 * 60_000;
const TERMINAL_PID = 4_100;
export const CLAUDE_PID = 4_101;
export const ACCOUNT_LABEL = "secret-account";

/** 额度命令正常。唯一的账号是工具的当前账号，用得很满：回包里出现它就是拿来猜了。 */
export function healthyPool(provider: QuotaProvider): QuotaProviderGroup {
  return {
    provider, status: "ok", unavailableReason: null, dataUpdatedAt: NOW,
    accounts: [{
      accountId: "1", slotNumber: 1, shortName: "active-one", active: true, disabled: false, planLabel: "Max",
      fiveHour: { status: "measured", usedPct: 96, resetsAt: null }, sevenDay: { status: "measured", usedPct: 97, resetsAt: null },
      extraPools: [], status: "ok", unavailableReason: null, dataUpdatedAt: NOW, lastKnownAt: null, retryAt: null,
    }],
  };
}

export function failedPool(provider: QuotaProvider, reason: QuotaUnavailableReason): QuotaProviderGroup {
  return { provider, status: "unavailable", unavailableReason: reason, dataUpdatedAt: null, accounts: [] };
}

/** 一份合格的自报文件的内容：一分钟前收到，两个窗口都有数。 */
export function selfReportText(sessionId: string, used: { readonly fiveHour: number; readonly sevenDay: number }, nowMs: number): string {
  const window = (usedPct: number): object => ({ status: "measured", usedPct, resetsAt: new Date(nowMs + 2 * 60 * 60_000).toISOString() });
  const receivedAt = new Date(nowMs - 60_000).toISOString();
  return JSON.stringify({ schemaVersion: 1, sessionId, receivedAt, fiveHour: window(used.fiveHour), sevenDay: window(used.sevenDay) });
}

export interface QuotaQuestion {
  readonly provider?: AgentProvider;
  /** 这个 AI 在另一台电脑上。 */
  readonly remote?: boolean;
  readonly labeled?: boolean;
  /** 额度命令的结果；不给就是正常。 */
  readonly pool?: QuotaProviderGroup;
  /** 账号标签或进程号认出来的账号编号；不给就是认不出。 */
  readonly identifiedAs?: string;
  /** 对话服务定位到的当前对话。 */
  readonly currentSession?: string;
}

export interface QuotaDesk {
  readonly stateDir: string;
  readonly sessionFile: (sessionId: string) => string;
  /** 按原样写这段对话的自报文件，不检查内容。 */
  readonly writeRaw: (sessionId: string, text: string) => void;
  /** 放一份合格的自报：5 小时 42%、7 天 17%。 */
  readonly report: (sessionId: string) => void;
  /** 终端里那个 claude 进程的索引指向这段对话。 */
  readonly pointClaudeAt: (sessionId: string, extra?: Readonly<Record<string, unknown>>) => void;
  readonly ask: (question?: QuotaQuestion) => Promise<GetAgentQuotaOutput>;
  /** 到现在问过几次额度命令的结果。 */
  readonly poolReads: () => number;
  /** 后台记的警告，每条是事件名加字段的原文。 */
  readonly warnings: readonly string[];
}

const desks: string[] = [];

export function removeQuotaDesks(): void {
  for (const dir of desks.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function createQuotaDesk(): QuotaDesk {
  const stateDir = mkdtempSync(join(tmpdir(), "orca-quota-unknown-"));
  desks.push(stateDir);
  const quotaDir = join(stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME);
  const byPidDir = join(quotaDir, CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME);
  mkdirSync(byPidDir, { recursive: true, mode: 0o700 });
  const sessionQuotaStore = createSessionQuotaStore({ stateDir });
  const sessionFile = (sessionId: string): string => join(quotaDir, `${sessionId}.json`);
  const warnings: string[] = [];
  let reads = 0;
  const ask = async (question: QuotaQuestion = {}): Promise<GetAgentQuotaOutput> => {
    const provider = question.provider ?? "claude_code";
    const machineCode = question.remote === true ? MachineCodeSchema.parse("m2") : LOCAL_MACHINE_CODE;
    const pool = question.pool ?? healthyPool(provider === "other" ? "claude_code" : provider);
    const result = await resolveAgentQuota({
      quotaService: {
        listQuota: () => {
          reads += 1;
          return Promise.resolve({ fetchedAt: NOW, cacheTtlSeconds: 180, nextManualRefreshAt: null, providers: [pool] });
        },
        resolveAgentQuotaAccount: () => question.identifiedAs ?? null,
        listLocalProcesses: () => Promise.resolve([
          { pid: TERMINAL_PID, ppid: 1, startTimeTicks: 11, comm: "zsh" }, { pid: CLAUDE_PID, ppid: TERMINAL_PID, startTimeTicks: 22, comm: "claude" },
        ]),
        dispose: () => undefined,
      },
      boardService: {
        getAgentRuntime: () => ({
          summary: { provider, machineCode },
          terminal: {
            labels: question.labeled === true ? { "orca.account": ACCOUNT_LABEL } : {}, argv: ["claude"], pid: TERMINAL_PID, foreground: null,
            created_ms: TERMINAL_CREATED_MS,
          },
        }),
      },
      sessionQuotaStore,
      getCurrentSessionId: () => question.currentSession ?? null,
      logger: { warn: (event, fields) => { warnings.push(JSON.stringify([event, fields])); } },
      input: { agentId: AgentIdSchema.parse(`${machineCode}:t1`) },
      now: () => new Date(NOW_MS),
    });
    if (!result.ok) throw new Error(`resolveAgentQuota failed: ${result.code}`);
    const issues = GetAgentQuotaOutputSchema.safeParse(result.output).error?.issues ?? [];
    if (issues.length > 0) throw new Error(`output breaks the contract: ${JSON.stringify(issues)}`);
    return result.output;
  };
  const writeRaw = (sessionId: string, text: string): void => { writeFileSync(sessionFile(sessionId), text, { encoding: "utf8", mode: 0o600 }); };
  return {
    stateDir, sessionFile, warnings, ask, writeRaw, poolReads: () => reads,
    report: (sessionId) => { writeRaw(sessionId, selfReportText(sessionId, { fiveHour: 42, sevenDay: 17 }, NOW_MS)); },
    pointClaudeAt: (sessionId, extra) => {
      const index = { schemaVersion: 1, pid: CLAUDE_PID, sessionId, updatedAt: NOW, procStartTicks: null, ...extra };
      writeFileSync(join(byPidDir, `${String(CLAUDE_PID)}.json`), JSON.stringify(index), { encoding: "utf8", mode: 0o600 });
    },
  };
}
