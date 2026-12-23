// Gemini App 的双层名额：project:<项目> 与 resource:<设备>:gemini_app[:<账号>]（每台设备 / 账号同时只跑一件）。
// 要么两层都占上，要么一层都不留；释放时两层都尽力放。纯内存；接真后台 orca-slots 的排队与晋升见 testing/work-group-gemini-slots.test.ts。
import { expect, it } from "vitest";
import { acquireGeminiAppSlots, geminiAppSlotScope, releaseGeminiAppSlots } from "./work-group-gemini-adapter.ts";

type SlotPort = Parameters<typeof acquireGeminiAppSlots>[0];

const PROJECT_ID = "repo:0123456789abcdef";
const PROJECT_SCOPE = `project:${PROJECT_ID}`;
const RESOURCE_SCOPE = "resource:mac-1:gemini_app";
const INPUT = { projectId: PROJECT_ID, machineId: "mac-1", holder: "m1:t1" };

/** 记下申请 / 释放过哪些作用域的假名额；queued 里的作用域排队，failing 里的「操作 作用域」抛错。 */
function fakeSlots(opts: { readonly queued?: string; readonly failing?: readonly string[] }) {
  const log: string[] = [];
  const step = <T>(what: string, scope: string, done: T): Promise<T> => {
    log.push(`${what} ${scope}`);
    return opts.failing?.includes(`${what} ${scope}`) === true ? Promise.reject(new Error(`${what} ${scope} failed`)) : Promise.resolve(done);
  };
  const port: SlotPort = {
    acquire: ({ scope, holder }) => {
      const queued = scope === opts.queued;
      return step("acquire", scope, { scope, holder, status: queued ? "queued" : "acquired", position: queued ? 1 : 0 });
    },
    release: ({ scope }) => step("release", scope, undefined),
  };
  return { log, port };
}

it("作用域名：resource:<设备 id>:gemini_app，带账号时再接 :<账号>", () => {
  expect(geminiAppSlotScope("mac-1")).toBe(RESOURCE_SCOPE);
  expect(geminiAppSlotScope("mac-1", "gemini-pro")).toBe(`${RESOURCE_SCOPE}:gemini-pro`);
});

it("两层都空着：先占项目名额（上限按传入的），再占设备名额（上限 1）", async () => {
  const asked: unknown[] = [];
  const { port } = fakeSlots({});
  const recording: SlotPort = { ...port, acquire: (input) => { asked.push(input); return port.acquire(input); } };
  expect(await acquireGeminiAppSlots(recording, { ...INPUT, projectLimit: 3 })).toEqual({ status: "acquired" });
  expect(asked).toEqual([
    { scope: PROJECT_SCOPE, holder: INPUT.holder, limit: 3 }, { scope: RESOURCE_SCOPE, holder: INPUT.holder, limit: 1 },
  ]);
});

it("项目名额还在排队时，不去占设备名额", async () => {
  const { log, port } = fakeSlots({ queued: PROJECT_SCOPE });
  expect(await acquireGeminiAppSlots(port, { ...INPUT, projectLimit: 1 })).toEqual({ status: "queued" });
  expect(log).toEqual([`acquire ${PROJECT_SCOPE}`]);
});

it("项目名额占上了、设备名额要排队：整体算排队", async () => {
  const { log, port } = fakeSlots({ queued: RESOURCE_SCOPE });
  expect(await acquireGeminiAppSlots(port, INPUT)).toEqual({ status: "queued" });
  expect(log).toEqual([`acquire ${PROJECT_SCOPE}`, `acquire ${RESOURCE_SCOPE}`]);
});

it("占设备名额出错：退掉已占的项目名额，抛出原错误", async () => {
  const { log, port } = fakeSlots({ failing: [`acquire ${RESOURCE_SCOPE}`] });
  await expect(acquireGeminiAppSlots(port, INPUT)).rejects.toThrow(`acquire ${RESOURCE_SCOPE} failed`);
  expect(log).toEqual([`acquire ${PROJECT_SCOPE}`, `acquire ${RESOURCE_SCOPE}`, `release ${PROJECT_SCOPE}`]);
});

it("占设备名额出错、退项目名额也出错：两个错误都带出来", async () => {
  const { port } = fakeSlots({ failing: [`acquire ${RESOURCE_SCOPE}`, `release ${PROJECT_SCOPE}`] });
  await expect(acquireGeminiAppSlots(port, INPUT)).rejects.toThrow(
    new RegExp(`acquire ${RESOURCE_SCOPE} failed.*release ${PROJECT_SCOPE} failed`, "u"),
  );
});

it.each([
  { label: "放设备名额出错", failing: [RESOURCE_SCOPE] },
  { label: "两层都放不掉", failing: [RESOURCE_SCOPE, PROJECT_SCOPE] },
])("释放时$label：两层都试过，出过的错都报出来", async ({ failing }) => {
  const { log, port } = fakeSlots({ failing: failing.map((scope) => `release ${scope}`) });
  await expect(releaseGeminiAppSlots(port, INPUT)).rejects.toThrow(
    new RegExp(failing.map((scope) => `release ${scope} failed`).join(".*"), "u"),
  );
  expect(log).toEqual([`release ${RESOURCE_SCOPE}`, `release ${PROJECT_SCOPE}`]);
});
