// 验收测试（ADR 0032 第 3.7 节）：给 AI 用的接口，返回和报错在出口统一洗掉邮箱、家目录、令牌和登记过的机器名。
// 只看真 HTTP 响应和落盘的诊断日志，不管清洗接在哪一层；洗什么样由清洗模块自己的测试守，这里守「接没接上、接没接错地方」。
import {
  ProcedureAccessSchema, ProcedureCliSchema, contract, listContractProcedures, type ContractProcedureEntry, type IdentityKind,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/server";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { closeExitHarnesses, startExitHarness, type ExitReply } from "../testing/ai-output-exit-test-fixture.ts";
import {
  RAW, RAW_MACHINE, UNTOUCHED_SAMPLES, WASHED, WASHED_SAMPLES, agentList, inboxEntry, leakyLine, type SensitiveWords,
} from "../testing/ai-output-exit-samples-test-fixture.ts";

afterEach(closeExitHarnesses);

const AGENT_LIST = "agents.list";
/** 给 AI 用、但故意不洗的接口（ADR 0032 第 3.7 节第 4 条）。 */
const QUESTION_PROTOCOL = ["questions.cancel", "questions.register", "questions.wait"];

const ALL_PROCEDURES = listContractProcedures(contract);

const MetaSchema = z.object({ access: ProcedureAccessSchema, cli: ProcedureCliSchema });

function metaOf({ procedure }: ContractProcedureEntry): z.infer<typeof MetaSchema> {
  return MetaSchema.parse(procedure["~orpc"].meta);
}

function procedureAt(keyPath: string): ContractProcedureEntry {
  const entry = ALL_PROCEDURES.find((candidate) => candidate.keyPath === keyPath);
  if (entry === undefined) throw new Error(`契约里没有接口 ${keyPath}`);
  return entry;
}

/** 契约里准许调这个接口、又该收到洗过内容的身份。`GET /agents` 的交办人不算。 */
function washedCallers(entry: ContractProcedureEntry): readonly IdentityKind[] {
  const { access } = metaOf(entry);
  const callers = access.auth === "bearer" ? access.allowedIdentities : [];
  return entry.keyPath === AGENT_LIST ? callers.filter((caller) => caller !== "owner") : callers;
}

const AI_PROCEDURES = ALL_PROCEDURES.filter((entry) => metaOf(entry).cli.exposeToAiCli);
const WASHED_PROCEDURES = AI_PROCEDURES.filter(({ keyPath }) => !QUESTION_PROTOCOL.includes(keyPath));
const WASHED_CASES = WASHED_PROCEDURES.map((entry) => ({ entry, keyPath: entry.keyPath }));

function sampleOf(keyPath: string) {
  const sample = WASHED_SAMPLES[keyPath];
  if (sample === undefined) throw new Error(`${keyPath} 给 AI 用，但没归类：补一份样本，或写进例外名单`);
  return sample;
}

/** 两个列表接口的服务直接给返回，别的包一层 `ok`。 */
function served(keyPath: string, output: object): object {
  return [AGENT_LIST, "questions.list"].includes(keyPath) ? output : { ok: true, output };
}

function throwing(error: Error): () => never {
  return () => { throw error; };
}

function leakyOrpcError(code: string, status: number, words: SensitiveWords): ORPCError<string, unknown> {
  return new ORPCError(code, {
    status, message: leakyLine(words), data: { params: { field: leakyLine(words) }, retryable: false, aiHint: "fix_input" },
  });
}

function expectNoRawWords({ text }: { readonly text: string }, where: string): void {
  expect(Object.values(RAW).filter((word: string) => text.includes(word)), `${where} 里还有没洗的：${text.slice(0, 600)}`).toEqual([]);
}

function parseByContract({ procedure }: ContractProcedureEntry, reply: ExitReply): unknown {
  const schema: unknown = procedure["~orpc"].outputSchema;
  if (!(schema instanceof z.ZodType)) throw new Error("接口没有返回格式");
  return schema.parse(reply.body);
}

const InternalErrorSchema = z.looseObject({
  data: z.looseObject({ params: z.looseObject({ errorId: z.string(), summary: z.string() }) }),
});

function internalErrorParams({ body }: ExitReply): { readonly errorId: string; readonly summary: string } {
  return InternalErrorSchema.parse(body).data.params;
}

function range(count: number): readonly number[] {
  return [...Array(count).keys()];
}

async function startWithMachine() {
  const h = await startExitHarness();
  h.logger.registerRemoteMachines([RAW_MACHINE]);
  return h;
}

it("标准 2 范围：契约里给 AI 用的接口全都归了类，新加一个没归类就红", () => {
  const classified = [...Object.keys(WASHED_SAMPLES), ...QUESTION_PROTOCOL];
  expect(AI_PROCEDURES.map(({ keyPath }) => keyPath).sort()).toEqual(classified.sort());
});

it.each(WASHED_CASES)("标准 2、3：$keyPath 的成功返回洗过，其余一字不差，仍过得了接口自己的格式", async ({ entry, keyPath }) => {
  const { input, output } = sampleOf(keyPath);
  const h = await startWithMachine();
  h.answerWith(() => served(keyPath, output(RAW)));
  expect(washedCallers(entry).length).toBeGreaterThan(0);
  for (const caller of washedCallers(entry)) {
    const reply = await h.call(entry, caller, input);
    expect(reply.status, reply.text).toBe(200);
    expectNoRawWords(reply, `${caller} 收到的返回`);
    expect(reply.body, caller).toEqual(output(WASHED));
    expect(parseByContract(entry, reply), caller).toEqual(output(WASHED));
  }
});

it.each(WASHED_CASES)("标准 2、6：$keyPath 自己抛的报错洗过，错误码和状态码照旧", async ({ entry, keyPath }) => {
  const h = await startWithMachine();
  for (const caller of washedCallers(entry)) {
    for (const [code, status] of [["INVALID_INPUT", 400], ["BACKEND_UNAVAILABLE", 503], ["CONFLICT", 409]] as const) {
      h.answerWith(throwing(leakyOrpcError(code, status, RAW)));
      const reply = await h.call(entry, caller, sampleOf(keyPath).input);
      expectNoRawWords(reply, `${caller} 收到的 ${code}`);
      expect(reply.status, reply.text).toBe(status);
      const { message, data } = leakyOrpcError(code, status, WASHED);
      expect(reply.body, caller).toMatchObject({ code, message, data });
    }
  }
});

it.each(WASHED_CASES)("标准 2、6：$keyPath 碰到没预料到的异常，AI 收到洗过的 INTERNAL_ERROR，错误编号和步骤照旧", async ({ entry, keyPath }) => {
  const h = await startWithMachine();
  h.answerWith(throwing(new Error(leakyLine(RAW), { cause: new Error(leakyLine(RAW)) })));
  for (const caller of washedCallers(entry)) {
    const reply = await h.call(entry, caller, sampleOf(keyPath).input);
    expectNoRawWords(reply, `${caller} 收到的报错`);
    expect(reply.status).toBe(500);
    expect(reply.body).toMatchObject({ code: "INTERNAL_ERROR", message: "INTERNAL_ERROR", data: { params: { step: keyPath } } });
    const { errorId, summary } = internalErrorParams(reply);
    expect(errorId).toMatch(/^E-/u);
    expect(summary).toContain("ask ");
  }
});

it("标准 2：服务退回请求时写的原因洗过，点名的字段还在", async () => {
  const h = await startWithMachine();
  h.answerWith(() => ({ ok: false, code: "INVALID_INPUT", field: "prompt", message: leakyLine(RAW) }));
  const refused = await h.call(procedureAt("workGroups.spawn"), "role", { role: "worker" });
  expect(refused.status).toBe(400);
  expect(refused.body).toMatchObject({ code: "INVALID_INPUT", message: leakyLine(WASHED), data: { params: { field: "prompt" } } });
});

it("标准 2：机器在后台跑起来以后才登记、又添了一台，下一次请求马上洗得掉", async () => {
  const h = await startExitHarness();
  const slots = procedureAt("slots.list");
  const listWith = async (...machines: readonly string[]): Promise<unknown> => {
    h.answerWith(() => served("slots.list", { slots: machines.map((machine) => ({ scope: `resource:${machine}:gemini_app`, limit: 1, holders: [], queue: [] })) }));
    return (await h.call(slots, "role")).body;
  };
  const scopesOf = (...names: readonly string[]) => ({ slots: names.map((name) => ({ scope: `resource:${name}:gemini_app` })) });
  expect(await listWith(RAW.machine)).toMatchObject(scopesOf(RAW.machine));
  h.logger.registerRemoteMachines([RAW_MACHINE]);
  expect(await listWith(RAW.machine, "spare-tower")).toMatchObject(scopesOf("m2", "spare-tower"));
  h.logger.registerRemoteMachines([RAW_MACHINE, { machineCode: "m3", name: "spare-tower", host: "", target: "" }]);
  expect(await listWith(RAW.machine, "spare-tower")).toMatchObject(scopesOf("m2", "m3"));
});

function bigNotices(words: SensitiveWords): object {
  const long = "第几行：测试通过\n".repeat(90);
  const summary = `${long}${leakyLine(words)}\n${long}${leakyLine(words)}`;
  const deep = range(12).reduce<object>((inner) => ({ title: leakyLine(words), code: "E42", inner }), { title: "底", code: 7 });
  const rows = range(120).map((idx) => ({ title: `第 ${String(idx)} 项`, code: `C${String(idx)}`, note: leakyLine(words) }));
  const notice = { kind: "report", time: "2026-12-20T10:00:00.000Z", summary, links: [], meta: { deep, rows } };
  return { timedOut: false, reason: "notices", notices: range(60).map((idx) => ({ ...notice, dedupeKey: `n-${String(idx)}` })) };
}

it("标准 3：超过 1024 字、超过 4 层、超过 50 项，还有叫 title 和 code 的字段，经 HTTP 一样没少", async () => {
  const h = await startWithMachine();
  const waitAll = procedureAt("workGroups.waitAll");
  h.answerWith(() => served(waitAll.keyPath, bigNotices(RAW)));
  const waited = await h.call(waitAll, "role", { timeoutSeconds: 1 });
  expectNoRawWords(waited, "等所有组的返回");
  expect(parseByContract(waitAll, waited)).toEqual(bigNotices(WASHED));

  const get = procedureAt("workGroups.get");
  const withInbox = (words: SensitiveWords): object => ({
    ...sampleOf(get.keyPath).output(words), inbox: range(80).map((idx) => inboxEntry(words, idx + 1)),
  });
  h.answerWith(() => served(get.keyPath, withInbox(RAW)));
  expect(parseByContract(get, await h.call(get, "role"))).toEqual(withInbox(WASHED));
});

it("标准 4：交办人调 GET /agents，返回和报错跟现在一字不差", async () => {
  const h = await startWithMachine();
  const agents = procedureAt(AGENT_LIST);
  h.answerWith(() => agentList(RAW));
  expect((await h.call(agents, "owner")).text).toBe(JSON.stringify(agentList(RAW)));
  h.answerWith(throwing(leakyOrpcError("CONFLICT", 409, RAW)));
  expect((await h.call(agents, "owner")).body).toEqual(leakyOrpcError("CONFLICT", 409, RAW).toJSON());
});

it.each(["role", "standalone_agent"] as const)("标准 4：%s 身份调 GET /agents 洗过，交办人紧接着调还是原样", async (caller) => {
  const h = await startWithMachine();
  const agents = procedureAt(AGENT_LIST);
  h.answerWith(() => agentList(RAW));
  expect((await h.call(agents, caller)).body).toEqual(agentList(WASHED));
  expect((await h.call(agents, "owner")).body).toEqual(agentList(RAW));
});

it.each(Object.keys(UNTOUCHED_SAMPLES))("标准 5：%s 的返回和报错一字不改", async (keyPath) => {
  const h = await startWithMachine();
  const entry = procedureAt(keyPath);
  const { input, output = {} } = UNTOUCHED_SAMPLES[keyPath] ?? {};
  const caller = QUESTION_PROTOCOL.includes(keyPath) ? "role" : "owner";
  h.answerWith(() => served(keyPath, output));
  const reply = await h.call(entry, caller, input);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.body).toEqual(output);
  h.answerWith(throwing(leakyOrpcError("CONFLICT", 409, RAW)));
  expect((await h.call(entry, caller, input)).body).toEqual(leakyOrpcError("CONFLICT", 409, RAW).toJSON());
});

