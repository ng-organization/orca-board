// 验收测试：#770（#738 额度页 4/5）第 4 条——给 #737 用的「这个 AI 用哪个号」三级认法。纯内存：
// 喂配置里的 [accounts] 短名表、工具上报的 runningInstances（pid → 编号）、本机进程表，看认出哪个号。
// ① 终端标签 orca.account 里的短名查本机（m1）表得编号；② 没标签时 runningInstances 的 pid 落在终端进程树里；
// ③ 都没有返回 null，绝不拿工具全局 active 去猜。只用假编号、假短名、假 pid。
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly startTimeTicks: number | null;
}

/** 照 #770 写的入参：provider、accountLabel（终端标签 orca.account 的值）、terminalPid、processTree（本机进程表）。 */
interface ResolveInput {
  readonly provider: "claude_code" | "agy" | "codex";
  readonly accountLabel: string | null;
  readonly terminalPid: number | null;
  readonly processTree: readonly ProcessRow[];
}

/** 认号要的本机上下文：配置里的 [accounts] 表、本机机器 id、该程序工具上报的 runningInstances 和工具全局 active。 */
interface ResolveContext {
  readonly accounts: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>>;
  readonly machineId: string;
  readonly runningInstances: readonly { readonly pid: number; readonly accountNumber: number }[];
  readonly activeAccountNumber: number;
}

// ───────── 按约定对齐：只改这一节 ─────────
/** 导出纯函数 resolveAgentQuotaAccount 的模块（和本测试同在 service/；#770 范围里写的是 quota-service.ts，按实情留一个或改名）。 */
const CANDIDATE_MODULES: readonly string[] = ["./quota-resolve-account.ts", "./quota-service.ts"];

async function loadResolver(): Promise<unknown> {
  for (const candidate of CANDIDATE_MODULES) {
    const url = new URL(candidate, import.meta.url);
    if (!existsSync(url)) continue;
    const mod: unknown = await import(url.href);
    const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, "resolveAgentQuotaAccount") : undefined;
    if (typeof fn === "function") return fn;
  }
  throw new Error(`resolveAgentQuotaAccount is not exported from ${CANDIDATE_MODULES.join(" / ")} (apps/server/src/service/)`);
}

/** 第一个参数带齐入参和本机上下文的全部字段；实现若把本机上下文单列成第二个参数，也能读到。 */
async function resolveAccount(input: ResolveInput, context: ResolveContext): Promise<unknown> {
  const fn = await loadResolver();
  if (typeof fn !== "function") throw new Error("resolveAgentQuotaAccount is not a function");
  const result: unknown = Reflect.apply(fn, undefined, [{ ...input, ...context }, context]);
  return await Promise.resolve(result);
}
// ─────────────────────────────────────────

/** 认号结果统一成编号字符串（字符串、数字、带 accountId 的对象都认）；认不出是 null。 */
function accountIdOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return String(value);
  const id: unknown = typeof value === "object" ? Reflect.get(value, "accountId") : undefined;
  return typeof id === "string" || typeof id === "number" ? String(id) : `<unrecognized ${JSON.stringify(value)}>`;
}

const TERMINAL_PID = 7_100;
const OTHER_TERMINAL_PID = 7_200;
const IDLE_TERMINAL_PID = 7_300;

/** 本机进程表：7100 这个终端下面套了两层（7102 是正在跑的 agy）；7200 是另一个终端，下面也有一个 agy；7300 下面什么都没有。 */
const PROCESS_TABLE: readonly ProcessRow[] = [
  { pid: TERMINAL_PID, ppid: 1, startTimeTicks: null },
  { pid: 7_101, ppid: TERMINAL_PID, startTimeTicks: null },
  { pid: 7_102, ppid: 7_101, startTimeTicks: null },
  { pid: OTHER_TERMINAL_PID, ppid: 1, startTimeTicks: null },
  { pid: 7_201, ppid: OTHER_TERMINAL_PID, startTimeTicks: null },
  { pid: IDLE_TERMINAL_PID, ppid: 1, startTimeTicks: null },
];

const ACCOUNTS: ResolveContext["accounts"] = {
  m1: {
    claude_code: { "claude-main": "1", "claude-ultra": "2" },
    agy: { "agy-lead": "1", "agy-worker": "2", "agy-third-party": "3" },
  },
  m2: { agy: { "agy-remote": "4" } },
};

/** 工具全局 active 一律是 1 号（拿来证明认号不看它）。 */
function contextFor(provider: ResolveInput["provider"]): ResolveContext {
  const agyInstances = [
    { pid: 7_102, accountNumber: 3 },
    { pid: 7_201, accountNumber: 2 },
  ];
  return { accounts: ACCOUNTS, machineId: "m1", runningInstances: provider === "agy" ? agyInstances : [], activeAccountNumber: 1 };
}

async function resolveFor(input: ResolveInput): Promise<string | null> {
  return accountIdOf(await resolveAccount(input, contextFor(input.provider)));
}

describe("#770 第 4 条 三级认号", () => {
  it("#770 第 4 条 ① 终端标签 orca.account 的短名在本机表里有编号 → 返回该编号（即使工具 active 是别的号、进程树里另有实例）", async () => {
    expect(await resolveFor({ provider: "agy", accountLabel: "agy-worker", terminalPid: TERMINAL_PID, processTree: PROCESS_TABLE })).toBe("2");
    expect(await resolveFor({ provider: "claude_code", accountLabel: "claude-ultra", terminalPid: null, processTree: [] })).toBe("2");
  });

  it("#770 第 4 条 ② 没有标签、runningInstances 里某个 pid 落在终端进程树内 → 返回它对应的编号", async () => {
    expect(await resolveFor({ provider: "agy", accountLabel: null, terminalPid: TERMINAL_PID, processTree: PROCESS_TABLE })).toBe("3");
    expect(await resolveFor({ provider: "agy", accountLabel: null, terminalPid: OTHER_TERMINAL_PID, processTree: PROCESS_TABLE })).toBe("2");
  });

  it("#770 第 4 条 ③ 两级都认不出 → 返回 null，绝不回落到工具 active（1 号）", async () => {
    expect(await resolveFor({ provider: "agy", accountLabel: null, terminalPid: IDLE_TERMINAL_PID, processTree: PROCESS_TABLE })).toBeNull();
    expect(await resolveFor({ provider: "agy", accountLabel: null, terminalPid: null, processTree: PROCESS_TABLE })).toBeNull();
    expect(await resolveFor({ provider: "agy", accountLabel: "agy-remote", terminalPid: IDLE_TERMINAL_PID, processTree: PROCESS_TABLE })).toBeNull();
    expect(await resolveFor({ provider: "claude_code", accountLabel: null, terminalPid: TERMINAL_PID, processTree: PROCESS_TABLE })).toBeNull();
  });
});
