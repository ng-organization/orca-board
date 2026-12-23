// 流水账的路由小文件：把凭证绑定的 AI 交给「记一笔」，查询带着调用的人，服务报的错转成接口的报错。
// 记什么、谁能看，在 work-journal-service.test.ts 里测；命令走通一遍在 work-journal.integration.test.ts 里测。
import { AgentIdSchema, CONTRACT_VERSION, ProjectIdSchema, contractParts } from "@orca-board/contract";
import { call, isProcedure, type AnyProcedure } from "@orpc/server";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import type { RequestContext } from "./orpc-shared.ts";
import { assembleRouter, type RoutePartServices } from "./route-parts.ts";
import { part } from "./work-journal.part.ts";

const PART_KEY = "work-groups/journal";
const GROUP = "wg-101-abc123";
const PROJECT = "repo:0123456789abcdef";
const AGENT = AgentIdSchema.parse("m1:agent-1");
const NOTE = { kind: "mistake", issue: 101, note: "忘了跑类型检查", requestId: "3f2b8c1e-5d4a-4e6f-9a7b-0c1d2e3f4a5b" };
const REJECTED = { ok: false, code: "FORBIDDEN", identity: "role", procedure: "journal.note" };

function setup(withService = true) {
  const logger = createNoopLogger();
  const authService = createAuthService({ store: createSqliteStore({ dbFile: ":memory:", backupsDir: "" }), logger, credentialFileStore: null, ownerTokenOverride: null });
  const service = {
    note: vi.fn(() => Promise.resolve(REJECTED)),
    listByIssue: vi.fn(() => REJECTED),
    listByTime: vi.fn(() => REJECTED),
    listOpen: vi.fn(() => REJECTED),
  };
  const ctx = z.custom<RoutePartServices>().parse({ authService, logger, serviceParts: withService ? { workJournalService: service } : {} });
  const router: unknown = assembleRouter({
    base: {}, routeParts: [{ file: "work-journal.part.ts", part }],
    contractParts: { [PART_KEY]: contractParts[PART_KEY] }, ctx,
  });
  const identity = { kind: "role", role: "worker", machineCode: "m1", projectId: ProjectIdSchema.parse(PROJECT), workGroupId: `m1:${GROUP}`, issueNumber: 101 } as const;
  const token = authService.issueCredential(identity, undefined, { boundAgentId: AGENT }).token;
  return { identity, router, service, token };
}

function procedureOf(router: unknown, name: string): AnyProcedure {
  const found: unknown = Reflect.get(Object(Reflect.get(Object(router), "journal")), name);
  if (!isProcedure(found)) throw new Error(`合出来的路由里没有 journal.${name}`);
  return found;
}

const contextOf = (token: string | null, body?: unknown): RequestContext => ({
  contractVersionHeader: CONTRACT_VERSION, authorizationHeader: token === null ? undefined : `Bearer ${token}`, lastEventIdHeader: undefined, signal: undefined,
  readRawJsonBody: () => Promise.resolve(body),
});

it.each([
  { name: "note", input: NOTE },
  { name: "listByIssue", input: { projectId: PROJECT, issue: 101 } },
  { name: "listByTime", input: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" } },
  { name: "listOpen", input: {} },
] as const)("$name：没带凭证被拦下，不交给服务", async ({ name, input }) => {
  const { router, service } = setup();
  await expect(call(procedureOf(router, name), input, { context: contextOf(null, input) })).rejects.toMatchObject({ code: "UNAUTHORIZED", status: 401 });
  expect(service[name]).not.toHaveBeenCalled();
});

it("记一笔：带上调用的人和凭证绑定的 AI，服务报没权限就回 403", async () => {
  const { identity, router, service, token } = setup();
  await expect(call(procedureOf(router, "note"), NOTE, { context: contextOf(token, NOTE) })).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
  expect(service.note).toHaveBeenCalledExactlyOnceWith(identity, NOTE, AGENT);
});

it("记一笔：单号写成文字就拒绝，不交给服务", async () => {
  const { router, service, token } = setup();
  await expect(call(procedureOf(router, "note"), NOTE, { context: contextOf(token, { ...NOTE, issue: "101" }) }))
    .rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });
  expect(service.note).not.toHaveBeenCalled();
});

it.each([
  { name: "listByIssue", input: { projectId: PROJECT, issue: 101 } },
  { name: "listByTime", input: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" } },
  { name: "listOpen", input: { projectId: PROJECT } },
] as const)("$name：查询带着调用的人，服务报没权限就回 403", async ({ name, input }) => {
  const { identity, router, service, token } = setup();
  await expect(call(procedureOf(router, name), input, { context: contextOf(token) })).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
  expect(service[name]).toHaveBeenCalledExactlyOnceWith(identity, input);
});

it("流水账服务没装上：回 503，可以重试", async () => {
  const { router, token } = setup(false);
  await expect(call(procedureOf(router, "listOpen"), {}, { context: contextOf(token) })).rejects.toMatchObject({ code: "BACKEND_UNAVAILABLE", status: 503 });
});