it("标准 6：写死的报错、错误码、状态码照旧看得到", async () => {
  const h = await startWithMachine();
  const start = procedureAt("workGroups.start");
  const { input } = sampleOf(start.keyPath);
  const answers = async (caller: IdentityKind | null, body: unknown, answer: object = {}): Promise<unknown> => {
    h.answerWith(() => answer);
    const { status, body: got } = await h.call(start, caller, body);
    return { status, got };
  };
  const error = (status: number, code: string, message: string, params: object, retryable: boolean, aiHint: string) =>
    ({ status, got: { defined: true, code, status, message, data: { params, retryable, aiHint } } });
  const unknownField = 'Unknown input field "worktree.path" is not allowed.';
  expect(await answers("role", input, { ok: false, code: "INVALID_INPUT", field: "worktree.path", message: unknownField }))
    .toEqual(error(400, "INVALID_INPUT", unknownField, { field: "worktree.path" }, false, "fix_input"));
  expect(await answers("role", { ...input, issueNumber: 0 }))
    .toEqual(error(400, "INVALID_INPUT", "INVALID_INPUT", { field: "issueNumber" }, false, "fix_input"));
  expect(await answers(null, input)).toEqual(error(401, "UNAUTHORIZED", "UNAUTHORIZED", {}, false, "check_credentials"));
  expect(await answers("role", input, { ok: false, code: "FORBIDDEN", identity: "role", procedure: "workGroups.start" }))
    .toEqual(error(403, "FORBIDDEN", "FORBIDDEN", { identity: "role", procedure: "workGroups.start" }, false, "request_owner_action"));
  expect(await answers("role", input, { ok: false, code: "BACKEND_UNAVAILABLE", message: "Master local API URL is unavailable" }))
    .toEqual(error(503, "BACKEND_UNAVAILABLE", "Master local API URL is unavailable", {}, true, "retry_with_backoff"));
});

