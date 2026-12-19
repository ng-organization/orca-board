// 验收测试：#862（#746 M5 / #783 第 ④ 块）第 3、4、5 条——内置 gemini_app 适配的 OSC 7501 状态、中途锁屏 / 掉登录 /
// 窗口不可达即刻 blocked 并上报「卡住了」（不重试）、单名额 FIFO 排队与 project / resource 两层并存（接真后台 orca-slots），
// 以及没有合格 macOS 设备时直接报卡住、绝不悄悄降级为命令行版。设备名、项目号、路径都是假的。
//
// 待实现（apps/server/src/service/work-group-gemini-adapter.ts）的公开契约：
//
//   formatGeminiAppOsc(status: { state: "idle" | "working" | "done" | "blocked" | "error"; msg?: string;
//                                kind?: string | null; title?: string; progress?: number | null }): string;
//     // 返回 "\u001b]7501;" + JSON + "\u0007"；JSON 字段严格符合 herdr-core HerdrStatusSchema，app 恒为 "gemini_app"
//
//   runGeminiAppAdapter(deps: {
//     driver: { run(input: { task: string }): Promise<{ ok: true; summary?: string } | { ok: false; code: string; message: string }> };
//       // 对接 gemini_ctl.py / 文件桥；也可能直接抛错，message 以错误码开头（如 "SESSION_LOGGED_OUT: …"）
//     write(chunk: string): void;                                        // 往本终端输出，OSC 7501 序列写这里
//     reportStuck(payload: StuckReportPayload): void | Promise<void>;    // 往上报「卡住了」（@orca-board/contract）
//   }, input: { task: string }): Promise<{ state: "done" | "blocked" | "error"; code?: string }>;
//     // 开跑先发 working；驱动成功发 done。驱动报 SCREEN_LOCKED / SESSION_LOGGED_OUT / GEMINI_WINDOW_INACCESSIBLE
//     // （返回或抛出）时立刻发 blocked（状态 JSON 里带错误码）并 reportStuck 一次（内容带错误码与修法），驱动只调 1 次。
//
//   geminiAppSlotScope(machineId: string, accountAlias?: string): string;
//     // "resource:<machineId>:gemini_app"；带账号时 "resource:<machineId>:gemini_app:<accountAlias>"
//
//   acquireGeminiAppSlots(slots: SlotPort, input: { projectId: string; machineId: string; accountAlias?: string;
//                                                  holder: string; projectLimit?: number }): Promise<{ status: "acquired" | "queued" }>;
//   releaseGeminiAppSlots(slots: SlotPort, input: { projectId: string; machineId: string; accountAlias?: string; holder: string }): Promise<unknown>;
//     // 同时占 project:<projectId>（上限 projectLimit）与 geminiAppSlotScope(machineId, accountAlias)（默认上限 1）两层，
//     // 两层都拿到才是 acquired，否则 queued；释放两层都放。SlotPort 是主控机 orca-slots 的申请 / 释放：
//     //   { acquire(input: { scope: string; holder: string; limit?: number }): Promise<{ scope; holder; status: "acquired" | "queued"; position }>;
//     //     release(input: { scope: string; holder: string }): Promise<unknown> }
//
//   selectGeminiAppDevice(deps: { checker: { check(input: { machine: string }): Promise<GeminiAppPreflightResult> } },
//                         input: { candidates: readonly string[] }):
//     Promise<{ ok: true; machine: string; mode: "gemini_app" }
//           | { ok: false; kind: "stuck"; devices: readonly { machine: string; /* 各项失败原因与引导 */ }[]; message: string }>;
//     // 只选预检 ok: true 的设备（按 candidates 顺序取第一个）；一台都没有时返回 stuck，绝不出现 mode: "cli"。
import { StuckReportPayloadSchema, parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { HerdrStatusEventDataSchema } from "../adapters/herdr-types.ts";
import type { RunningServer } from "../index.ts";
import {
  PROJECT_ID, acquire, boot, createHarness, expectSlot, okJson, release, runCleanups, slotView, type Harness,
} from "./work-groups-805-test-fixture.ts";
import { exportedFn, fakeFleet, field, list, loadOptionalModule } from "./work-groups-862-test-fixture.ts";

// ───────── 按约定对齐：只改这一节 ─────────
const ADAPTER = "service/work-group-gemini-adapter.ts";
const PREFLIGHT = "service/work-group-gemini-preflight.ts";
// ─────────────────────────────────────────

afterEach(runCleanups);

const OSC_PREFIX = "\u001b]7501;";
const BEL = "\u0007";
const STATES: readonly string[] = ["idle", "working", "done", "blocked", "error"];
const STUCK_CODES: readonly string[] = ["SCREEN_LOCKED", "SESSION_LOGGED_OUT", "GEMINI_WINDOW_INACCESSIBLE"];
const PROJECT_SCOPE = `project:${PROJECT_ID}`;
const TASK = ".scratch/bridge/862-01-task-FROM-lead.md";

const adapterFn = async (name: string): Promise<(...args: unknown[]) => Promise<unknown>> =>
  exportedFn(await loadOptionalModule(ADAPTER), name);

/** 一段 OSC 7501 的 JSON：须原样通过 HerdrStatusSchema（多出的字段会被剥掉，所以要求剥前剥后一致），且 app 为 gemini_app。 */
function strictStatus(json: string): unknown {
  const raw = parseJson(json, z.unknown());
  const parsed = HerdrStatusEventDataSchema.parse({ status: raw }).status;
  expect(parsed, `OSC 7501 JSON 须严格符合 HerdrStatusSchema：${json}`).toEqual(raw);
  expect(field(raw, "app")).toBe("gemini_app");
  return raw;
}

function oscStatuses(output: string): readonly unknown[] {
  return output.split(OSC_PREFIX).slice(1).map((part) => {
    const end = part.indexOf(BEL);
    expect(end, `OSC 7501 序列须以 BEL 结尾：${JSON.stringify(part)}`).toBeGreaterThanOrEqual(0);
    return strictStatus(part.slice(0, end));
  });
}

type DriverReply = { readonly ok: true; readonly summary: string } | { readonly ok: false; readonly code: string; readonly message: string } | Error;

async function runAdapter(reply: DriverReply): Promise<{ readonly result: unknown; readonly states: readonly unknown[]; readonly statuses: readonly unknown[]; readonly stuck: readonly unknown[]; readonly calls: number }> {
  const run = await adapterFn("runGeminiAppAdapter");
  const writes: string[] = [];
  const stuck: unknown[] = [];
  let calls = 0;
  const driver = { run: (): Promise<DriverReply> => { calls += 1; return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply); } };
  const deps = { driver, write: (chunk: string): void => { writes.push(chunk); }, reportStuck: (payload: unknown): void => { stuck.push(payload); } };
  const result = await run(deps, { task: TASK });
  const statuses = oscStatuses(writes.join(""));
  return { result, states: statuses.map((s) => field(s, "state")), statuses, stuck, calls };
}

