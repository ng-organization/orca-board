// 验收测试：#974（#972 对话额度 1/4）第 1 条——零 zod / @orpc 依赖的子路径导出 @orca-board/contract/session-quota-leaf。
// 在独立 Node 子进程里挂解析钩子记下每一个被加载的模块，再动态导入子路径；先拿包总入口做对照，证明钩子确实能看见 zod。
// 子进程里把叶子导出的每个纯函数都正常调一遍，只回传结果，判断在本进程里做。造数都是假会话 id、假时间。
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseJson } from "../index.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const LEAF_SPECIFIER = "@orca-board/contract/session-quota-leaf";
const FORBIDDEN_MODULE = /(?:[/\\]zod[/\\@]|zod@|@orpc|orpc\+)/u;

const NOW_ISO = "2026-12-20T10:00:00.000Z";
const SESSION_ID = "0195c8b4-7d1e-7a2b-9c3d-4e5f60718293";
const RESETS_AT = "2026-12-20T15:00:00.000Z";
const MEASURED = { status: "measured", usedPct: 23.5, resetsAt: RESETS_AT };
const RECORD = { schemaVersion: 1, sessionId: SESSION_ID, receivedAt: NOW_ISO, fiveHour: MEASURED, sevenDay: { status: "not_reported" } };
const PID_INDEX = { schemaVersion: 1, pid: 42_310, sessionId: SESSION_ID, updatedAt: NOW_ISO, procStartTicks: null };
const RESET_SEC = Date.parse(RESETS_AT) / 1000;

/** [调用标签, 导出名, 参数]：子进程按这张表逐个调用，记下返回值或抛错。 */
const CALL_PLAN: readonly (readonly [string, string, readonly unknown[]])[] = [
  ["parse", "parseSessionQuotaFromStatusLinePayload", [{ session_id: SESSION_ID, cwd: "/tmp/x", rate_limits: { five_hour: { used_percentage: 23.5, resets_at: RESET_SEC } } }, NOW_ISO]],
  ["idOk", "isValidSessionQuotaId", [SESSION_ID]],
  ["idBad", "isValidSessionQuotaId", ["../escape"]],
  ["recordOk", "validateSessionQuotaRecord", [RECORD]],
  ["recordExtra", "validateSessionQuotaRecord", [{ ...RECORD, cwd: "/tmp/x" }]],
  ["pidOk", "validateSessionQuotaPidIndex", [PID_INDEX]],
  ["pidExtra", "validateSessionQuotaPidIndex", [{ ...PID_INDEX, model: "x" }]],
  ["sameWindows", "areSessionQuotaWindowsEqual", [RECORD, { ...RECORD, receivedAt: "2026-12-20T10:05:00.000Z" }]],
  ["diffWindows", "areSessionQuotaWindowsEqual", [RECORD, { ...RECORD, fiveHour: { ...MEASURED, usedPct: 24 } }]],
  ["leakClean", "findQuotaLeakViolations", [JSON.stringify(RECORD)]],
  ["assertClean", "assertNoQuotaLeak", [JSON.stringify(RECORD)]],
  ["assertLeak", "assertNoQuotaLeak", ['{"cwd":"/home/someone/work"}']],
  ["resetPast", "isQuotaWindowReset", [MEASURED, Date.parse(RESETS_AT) + 1]],
  ["resetFuture", "isQuotaWindowReset", [MEASURED, Date.parse(RESETS_AT) - 1]],
];

const CHILD_SCRIPT = `
import { registerHooks } from "node:module";
const loaded = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    loaded.add(result.url);
    return result;
  },
});
const [specifier, planJson] = process.argv.slice(1);
const mod = await import(specifier);
const exportKinds = Object.fromEntries(Object.entries(mod).map(([name, value]) => [name, typeof value]));
const constants = Object.fromEntries(Object.entries(mod).filter(([, value]) => typeof value === "number"));
const calls = {};
for (const [label, name, args] of JSON.parse(planJson)) {
  try {
    const value = mod[name](...args);
    calls[label] = { threw: false, value: value === undefined ? null : value };
  } catch (err) {
    calls[label] = { threw: true, value: err instanceof Error ? err.name : String(err) };
  }
}
process.stdout.write(JSON.stringify({ loaded: [...loaded], exportKinds, constants, calls }));
`;

