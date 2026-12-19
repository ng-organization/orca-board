// 验收测试：#819（#746 M1c-1）第 3、4 条——目标设备固定模型硬核对（带短时缓存）与「不同家」模型厂商判定。
// 纯内存：假的 execOnMachine 回放目标设备上模型核对命令的输出，时钟注入，不碰本机真实 herdr。设备名、模型编号都是假的。
//
// 待实现（apps/server/src/service/work-group-model-check.ts）的公开契约：
//
//   createTargetModelChecker(deps: {
//     client: Pick<HerdrClientPort, "execOnMachine">;
//     now: () => number;       // 注入时钟（毫秒）
//     ttlMs?: number;          // 缓存时长，默认如 60_000
//   }): {
//     check(input: {
//       machine: string;          // "m1" = 主控机本机（onLocalCore: true）；其他 = herdr-core 设备名（machineName）
//       program: AiProgramEntry;  // 按其 modelCheckCommand（argv 原样）在目标设备执行，输出按行一个模型编号
//       model: string;            // 角色表里的固定模型编号，须与列表某一行完全相同
//       requireVerified?: boolean; // 要求强核对：程序没声明 modelCheckCommand 时直接拒
//     }): Promise<
//       | { ok: true; verified: true }                                       // 核对通过（结果按 machine + program.id + modelCheckCommand 缓存 ttlMs）
//       | { ok: true; verified: false; reason: "no_model_check_command" }    // 没核对命令且未要求强核对：显式标明未核对
//       | { ok: false; reason: string; message: string }                     // 拒绝；message 含目标设备、AI 程序 id、模型编号
//     >;
//   };
//   // 拒绝时直接抛错（message 同样含三者）也算拒绝；失败结果一律不缓存。
//
//   evaluateVendorDifference(input: {
//     role: Pick<RoleEntry, "id" | "aiProgram" | "model" | "mustDifferVendorFrom">;
//     peers: readonly { roleId: string; aiProgram: string; model: string }[];  // 已有同行角色实例所用模型
//     programs: readonly AiProgramEntry[];   // 已配置的 AI 程序（按 resolveModelVendor 只看模型厂商）
//     availableVendors: readonly string[];   // 当前环境可用的模型厂商
//   }): | { ok: true; degradedToSameVendor: boolean; warning?: string }   // 降级时 warning 写明原因
//       | { ok: false; reason: string; message: string };
import { AiProgramEntrySchema } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";

// ───────── 按约定对齐：只改这一节 ─────────
const MODULE = "./work-group-model-check.ts";
async function exported(name: string): Promise<(...args: unknown[]) => Promise<unknown>> {
  const url = new URL(MODULE, import.meta.url);
  const loaded: unknown = await import(url.href).catch((err: unknown) => {
    throw new Error(`#819 待实现：apps/server/src/service/work-group-model-check.ts 加载失败（缺 ${name}）：${String(err)}`);
  });
  const fn: unknown = typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, name) : undefined;
  if (typeof fn !== "function") throw new Error(`${name} 没有从 ${MODULE} 导出`);
  return async (...args) => { const out: unknown = await Promise.resolve(Reflect.apply(fn, undefined, args)); return out; };
}
// ─────────────────────────────────────────

const REMOTE = "devbox";
const AGY = AiProgramEntrySchema.parse({ id: "agy", mode: "cli", adapter: "builtin:agy", modelCheckCommand: ["agy", "models", "--plain"], modelVendorRules: { gemini: "google", claude: "anthropic" } });
const CLAUDE = AiProgramEntrySchema.parse({ id: "claude_code", mode: "cli", adapter: "builtin:claude_code", modelCheckCommand: ["claude-model-list"], modelVendorRules: { claude: "anthropic" } });
const CUSTOM = AiProgramEntrySchema.parse({ id: "local_llm", mode: "cli", adapter: "custom", command: ["local-llm"], modelVendorRules: { llama: "meta" } });
const LIST = "gemini-3-pro\ngemini-3-flash\nclaude-sonnet-4-6\n";

type ExecReply = { readonly code?: number | null; readonly stdout?: string; readonly timedOut?: boolean } | Error;
interface Outcome { readonly ok: boolean; readonly verified: unknown; readonly degraded: unknown; readonly note: string; readonly message: string }

const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

async function settle(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    const raw = await run();
    const note = [field(raw, "warning"), field(raw, "reason"), field(raw, "message")].map(text).find((s) => s.trim().length > 0) ?? "";
    return { ok: field(raw, "ok") === true, verified: field(raw, "verified"), degraded: field(raw, "degradedToSameVendor"), note, message: text(field(raw, "message")) };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, verified: undefined, degraded: undefined, note: message, message };
  }
}