/** 这几样一洗就抛错。前一种最要紧：不洗照样发得出去，放行原文就真漏了。 */
const UNWASHABLE: readonly { readonly kind: string; readonly build: () => object }[] = [
  { kind: "转 JSON 时又给出自己", build: () => ({ note: leakyLine(RAW), toJSON(): unknown { return this; } }) },
  { kind: "转 JSON 时抛错，话里带着原文", build: () => ({ note: leakyLine(RAW), toJSON: throwing(new Error(leakyLine(RAW))) }) },
  {
    kind: "循环引用",
    build: () => {
      const loop: Record<string, unknown> = { note: leakyLine(RAW) };
      loop["self"] = loop;
      return loop;
    },
  },
];

it.each(UNWASHABLE)("清洗自己抛错（$kind）：返回和报错都不放原文，AI 收到通用报错，日志里有记录", async ({ build }) => {
  const h = await startWithMachine();
  const waitAll = procedureAt("workGroups.waitAll");
  const notice = { kind: "report", dedupeKey: "n-1", time: "2026-12-20T10:00:00.000Z", summary: "ok", links: [], meta: { broken: build() } };
  const answers = [
    () => served(waitAll.keyPath, { timedOut: false, reason: "notices", notices: [notice] }),
    throwing(new ORPCError("CONFLICT", { status: 409, message: leakyLine(RAW), data: build() })),
  ];
  for (const answer of answers) {
    const before = h.diagnosticLines().length;
    h.answerWith(answer);
    const reply = await h.call(waitAll, "role", { timeoutSeconds: 1 });
    expectNoRawWords(reply, "清洗抛错以后的响应");
    expect(reply.status).toBe(500);
    expect(reply.body).toMatchObject({ code: "INTERNAL_ERROR", message: "INTERNAL_ERROR" });
    const added = h.diagnosticLines().slice(before).join("\n");
    expect(added).toContain('"level":"error"');
    expectNoRawWords({ text: added }, "诊断日志");
  }
});

it.each(["workGroups.start", AGENT_LIST])("%s 出口洗了，没预料到的异常照旧进日志：只记一条，查得到原因、经过和错误编号", async (keyPath) => {
  const h = await startWithMachine();
  h.answerWith(throwing(new Error(`lookup-marker-7731 ${leakyLine(RAW)}`, { cause: new Error("root-cause-marker-9042") })));
  const { errorId } = internalErrorParams(await h.call(procedureAt(keyPath), "role", sampleOf(keyPath).input));
  const errors = h.diagnosticLines().filter((line) => line.includes('"level":"error"'));
  expect(errors).toHaveLength(1);
  const logged = errors.join("");
  for (const clue of [errorId, `"errorStep":"${keyPath}"`, "lookup-marker-7731", "root-cause-marker-9042", '"stack"']) {
    expect(logged).toContain(clue);
  }
  expectNoRawWords({ text: logged }, "诊断日志");
});
