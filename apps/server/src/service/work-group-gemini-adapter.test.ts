// Gemini App 适配器：OSC 7501 状态输出；中途锁屏 / 掉登录 / 窗口不可达即刻报 blocked 并上报卡住、不重试；
// 没有合格 macOS 设备时报卡住，绝不悄悄降级为命令行版。名额见 .slots 那份。
import { StuckReportPayloadSchema, parseJson, type StuckReportPayload } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { HerdrStatusEventDataSchema } from "../adapters/herdr-types.ts";
import {
  formatGeminiAppOsc, runGeminiAppAdapter, selectGeminiAppDevice, type GeminiAppAdapterDeps, type GeminiAppAdapterResult,
} from "./work-group-gemini-adapter.ts";
import { FakeMacFleet, type MacFacts } from "./work-group-gemini-preflight-test-fixture.ts";

const OSC_PREFIX = "\u001b]7501;";
const BEL = "\u0007";
const StatusSchema = z.looseObject({ state: z.string(), app: z.literal("gemini_app"), msg: z.string().optional() });
type Status = z.infer<typeof StatusSchema>;

/** 每段 OSC 7501 都以 BEL 结尾，JSON 原样通过 HerdrStatusSchema（剥前剥后一致，没有多余字段），且 app 为 gemini_app。 */
function oscStatuses(output: string): readonly Status[] {
  const [before, ...parts] = output.split(OSC_PREFIX);
  expect(before, "OSC 序列之前不能有别的输出").toBe("");
  return parts.map((part) => {
    expect(part.indexOf(BEL), `OSC 7501 序列须以 BEL 结尾：${JSON.stringify(part)}`).toBe(part.length - BEL.length);
    const raw = parseJson(part.slice(0, -BEL.length), StatusSchema);
    expect(HerdrStatusEventDataSchema.parse({ status: raw }).status).toEqual(raw);
    return raw;
  });
}

type DriverReply = Awaited<ReturnType<GeminiAppAdapterDeps["driver"]["run"]>> | Error;

interface AdapterRun {
  readonly result: GeminiAppAdapterResult;
  readonly statuses: readonly Status[];
  readonly states: readonly string[];
  readonly stuck: readonly StuckReportPayload[];
  readonly calls: number;
}

async function runAdapter(reply: DriverReply): Promise<AdapterRun> {
  const writes: string[] = [];
  const stuck: StuckReportPayload[] = [];
  let calls = 0;
  const run = (): Promise<Exclude<DriverReply, Error>> => {
    calls += 1;
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  };
  const deps: GeminiAppAdapterDeps = {
    driver: { run }, write: (chunk) => { writes.push(chunk); }, reportStuck: (payload) => { stuck.push(payload); },
  };
  const result = await runGeminiAppAdapter(deps, { task: ".scratch/bridge/01-task-FROM-lead.md" });
  const statuses = oscStatuses(writes.join(""));
  return { result, statuses, states: statuses.map((s) => s.state), stuck, calls };
}

describe("OSC 7501 状态输出", () => {
  it.each(["idle", "working", "done", "blocked", "error"] as const)("%s：输出 ESC ] 7501 ; <json> BEL，JSON 严格符合 HerdrStatusSchema", (state) => {
    expect(oscStatuses(formatGeminiAppOsc({ state, msg: `gemini_app ${state}` }))).toEqual([
      { state, app: "gemini_app", msg: `gemini_app ${state}` },
    ]);
  });

  it("可选字段原样带上", () => {
    expect(formatGeminiAppOsc({ state: "working", kind: null, title: "Task", progress: 42, msg: "Running" })).toBe(
      '\u001b]7501;{"state":"working","app":"gemini_app","kind":null,"msg":"Running","title":"Task","progress":42}\u0007',
    );
  });
});