function fakeClient(reply: () => ExecReply): { readonly client: Pick<HerdrClientPort, "execOnMachine">; readonly calls: RemoteExecParams[] } {
  const calls: RemoteExecParams[] = [];
  const client: Pick<HerdrClientPort, "execOnMachine"> = {
    execOnMachine: (p) => {
      calls.push(p);
      const r = reply();
      if (r instanceof Error) return Promise.reject(r);
      const code = r.code === undefined ? 0 : r.code;
      return Promise.resolve(fakeHcExecResult({ code, stdout: r.stdout ?? "", stderr: code === 0 ? "" : "error: simulated", timedOut: r.timedOut === true }));
    },
  };
  return { client, calls };
}

interface CheckInput { readonly machine: string; readonly program: unknown; readonly model: string; readonly requireVerified?: boolean }

async function makeChecker(reply: () => ExecReply, ttlMs?: number): Promise<{ readonly clock: { now: number }; readonly calls: RemoteExecParams[]; readonly check: (input: CheckInput) => Promise<Outcome> }> {
  const create = await exported("createTargetModelChecker");
  const clock = { now: 0 };
  const fake = fakeClient(reply);
  const checker = await create({ client: fake.client, now: () => clock.now, ...(ttlMs === undefined ? {} : { ttlMs }) });
  const checkFn = field(checker, "check");
  if (typeof checkFn !== "function") throw new Error("createTargetModelChecker 的返回值没有 check 方法");
  const check = (input: CheckInput): Promise<Outcome> => settle(async () => { const out: unknown = await Promise.resolve(Reflect.apply(checkFn, checker, [input])); return out; });
  return { clock, calls: fake.calls, check };
}

const mentionsAll = (message: string, parts: readonly string[]): boolean => parts.every((p) => message.includes(p));