describe("#862 第 3 条 OSC 7501 输出与中途锁屏 / 掉登录即刻 blocked", () => {
  it.each(STATES)("#862 第 3 条 formatGeminiAppOsc(%s) 输出 ESC ] 7501 ; <json> BEL，JSON 严格符合 HerdrStatusSchema 且 app 为 gemini_app", async (state) => {
    const format = await adapterFn("formatGeminiAppOsc");
    const seq = await format({ state, msg: `gemini_app ${state}` });
    expect(typeof seq).toBe("string");
    const text = typeof seq === "string" ? seq : "";
    expect(text.startsWith(OSC_PREFIX), JSON.stringify(text)).toBe(true);
    expect(text.endsWith(BEL), JSON.stringify(text)).toBe(true);
    const status = strictStatus(text.slice(OSC_PREFIX.length, -BEL.length));
    expect(status).toMatchObject({ state, app: "gemini_app" });
  });

  it("#862 第 3 条 正常推进：先 working 后 done，不发 blocked / error，不上报卡住", async () => {
    const out = await runAdapter({ ok: true, summary: "report written to .scratch/bridge/862-02-report-FROM-carbon.md" });
    expect(out.states.length).toBeGreaterThanOrEqual(2);
    expect(out.states.at(-1)).toBe("done");
    expect(out.states.indexOf("working")).toBeGreaterThanOrEqual(0);
    expect(out.states.indexOf("working")).toBeLessThan(out.states.lastIndexOf("done"));
    expect(out.states.filter((s) => s === "blocked" || s === "error")).toEqual([]);
    expect(out.stuck).toEqual([]);
    expect(out.calls).toBe(1);
    expect(field(out.result, "state")).toBe("done");
  });

  it.each(STUCK_CODES)("#862 第 3 条 运行中驱动报 %s → 立即发 blocked（带错误码）并上报一次结构化 stuck，驱动只调 1 次（重试 0 次）", async (code) => {
    const out = await runAdapter({ ok: false, code, message: `${code}: simulated mid-run failure` });
    expect(out.states).toContain("working");
    expect(out.states.at(-1)).toBe("blocked");
    expect(out.states).not.toContain("done");
    expect(JSON.stringify(out.statuses.at(-1))).toContain(code);
    expect(out.calls, "绝不盲目重试").toBe(1);
    expect(out.stuck).toHaveLength(1);
    expect(StuckReportPayloadSchema.safeParse(out.stuck[0]).success, JSON.stringify(out.stuck[0])).toBe(true);
    expect(JSON.stringify(out.stuck[0])).toContain(code);
    expect(out.result).toMatchObject({ state: "blocked" });
  });

  it("#862 第 3 条 驱动直接抛出 SESSION_LOGGED_OUT 错误 → 同样即刻 blocked + stuck，不重试", async () => {
    const out = await runAdapter(new Error("SESSION_LOGGED_OUT: Gemini App signed out during the run"));
    expect(out.states.at(-1)).toBe("blocked");
    expect(out.calls).toBe(1);
    expect(out.stuck).toHaveLength(1);
    expect(StuckReportPayloadSchema.safeParse(out.stuck[0]).success).toBe(true);
    expect(JSON.stringify(out.stuck[0])).toContain("SESSION_LOGGED_OUT");
  });
});

