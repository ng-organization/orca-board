// 字段不齐的上报被接口层退回时，要把是谁、报的哪一条交给撤占位那边；用真契约在内存里直接调，不起后台。
import { contract, type Identity } from "@orca-board/contract";
import { ORPCError, call, implement } from "@orpc/server";
import { expect, it, vi } from "vitest";
import type { RequestContext } from "./orpc-shared.ts";
import { createRefusedReportMiddleware } from "./work-group-handlers.ts";

const OWNER: Identity = { kind: "owner" };
const REPORT = { kind: "done", summary: "done #101", links: ["https://example.com/pr/1"], evidence: "checks green" };
const TARGET = { groupId: "wg-101-refuse", from: "m1:t1", seq: 1 };
const CONTEXT: RequestContext = {
  contractVersionHeader: undefined, authorizationHeader: undefined, lastEventIdHeader: undefined, signal: undefined,
};

/** 跟真路由一样的次序：先认身份，再撤占位那层，然后才校验字段、进处理函数。 */
function setup(identity: Identity | null, handle: () => never | Promise<never>) {
  const withdraw = vi.fn<(identity: Identity, rawInput: unknown) => Promise<void>>(() => Promise.resolve());
  const guarded = implement(contract).$context<RequestContext>().use(({ next }) => next({ context: { identity } }));
  const handler = vi.fn(handle);
  const procedure = guarded.workGroups.use(createRefusedReportMiddleware(withdraw)).report.handler(handler);
  const send = async (input: unknown): Promise<void> => {
    // 故意送不合契约的输入，绕过调用处的类型检查。
    await Reflect.apply(call, undefined, [procedure, input, { context: CONTEXT }]);
  };
  return { withdraw, handler, send };
}

const refuse = (): never => { throw new ORPCError("INVALID_INPUT", { status: 400 }); };

it.each([
  { why: "没给证据", report: { ...REPORT, links: [], evidence: "" } },
  { why: "卡住没写要什么", report: { kind: "stuck", where: "合并", tried: "重跑过" } },
])("字段不齐（$why）：把身份和原始输入交给撤占位，原来的错误照样抛出，不进处理函数", async ({ report }) => {
  const { withdraw, handler, send } = setup(OWNER, refuse);
  const input = { ...TARGET, report };
  await expect(send(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(withdraw.mock.calls).toEqual([[OWNER, input]]);
  expect(handler).not.toHaveBeenCalled();
});

it("字段齐、进了处理函数才被拒：这层不管，服务自己撤", async () => {
  const { withdraw, handler, send } = setup(OWNER, refuse);
  await expect(send({ ...TARGET, report: REPORT })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(handler).toHaveBeenCalledOnce();
  expect(withdraw).not.toHaveBeenCalled();
});

it("没认出身份的：不撤", async () => {
  const { withdraw, send } = setup(null, refuse);
  await expect(send({ ...TARGET, report: {} })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(withdraw).not.toHaveBeenCalled();
});