describe("#819 第 3 条 目标设备固定模型硬核对与短时缓存", () => {
  it("#819 第 3 条 按 AI 程序表 modelCheckCommand 原样 argv 在目标设备执行（远端 machineName / 本机 onLocalCore），固定模型在列表中 → 通过", async () => {
    const { check, calls } = await makeChecker(() => ({ stdout: LIST }));
    expect(await check({ machine: REMOTE, program: AGY, model: "gemini-3-pro" })).toMatchObject({ ok: true, verified: true });
    expect(calls[0]).toMatchObject({ machineName: REMOTE, argv: ["agy", "models", "--plain"] });
    expect(calls[0]?.onLocalCore).not.toBe(true);
    expect(await check({ machine: "m1", program: AGY, model: "claude-sonnet-4-6" })).toMatchObject({ ok: true, verified: true });
    expect(calls[1]).toMatchObject({ onLocalCore: true, argv: ["agy", "models", "--plain"] });
    expect(calls).toHaveLength(2);
  });

  it("#819 第 3 条 TTL 内同设备同程序二次核对不重复发 machine.exec；过期后重新查；换设备、换程序各查各的", async () => {
    const { check, calls, clock } = await makeChecker(() => ({ stdout: LIST }), 30_000);
    const results = [await check({ machine: REMOTE, program: AGY, model: "gemini-3-pro" })];
    clock.now = 29_000;
    results.push(await check({ machine: REMOTE, program: AGY, model: "gemini-3-pro" }), await check({ machine: REMOTE, program: AGY, model: "gemini-3-flash" }));
    expect(calls).toHaveLength(1);
    clock.now = 31_000;
    results.push(await check({ machine: REMOTE, program: AGY, model: "gemini-3-pro" }));
    expect(calls).toHaveLength(2);
    results.push(await check({ machine: "m1", program: AGY, model: "gemini-3-pro" }), await check({ machine: REMOTE, program: CLAUDE, model: "claude-sonnet-4-6" }));
    expect(calls).toHaveLength(4);
    expect(results.map((r) => r.ok)).toEqual([true, true, true, true, true, true]);
  });

  it("#819 第 3 条 列表里查不到（只是前缀相近也不算）→ 拒绝，报错含目标设备、AI 程序、模型编号；失败不缓存，再查会重发", async () => {
    const { check, calls } = await makeChecker(() => ({ stdout: "gemini-3-pro-preview\ngemini-3-flash\n" }));
    const first = await check({ machine: REMOTE, program: AGY, model: "gemini-3-pro" });
    expect(first.ok).toBe(false);
    expect(mentionsAll(first.message, [REMOTE, "agy", "gemini-3-pro"])).toBe(true);
    expect((await check({ machine: REMOTE, program: AGY, model: "gemini-3-pro" })).ok).toBe(false);
    expect(calls).toHaveLength(2);
  });

  const FAILURES: readonly { readonly label: string; readonly reply: () => ExecReply }[] = [
    { label: "命令非零退出（哪怕输出里有该模型）", reply: () => ({ code: 1, stdout: LIST }) },
    { label: "命令超时", reply: () => ({ code: null, timedOut: true, stdout: LIST }) },
    { label: "设备不可达（execOnMachine 抛错）", reply: () => new Error("machine_unreachable") },
    { label: "命令返回空列表", reply: () => ({ stdout: "\n  \n" }) },
  ];

  it.each(FAILURES)("#819 第 3 条 $label → 明确拒绝，报错含目标设备、AI 程序、模型编号，不缓存失败", async ({ reply }) => {
    const { check, calls } = await makeChecker(reply);
    const outcomes = [await check({ machine: REMOTE, program: AGY, model: "gemini-3-pro" }), await check({ machine: REMOTE, program: AGY, model: "gemini-3-pro" })];
    expect(outcomes.map((o) => o.ok)).toEqual([false, false]);
    expect(outcomes.every((o) => mentionsAll(o.message, [REMOTE, "agy", "gemini-3-pro"]))).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("#819 第 3 条 程序没声明 modelCheckCommand → 不发 machine.exec；要求强核对时拒绝；不要求时要么拒、要么显式 verified: false，绝不报成已核对通过", async () => {
    const { check, calls } = await makeChecker(() => ({ stdout: "llama-4-70b\n" }));
    expect((await check({ machine: REMOTE, program: CUSTOM, model: "llama-4-70b", requireVerified: true })).ok).toBe(false);
    const loose = await check({ machine: REMOTE, program: CUSTOM, model: "llama-4-70b" });
    expect(loose.ok && loose.verified !== false).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

const TWO_VENDORS = { programs: [AGY, CLAUDE], availableVendors: ["anthropic", "google"] };
const ONE_VENDOR = { programs: [CLAUDE], availableVendors: ["anthropic"] };
const reviewer = (aiProgram: string, model: string): Record<string, unknown> => ({ id: "reviewer", aiProgram, model, mustDifferVendorFrom: ["worker"] });
const peer = (roleId: string, aiProgram: string, model: string): Record<string, string> => ({ roleId, aiProgram, model });

async function judge(input: Record<string, unknown>): Promise<Outcome> {
  const evaluate = await exported("evaluateVendorDifference");
  return settle(() => evaluate(input));
}

describe("#819 第 4 条 「不同家」只按模型厂商判定与单厂商降级标记", () => {
  it("#819 第 4 条 厂商不同 → 通过，degradedToSameVendor: false（同一 AI 程序跑不同厂商模型也算不同家；只对照 mustDifferVendorFrom 里列的角色）", async () => {
    expect(await judge({ ...TWO_VENDORS, role: reviewer("agy", "gemini-3-pro"), peers: [peer("worker", "agy", "claude-sonnet-4-6")] }))
      .toMatchObject({ ok: true, degraded: false });
    const peers = [peer("worker", "agy", "gemini-3-pro"), peer("dispatcher", "claude_code", "claude-sonnet-4-6")];
    expect(await judge({ ...TWO_VENDORS, role: reviewer("claude_code", "claude-opus-4-6"), peers })).toMatchObject({ ok: true, degraded: false });
  });

  it("#819 第 4 条 两个不同 AI 程序跑同一厂商的模型仍判同家；环境里有 ≥ 2 家厂商 → 必须拒绝，绝不静默降级", async () => {
    const result = await judge({ ...TWO_VENDORS, role: reviewer("agy", "claude-opus-4-6"), peers: [peer("worker", "claude_code", "claude-sonnet-4-6")] });
    expect(result.ok).toBe(false);
    expect(result.degraded).not.toBe(true);
    expect(result.note.length).toBeGreaterThan(0);
  });

  it("#819 第 4 条 只装了一家厂商、同家不同模型 → 放行并标 degradedToSameVendor: true，附醒目原因", async () => {
    const result = await judge({ ...ONE_VENDOR, role: reviewer("claude_code", "claude-opus-4-6"), peers: [peer("worker", "claude_code", "claude-sonnet-4-6")] });
    expect(result).toMatchObject({ ok: true, degraded: true });
    expect(result.note.trim().length).toBeGreaterThan(0);
  });

  it("#819 第 4 条 只装了一家厂商、连模型都完全相同 → 拒绝", async () => {
    const result = await judge({ ...ONE_VENDOR, role: reviewer("claude_code", "claude-sonnet-4-6"), peers: [peer("worker", "claude_code", "claude-sonnet-4-6")] });
    expect(result.ok).toBe(false);
    expect(result.degraded).not.toBe(true);
  });
});