interface SlotRig {
  readonly h: Harness;
  readonly server: RunningServer;
  readonly port: { readonly acquire: (input: unknown) => Promise<unknown>; readonly release: (input: unknown) => Promise<unknown> };
  readonly acquireBoth: (input: unknown) => Promise<unknown>;
  readonly releaseBoth: (input: unknown) => Promise<unknown>;
  readonly scope: (...args: unknown[]) => Promise<unknown>;
}

async function slotRig(holders: readonly string[]): Promise<SlotRig> {
  const h = await createHarness();
  const { server } = await boot(h);
  for (const id of holders) await h.core.addTerminal(id);
  const text = (v: unknown): string => (typeof v === "string" ? v : "");
  const port = {
    acquire: async (input: unknown): Promise<unknown> => {
      const limit = field(input, "limit");
      return okJson(await acquire(server, text(field(input, "scope")), text(field(input, "holder")), typeof limit === "number" ? limit : undefined), "slots.acquire");
    },
    release: async (input: unknown): Promise<unknown> => okJson(await release(server, text(field(input, "scope")), text(field(input, "holder"))), "slots.release"),
  };
  const [acquireFn, releaseFn, scope] = [await adapterFn("acquireGeminiAppSlots"), await adapterFn("releaseGeminiAppSlots"), await adapterFn("geminiAppSlotScope")];
  return { h, server, port, scope, acquireBoth: (input) => acquireFn(port, input), releaseBoth: (input) => releaseFn(port, input) };
}

function limitOf(h: Harness, scope: string): unknown {
  return field(list(field(h.core.readDoc("orca-slots").value, "scopes")).find((s) => field(s, "scope") === scope), "limit");
}

