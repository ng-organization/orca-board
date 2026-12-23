// 缺陷回归（#1424 第 8 条）：查设备、起角色开头的调用抛异常时，返回和 work_group_service_error 日志只写哪一步和原因码；
// 我们自己写死的报错照旧看得到。邮箱、用户名、路径全是编的。
import { afterEach, describe, expect, it } from "vitest";
import { HerdrRpcError } from "../../adapters/herdr-connection.ts";
import type { HerdrClientPort } from "../../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../../adapters/logger.ts";
import type { ApiResult } from "../../device-pairing-test-fixture.ts";
import { boot, call, runCleanups, startGroup, type Booted } from "../../testing/work-groups-805-test-fixture.ts";
import { REMOTE, createSpawnHarness, spawn, workerBody, type SpawnHarness } from "../../testing/work-groups-855-test-fixture.ts";
import { DocBackendUnavailableError } from "../work-group-doc-cas.ts";
import { entryFailure } from "../work-group-spawn-checks.ts";

const RAW = "closed: spawn /home/raw-owner/bin/hc ENOENT raw-owner@example.com";
type RunningServer = Booted["server"];
const PRIVATE = /raw-owner|\/home\/raw/u;

let h: SpawnHarness;
let breakage: Partial<HerdrClientPort> = {};
let logged: string[] = [];

afterEach(async () => {
  breakage = {};
  await runCleanups();
});

/** 起后台、开组都用好的端口，之后才换上 `broken`；起角色和查设备的调用从这里开始坏。 */
async function bootAndBreak(broken: Partial<HerdrClientPort>): Promise<{ readonly server: RunningServer; readonly groupId: string }> {
  h = await createSpawnHarness();
  const real = h.spawn.client;
  const client: HerdrClientPort = {
    ...real,
    listMachines: () => breakage.listMachines?.() ?? real.listMachines(),
    listTerminals: (all) => breakage.listTerminals?.(all) ?? real.listTerminals(all),
    getDoc: (params) => breakage.getDoc?.(params) ?? real.getDoc?.(params) ?? Promise.reject(new Error("fake core has no doc.get")),
  };
  const record = (event: string, fields?: Readonly<Record<string, unknown>>): void => { logged.push(JSON.stringify([event, fields])); };
  const logger: ServerLogger = { ...createNoopLogger(), warn: record, error: record };
  const { server } = await boot(h, undefined, { client, dispatch: h.spawn.dispatch }, { logger });
  const { groupId } = await startGroup(server);
  logged = [];
  breakage = broken;
  return { server, groupId };
}

const checkDevice = ({ server }: { readonly server: RunningServer }): Promise<ApiResult> => call(server, "POST", `/work-groups/devices/${REMOTE}/check`, {});
const spawnRole = ({ server, groupId }: { readonly server: RunningServer; readonly groupId: string }): Promise<ApiResult> => spawn(server, groupId, workerBody());

const plain = (): Promise<never> => Promise.reject(new Error(RAW));
const offline = (): Promise<never> => Promise.reject(new HerdrRpcError(-32000, RAW, { kind: "unreachable" }));

describe("入口开头的调用抛异常", () => {
  it.each<{ readonly title: string; readonly broken: Partial<HerdrClientPort>; readonly act: typeof spawnRole; readonly says: string }>([
    { title: "查设备：列设备", broken: { listMachines: plain }, act: checkDevice, says: "Listing machines failed (call_failed)" },
    { title: "查设备：列设备，带已知原因码", broken: { listMachines: offline }, act: checkDevice, says: "Listing machines failed (unreachable)" },
    { title: "起角色：列终端", broken: { listTerminals: plain }, act: spawnRole, says: "Listing terminals failed (call_failed)" },
    { title: "起角色：列终端，带已知原因码", broken: { listTerminals: offline }, act: spawnRole, says: "Listing terminals failed (unreachable)" },
    { title: "起角色：读花名册", broken: { getDoc: plain }, act: spawnRole, says: "Reading the group's roster failed (call_failed)" },
    { title: "起角色：花名册内容不对", broken: { getDoc: () => Promise.resolve({ value: { [RAW]: RAW }, version: 1 }) }, act: spawnRole, says: "Reading the group's roster failed (call_failed)" },
  ])("$title", async ({ broken, act, says }) => {
    const res = await act(await bootAndBreak(broken));
    expect(res.status, "跟原来一样算后台不可用").toBe(503);
    expect(res.text).toContain(says);
    expect(res.text).not.toMatch(PRIVATE);
    const errors = logged.filter((line) => line.includes("work_group_service_error"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(says);
    expect(logged.join("\n")).not.toMatch(PRIVATE);
    expect(h.spawn.runs).toEqual([]);
  });
});

it("我们自己写死的报错照旧写进返回和日志", () => {
  const lines: string[] = [];
  const logger: ServerLogger = { ...createNoopLogger(), warn: (event, fields) => { lines.push(JSON.stringify([event, fields])); } };
  const answer = entryFailure(logger, "Starting the role", new DocBackendUnavailableError("herdrClient.getDoc is not configured"));
  expect(answer).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
  for (const text of [JSON.stringify(answer), lines.join("")]) expect(text).toContain("herdrClient.getDoc is not configured");
});
