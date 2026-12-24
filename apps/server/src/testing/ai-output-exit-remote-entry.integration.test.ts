// 返回里的收件箱编号带着代号写法的地址（`m2/t41#1`），库里记的是设备名（`box2/t41#1`）。
// 照返回的编号改问、答复要走得通：经真后台、真 HTTP，组收件箱和调度收件箱各走一遍。
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { addMember, report, startGroup } from "./work-group-api-test-fixture.ts";
import { call, createHarness, createIsolatedHome, okJson, runCleanups, startIsolatedServer } from "./work-group-server-test-fixture.ts";

afterEach(runCleanups);

const MEMBER = "m2:t41";
/** 匹配器的类型是 any，收成 unknown 再放进对象里。 */
const objectWith = (shape: object): unknown => expect.objectContaining(shape);

const EntryIdSchema = z.looseObject({ entryId: z.string() });
const DispatchEntrySchema = z.looseObject({ entry: z.looseObject({ id: z.string() }) });

function decide(question: string, replaces?: string): object {
  return { kind: "decide", question, options: ["甲", "乙"], recommendation: "甲", reason: "省事", ...(replaces !== undefined ? { replaces } : {}) };
}

/** `extraDevice`：再多报一台设备，名字照给的写。 */
async function boot(extraDevice?: string) {
  const h = await createHarness();
  const { client, dispatch } = h.core;
  const withExtra = <T extends { readonly name: string; readonly id: string; readonly host: string }>(machines: readonly T[]): readonly T[] => {
    const [first] = machines;
    if (extraDevice === undefined || first === undefined) return machines;
    return [...machines, { ...first, name: extraDevice, id: "extra-core-id", host: "extra.invalid" }];
  };
  // 后台的设备表两条路都会来：订阅快照和现查列表。
  const wrapped: typeof client = {
    ...client,
    listMachines: async () => [...withExtra(await client.listMachines())],
    start: (handlers) => client.start({ ...handlers, onSnapshot: (snapshot) => handlers.onSnapshot({ ...snapshot, machines: [...withExtra(snapshot.machines)] }) }),
  };
  const { home } = createIsolatedHome(h);
  // 测试不碰本机的 Tailscale：指到一个不存在的命令。
  const server = await startIsolatedServer(home, { client: wrapped, dispatch }, { ORCA_TAILSCALE_BIN: join(h.root, "no-tailscale") });
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  return { server, groupId };
}

it("组收件箱：远端组员拿返回的编号改问，再照新编号答复", async () => {
  const { server, groupId } = await boot();
  const first = EntryIdSchema.parse(okJson(await report(server, groupId, MEMBER, 1, decide("先等不等")), "report")).entryId;
  expect(first).toBe("m2/t41#1");
  const second = EntryIdSchema.parse(okJson(await report(server, groupId, MEMBER, 2, decide("先等不等（补了情况）", first)), "report.replaces")).entryId;
  const answered = await call(server, "POST", "/work-groups/answer", { entryId: second, text: "甲" });
  expect(okJson(answered, "answer")).toMatchObject({ status: "answered", entry: { id: "m2/t41#2" } });
});

it("调度收件箱：远端拿返回的编号改问，再照新编号答复", async () => {
  const { server } = await boot();
  const ask = async (seq: number, payload: object): Promise<string> => {
    const res = await call(server, "POST", "/work-groups/dispatch/report", { from: MEMBER, seq, report: payload });
    return DispatchEntrySchema.parse(okJson(res, "reportDispatch")).entry.id;
  };
  const first = await ask(1, decide("派给谁"));
  expect(first).toBe("m2/t41#1");
  const second = await ask(2, decide("派给谁（补了情况）", first));
  const answered = await call(server, "POST", "/work-groups/answer", { entryId: second, text: "乙" });
  expect(okJson(answered, "answer")).toMatchObject({ status: "answered", entry: { id: "m2/t41#2" } });
});

it("真有一台设备叫 m2 时，m2 开头的编号认出两台设备：答复和改问都拒掉", async () => {
  const { server, groupId } = await boot("m2");
  const first = EntryIdSchema.parse(okJson(await report(server, groupId, MEMBER, 1, decide("先等不等")), "report")).entryId;
  expect(first).toBe("m2/t41#1");
  const refusal = { code: "INVALID_INPUT", message: 'This entry id is ambiguous in the part before "/". It is unclear which device is meant: "m2" is the name of one device (machine code m3) and also the machine code of another device. Nothing was done. Rename that device on the controller: `hc machine rename m2 m2-device`. An AI cannot refer to this entry; only the owner can answer it on the board.' };
  const answered = await call(server, "POST", "/work-groups/answer", { entryId: first, text: "甲" });
  expect([answered.status, parseJson(answered.text, z.unknown())]).toEqual([400, expect.objectContaining({ ...refusal, data: objectWith({ params: { field: "entryId" } }) })]);
  const asked = await report(server, groupId, MEMBER, 2, decide("再问", first));
  expect([asked.status, parseJson(asked.text, z.unknown())]).toEqual([400, expect.objectContaining({ ...refusal, data: objectWith({ params: { field: "report.replaces" } }) })]);
});