describe("#862 第 4 条 单名额 FIFO 排队与 project / resource 两层并存", () => {
  it("#862 第 4 条 geminiAppSlotScope 生成 resource:<machineId>:gemini_app[:<accountAlias>]", async () => {
    const scope = await adapterFn("geminiAppSlotScope");
    expect(await scope("m1")).toBe("resource:m1:gemini_app");
    expect(await scope("mac-core-id")).toBe("resource:mac-core-id:gemini_app");
    expect(await scope("mac-core-id", "gemini-pro")).toBe("resource:mac-core-id:gemini_app:gemini-pro");
  });

  it("#862 第 4 条 同设备三件 gemini_app 活：两层名额都记进真 orca-slots，resource 层上限 1、只放一件，其余按 FIFO 排队并依次晋升", async () => {
    const rig = await slotRig(["m1:t71", "m1:t72", "m1:t73"]);
    const resource = "resource:m1:gemini_app";
    const job = (holder: string): unknown => ({ projectId: PROJECT_ID, machineId: "m1", holder, projectLimit: 3 });
    expect(await rig.acquireBoth(job("m1:t71"))).toMatchObject({ status: "acquired" });
    expect(await rig.acquireBoth(job("m1:t72"))).toMatchObject({ status: "queued" });
    expect(await rig.acquireBoth(job("m1:t73"))).toMatchObject({ status: "queued" });
    await expectSlot(rig.server, resource, ["m1:t71"], ["m1:t72", "m1:t73"]);
    expect((await slotView(rig.server, PROJECT_SCOPE)).holders, "project 层同时被占").toContain("m1:t71");
    expect(limitOf(rig.h, resource), "resource 层默认上限 1").toBe(1);

    await rig.releaseBoth(job("m1:t71"));
    await expectSlot(rig.server, resource, ["m1:t72"], ["m1:t73"]);
    const project = await slotView(rig.server, PROJECT_SCOPE);
    expect([...project.holders, ...project.queue], "释放时两层一起放").not.toContain("m1:t71");
    await rig.releaseBoth(job("m1:t72"));
    await expectSlot(rig.server, resource, ["m1:t73"], []);
  });

  it("#862 第 4 条 带账号短名时按 resource:<machineId>:gemini_app:<accountAlias> 排队；不同账号各占一个名额，同账号第二件排队", async () => {
    const rig = await slotRig(["m1:t81", "m1:t82", "m1:t83"]);
    const job = (holder: string, accountAlias: string): unknown => ({ projectId: PROJECT_ID, machineId: "m1", accountAlias, holder, projectLimit: 3 });
    expect(await rig.acquireBoth(job("m1:t81", "gemini-pro"))).toMatchObject({ status: "acquired" });
    expect(await rig.acquireBoth(job("m1:t82", "gemini-pro"))).toMatchObject({ status: "queued" });
    expect(await rig.acquireBoth(job("m1:t83", "gemini-alt"))).toMatchObject({ status: "acquired" });
    await expectSlot(rig.server, "resource:m1:gemini_app:gemini-pro", ["m1:t81"], ["m1:t82"]);
    await expectSlot(rig.server, "resource:m1:gemini_app:gemini-alt", ["m1:t83"], []);
    expect((await slotView(rig.server, PROJECT_SCOPE)).holders).toEqual(expect.arrayContaining(["m1:t81", "m1:t83"]));
    expect(await rig.scope("m1", "gemini-pro")).toBe("resource:m1:gemini_app:gemini-pro");
  });
});

async function selectAmong(devices: Parameters<typeof fakeFleet>[0], candidates: readonly string[]): Promise<unknown> {
  const fleet = fakeFleet(devices);
  const create = exportedFn(await loadOptionalModule(PREFLIGHT), "createGeminiAppPreflightChecker");
  const checker = await create({ client: fleet.client, dispatch: fleet.dispatch, isGeminiLoggedIn: fleet.isGeminiLoggedIn });
  const select = await adapterFn("selectGeminiAppDevice");
  return select({ checker }, { candidates });
}

describe("#862 第 5 条 无合格 macOS 设备时直接报卡住、绝不静默降级为命令行版", () => {
  it("#862 第 5 条 候选里只有通过全部 4 项检查的 macOS 设备会被选中", async () => {
    const result = await selectAmong(
      { "linux-a": { os: "Linux" }, "mac-locked": { locked: true }, "mac-ok": {} },
      ["linux-a", "mac-locked", "mac-ok"],
    );
    expect(result).toMatchObject({ ok: true, machine: "mac-ok" });
    expect(field(result, "mode")).not.toBe("cli");
  });

  it.each([
    { label: "只有 Linux 设备", devices: { "linux-a": { os: "Linux" }, "linux-b": { os: "Linux" } }, candidates: ["linux-a", "linux-b"], reasons: [/Linux/u] },
    {
      label: "macOS 锁屏 / 缺 Herdr Core.app 授权 / 未登录 + Linux",
      devices: { "mac-locked": { locked: true }, "mac-noax": { herdrCoreAx: false }, "mac-out": { geminiLoggedIn: false }, "linux-a": { os: "Linux" } },
      candidates: ["mac-locked", "mac-noax", "mac-out", "linux-a"],
      reasons: [/锁屏|lock/iu, /Herdr Core\.app/u, /Linux/u],
    },
  ] satisfies readonly { label: string; devices: Parameters<typeof fakeFleet>[0]; candidates: readonly string[]; reasons: readonly RegExp[] }[])(
    "#862 第 5 条 $label → 返回 stuck（带各设备失败原因与引导），绝不回退 mode: cli", async ({ devices, candidates, reasons }) => {
    const result = await selectAmong(devices, candidates);
    expect(result).toMatchObject({ ok: false, kind: "stuck" });
    const json = JSON.stringify(result);
    expect(json).not.toMatch(/"mode":\s*"cli"/u);
    expect(field(result, "mode")).not.toBe("cli");
    const listed = list(field(result, "devices")).map((d) => field(d, "machine"));
    expect([...listed].sort(), "每台候选设备都要列出失败原因").toEqual([...candidates].sort());
    for (const reason of reasons) expect(json).toMatch(reason);
  });
});