describe("跑一件活", () => {
  it("正常推进：先 working 后 done，不上报卡住", async () => {
    const out = await runAdapter({ ok: true, summary: "report written to .scratch/bridge/02-report-FROM-carbon.md" });
    expect(out.states).toEqual(["working", "done"]);
    expect(out.stuck).toEqual([]);
    expect(out.calls).toBe(1);
    expect(out.result.state).toBe("done");
  });

  it("驱动没给总结：done 用默认说明，结果里不带 summary", async () => {
    const out = await runAdapter({ ok: true });
    expect(out.statuses.at(-1)).toEqual({ state: "done", app: "gemini_app", msg: "gemini_app task completed" });
    expect(out.result).toEqual({ state: "done" });
  });

  it.each([
    ...["SCREEN_LOCKED", "SESSION_LOGGED_OUT", "GEMINI_WINDOW_INACCESSIBLE"].map((code) => (
      { label: `驱动报 ${code}`, code, reply: { ok: false, code, message: `${code}: simulated mid-run failure` } as const }
    )),
    {
      label: "驱动直接抛出 SESSION_LOGGED_OUT 错误", code: "SESSION_LOGGED_OUT",
      reply: new Error("SESSION_LOGGED_OUT: Gemini App signed out during the run"),
    },
  ])("运行中$label → 立即发 blocked（带错误码）并上报一次卡住，驱动只调 1 次", async ({ code, reply }) => {
    const out = await runAdapter(reply);
    expect(out.states).toEqual(["working", "blocked"]);
    expect(out.statuses.at(-1)?.msg).toContain(code);
    expect(out.calls, "绝不盲目重试").toBe(1);
    expect(out.stuck).toHaveLength(1);
    expect(StuckReportPayloadSchema.safeParse(out.stuck[0]).success, JSON.stringify(out.stuck[0])).toBe(true);
    expect(JSON.stringify(out.stuck[0])).toContain(code);
    expect(out.result).toEqual({ state: "blocked", code });
  });

  it.each([
    { label: "驱动报别的错误码", reply: { ok: false, code: "BRIDGE_IO", message: "disk full" } as const, result: { state: "error", code: "BRIDGE_IO" } },
    { label: "驱动抛出别的错误", reply: new Error("unexpected crash"), result: { state: "error" } },
  ])("$label → 发 error，不当成卡住上报", async ({ reply, result }) => {
    const out = await runAdapter(reply);
    expect(out.result).toEqual(result);
    expect(out.states).toEqual(["working", "error"]);
    expect(out.stuck).toEqual([]);
  });
});

describe("挑设备：只要四项全过的 macOS，没有就报卡住，绝不退回命令行版", () => {
  it("跳过 Linux 和锁屏的，选中四项全过的那台", async () => {
    const { checker } = new FakeMacFleet({ "linux-a": { os: "Linux" }, "mac-locked": { locked: true }, "mac-ok": {} });
    expect(await selectGeminiAppDevice({ checker }, { candidates: ["linux-a", "mac-locked", "mac-ok"] })).toEqual({
      ok: true, machine: "mac-ok", mode: "gemini_app",
    });
  });

  it.each([
    { label: "只有 Linux", devices: { "linux-a": { os: "Linux" }, "linux-b": { os: "Linux" } }, reasons: [/Linux/u, /Linux/u] },
    {
      label: "锁屏、缺 Herdr Core.app 授权、没登录的 macOS 加一台 Linux",
      devices: { "mac-locked": { locked: true }, "mac-noax": { herdrCoreAx: false }, "mac-out": { geminiLoggedIn: false }, "linux-a": { os: "Linux" } },
      reasons: [/lock/iu, /Herdr Core\.app/u, /not signed in/u, /Linux/u],
    },
    { label: "一台候选都没有", devices: {}, reasons: [] },
  ] satisfies readonly { label: string; devices: Readonly<Record<string, Partial<MacFacts>>>; reasons: readonly RegExp[] }[])(
    "$label → 报卡住，逐台写明原因", async ({ devices, reasons }) => {
    const candidates = Object.keys(devices);
    const { checker } = new FakeMacFleet(devices);
    const result = await selectGeminiAppDevice({ checker }, { candidates });
    if (result.ok) throw new Error(`unexpectedly selected ${result.machine}`);
    expect(result.kind).toBe("stuck");
    expect(result).not.toHaveProperty("mode");
    expect(result.devices.map((d) => d.machine), "每台候选设备都要列出失败原因").toEqual(candidates);
    for (const [i, reason] of reasons.entries()) expect(result.devices[i]?.message).toMatch(reason);
  });
});