const SettledSchema = z.object({ threw: z.boolean(), value: z.unknown() });
const ChildReportSchema = z.object({
  loaded: z.array(z.string()),
  exportKinds: z.record(z.string(), z.string()),
  constants: z.record(z.string(), z.number()),
  calls: z.record(z.string(), SettledSchema),
});
type ChildReport = z.infer<typeof ChildReportSchema>;
type Settled = z.infer<typeof SettledSchema>;

async function importInChild(specifier: string, plan: readonly unknown[]): Promise<ChildReport> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "--eval", CHILD_SCRIPT, specifier, JSON.stringify(plan)],
    { cwd: REPO_ROOT, timeout: 4_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return parseJson(stdout, ChildReportSchema);
}

/** 校验函数怎么表达「通过」都认：返回记录对象 / true / { ok: true }；抛错、null、false、{ ok: false } 算拒绝。 */
function accepted(settled: Settled | undefined): boolean {
  if (settled === undefined || settled.threw) return false;
  const { value } = settled;
  if (value === null || value === false) return false;
  if (typeof value !== "object") return true;
  const flag: unknown = Reflect.get(value, "ok") ?? Reflect.get(value, "success") ?? Reflect.get(value, "valid");
  return typeof flag === "boolean" ? flag : true;
}

const LEAF_FUNCTIONS = [
  "isValidSessionQuotaId",
  "parseSessionQuotaFromStatusLinePayload",
  "validateSessionQuotaRecord",
  "validateSessionQuotaPidIndex",
  "areSessionQuotaWindowsEqual",
  "findQuotaLeakViolations",
  "assertNoQuotaLeak",
  "isQuotaWindowReset",
];

describe("#974 验收 1 零 zod / @orpc 依赖子路径导出 @orca-board/contract/session-quota-leaf", () => {
  it("#974 验收 1 对照：同一套子进程钩子导入包总入口时能看见 zod 与 @orpc（证明检测有效）", async () => {
    const report = await importInChild("@orca-board/contract", []);
    expect(report.loaded.some((url) => FORBIDDEN_MODULE.test(url))).toBe(true);
  });

  it("#974 验收 1 子进程动态导入子路径：加载模块清单不含 zod 与 @orpc，且导出齐全", async () => {
    const report = await importInChild(LEAF_SPECIFIER, []);
    expect(report.loaded.length).toBeGreaterThan(0);
    expect(report.loaded.filter((url) => FORBIDDEN_MODULE.test(url))).toEqual([]);
    expect(LEAF_FUNCTIONS.filter((name) => report.exportKinds[name] !== "function")).toEqual([]);
    expect(report.constants).toMatchObject({
      SESSION_SELF_REPORTED_QUOTA_SCHEMA_VERSION: 1,
      SESSION_QUOTA_PID_INDEX_SCHEMA_VERSION: 1,
    });
  });

  it("#974 验收 1 子进程里能正常调用全部导出的纯函数", async () => {
    const { calls } = await importInChild(LEAF_SPECIFIER, CALL_PLAN);
    expect(Reflect.get(Object(calls["parse"]?.value), "sessionId")).toBe(SESSION_ID);
    expect(calls["idOk"]).toEqual({ threw: false, value: true });
    expect(calls["idBad"]).toEqual({ threw: false, value: false });
    expect({ ok: accepted(calls["recordOk"]), extra: accepted(calls["recordExtra"]) }).toEqual({ ok: true, extra: false });
    expect({ ok: accepted(calls["pidOk"]), extra: accepted(calls["pidExtra"]) }).toEqual({ ok: true, extra: false });
    expect(calls["sameWindows"]).toEqual({ threw: false, value: true });
    expect(calls["diffWindows"]).toEqual({ threw: false, value: false });
    expect(calls["leakClean"]).toEqual({ threw: false, value: [] });
    expect(calls["assertClean"]?.threw).toBe(false);
    expect(calls["assertLeak"]?.threw).toBe(true);
    expect(calls["resetPast"]).toEqual({ threw: false, value: true });
    expect(calls["resetFuture"]).toEqual({ threw: false, value: false });
  });
});
