// 验收测试：#1347 进度总览的接口小文件，和它返回的数据长什么样。口径见 #1347 的五条留言：键 work-groups/overview，
// GET /work-overview，不收参数，只有交办人凭证能用，不给 AI 的命令行；数据结构写在同一份里，WorkOverviewSchema 从 values 取。
// 模块在运行时读取：没写时跑不过，但能过类型检查与 lint。
import { expect, it } from "vitest";
import { z } from "zod";
import { assembleContract } from "../api-definition/contract-parts.ts";
import { validateContractMetadata } from "../api-definition/procedure-validate.ts";
import {
  ProcedureAccessSchema,
  canIdentityCallProcedureAccess,
  listContractProcedures,
  readRecordProperty,
} from "../api-definition/procedure.ts";
import { GITHUB_UNAVAILABLE_REASONS } from "../shared/vocabulary.ts";
import { JOURNAL_STAGES, JournalPrecisionSchema } from "./journal-schemas.ts";

const PART_MODULE = "./overview.part.ts";
const PROJECT = "repo:0123456789abcdef";

async function assembled() {
  const module: unknown = await import(PART_MODULE);
  return assembleContract({ contract: {}, commonSchemas: {} }, [{ file: "work-groups/overview.part.ts", module }]);
}

const ProcedureDefSchema = z.object({
  route: z.looseObject({ method: z.string(), path: z.string() }), meta: z.unknown(), inputSchema: z.unknown().optional(), outputSchema: z.instanceof(z.ZodType),
});

async function overviewProcedure(): Promise<z.infer<typeof ProcedureDefSchema>> {
  const entries = listContractProcedures((await assembled()).contract);
  expect(entries.map((entry) => entry.keyPath)).toEqual(["workGroups.overview"]);
  const [entry] = entries;
  if (entry === undefined) throw new Error("没有 workGroups.overview");
  return ProcedureDefSchema.parse(entry.procedure["~orpc"]);
}

/** 别的包拿这份结构的地方：part 的 values。 */
async function overviewSchema(): Promise<z.ZodType> {
  const { parts } = await assembled();
  const schema = readRecordProperty(readRecordProperty(readRecordProperty(parts, "work-groups/overview"), "values"), "WorkOverviewSchema");
  if (!(schema instanceof z.ZodType)) throw new Error(`${PART_MODULE} 的 values 里没有 WorkOverviewSchema`);
  return schema;
}

it("接口小文件只加一个 workGroups.overview：GET /work-overview，不收参数，元数据齐全", async () => {
  const { route, inputSchema } = await overviewProcedure();
  expect({ method: route.method, path: route.path, inputSchema }).toEqual({ method: "GET", path: "/work-overview", inputSchema: undefined });
  expect(validateContractMetadata((await assembled()).contract)).toEqual([]);
});

it("只有交办人凭证能用：组里的 AI、对接、单独起的 AI 都不行；也不给 AI 的命令行", async () => {
  const { meta } = await overviewProcedure();
  const access = ProcedureAccessSchema.parse(readRecordProperty(meta, "access"));
  const machine = { machineCode: "m1", projectId: PROJECT };
  const allows = (identity: Parameters<typeof canIdentityCallProcedureAccess>[0]): boolean =>
    canIdentityCallProcedureAccess(identity, z.custom<Parameters<typeof canIdentityCallProcedureAccess>[1]>().parse(access));

  expect(allows({ kind: "owner" })).toBe(true);
  expect(["lead", "worker", "reviewer", "verifier"].filter((role) => allows({ kind: "role", role, ...machine, workGroupId: "m1:wg-101-abc123", issueNumber: 101 }))).toEqual([]);
  expect(allows({ kind: "role", role: "liaison", ...machine, workGroupId: null, issueNumber: null })).toBe(false);
  expect(allows({ kind: "standalone_agent", machineCode: "m1", agentId: "m1:t_9" })).toBe(false);
  expect(readRecordProperty(readRecordProperty(meta, "cli"), "exposeToAiCli")).toBe(false);
});

it("返回的就是 WorkOverviewSchema 这份结构，别的包从 values 取到的也是它", async () => {
  const schema = await overviewSchema();
  const { outputSchema } = await overviewProcedure();
  const none = { status: "ok", items: [], gaps: [], unrecordedCount: 0 };
  const empty = { generatedAt: "2026-12-20T09:00:00.000Z", waiting: { ...none, beforeUpdate: [] }, inProgress: none, queued: none, justMerged: none };

  expect(outputSchema).toBe(schema);
  expect(outputSchema.safeParse(empty).success).toBe(true);
  expect(outputSchema.safeParse({ ...empty, queued: [] }).success).toBe(false);
});

const SINCE = "2026-12-20T08:00:00.000Z";

const issue = (number: number, title: string) => ({ projectId: PROJECT, projectName: "acme-widgets", number, title });
const progress = (stage: string) => ({ stage, since: SINCE, precision: "exact" });

/** 四块都查到了，每种条目、每种「点开去哪」「在等什么」各至少一条。 */
const FULL = {
  generatedAt: "2026-12-20T09:00:00.000Z",
  waiting: {
    status: "ok",
    items: [
      {
        id: "agent/m1:t_9", kind: "answer", unrecorded: false, question: "要不要把 `pnpm-lock.yaml` 一起重新生成？（建议：要）", issue: issue(101, "看板：进度总览，等你定的、在做的一页看完"),
        agentName: "负责人 claude", since: SINCE, target: { type: "agent", agentId: "m1:t_9" },
      },
      {
        id: "review/repo:0123456789abcdef#102", kind: "review", unrecorded: false, question: "iPhone 真机核对：贴顶的四个数不被状态栏挡住", issue: issue(102, "iPhone 真机核对：贴顶的四个数不被状态栏挡住"),
        agentName: null, since: SINCE, target: { type: "issue", projectId: PROJECT, number: 102 },
      },
    ],
    beforeUpdate: [],
    gaps: [{ source: "github", projectId: PROJECT, githubReason: "timeout" }],
    unrecordedCount: 0,
  },
  inProgress: {
    status: "ok",
    items: [
      { issue: issue(103, "修 `use-issues-list.ts`：切项目后列表还是旧的"), progress: progress("coding"), children: [], childrenTotal: 0 },
      {
        issue: issue(200, "把几乎每张单都要改的公共文件拆开，让单子能同时做"), progress: null, childrenTotal: 4,
        children: [
          { issue: issue(201, "接口写在自己的小文件里（contract parts）"), progress: progress("reviewing"), waitingFor: null },
          { issue: issue(202, "词条写在自己的小文件里（i18n parts）"), progress: null, waitingFor: { type: "group_predecessor", number: 201 } },
          { issue: issue(203, "路由写在自己的小文件里（route parts）"), progress: null, waitingFor: { type: "unknown" } },
        ],
      },
    ],
    gaps: [],
    unrecordedCount: 2,
  },
  queued: { status: "ok", items: [{ issue: issue(104, "左栏入口、自动刷新"), waitingFor: { type: "group_predecessor", number: 103 } }], gaps: [], unrecordedCount: 0 },
  justMerged: { status: "ok", items: [{ issue: issue(105, "后台的迁移清单接上迁移小文件"), prNumber: 1360, mergedAt: SINCE }], gaps: [], unrecordedCount: 2 },
};
const unavailable = (source: string, githubReason: string | null = null) =>
  ({ status: "unavailable", gaps: [{ source, projectId: null, githubReason }] });

type Path = readonly (string | number)[];
const REMOVED = Symbol("removed");

/** 复制一份，把 `path` 那处换成 `value`；`REMOVED` 是去掉那个字段。 */
function changed(path: Path, value: unknown): unknown {
  const copy: unknown = structuredClone(FULL);
  const holder = path.slice(0, -1).reduce<unknown>((node, key) => readRecordProperty(node, String(key)), copy);
  const last = path.at(-1);
  if (typeof holder !== "object" || holder === null || last === undefined) throw new Error(`样例里没有 ${path.join(".")}`);
  if (value === REMOVED) Reflect.deleteProperty(holder, last);
  else Reflect.set(holder, last, value);
  return copy;
}

/** 样例里每一个对象所在的位置，数组只走进去、不算在内。 */
function objectPaths(node: unknown, path: Path = []): Path[] {
  if (typeof node !== "object" || node === null) return [];
  const inner = Object.entries(node).flatMap(([key, value]) => objectPaths(value, [...path, key]));
  return Array.isArray(node) ? inner : [path, ...inner];
}

async function accepts(value: unknown): Promise<boolean> {
  return (await overviewSchema()).safeParse(value).success;
}

/** 逐个试，返回结果跟 `expected` 不一样的那几个的名字，全对就是空数组。 */
async function mismatches(cases: readonly (readonly [name: string, value: unknown])[], expected: boolean): Promise<string[]> {
  const wrong: string[] = [];
  for (const [name, value] of cases) {
    if ((await accepts(value)) !== expected) wrong.push(name);
  }
  return wrong;
}

it("每块「查到了」的形状：四块各带条目、缺的来源、没记上的笔数，都收", async () => {
  expect(await accepts(FULL)).toBe(true);
});

it("每块都能单独写「查不到」加原因，也都能写「查到了、零条」", async () => {
  const blocks = ["waiting", "inProgress", "queued", "justMerged"];
  const empty = { status: "ok", items: [], gaps: [], unrecordedCount: 0 };
  expect(await mismatches(blocks.flatMap((block) => [
    [`${block} 查不到`, changed([block], unavailable("journal"))] as const,
    [`${block} 零条`, changed([block], block === "waiting" ? { ...empty, beforeUpdate: [] } : empty)] as const,
  ]), true)).toEqual([]);
});

it("「查不到」至少写一个原因；两种形状不能混着写", async () => {
  expect(await mismatches([
    ["查不到、没写原因", changed(["queued"], { status: "unavailable", gaps: [] })],
    ["查不到、没有 gaps", changed(["queued"], { status: "unavailable" })],
    ["查不到、却带条目", changed(["queued"], { ...unavailable("terminals"), items: [], unrecordedCount: 0 })],
    ["没有这种 status", changed(["queued", "status"], "partial")],
  ], false)).toEqual([]);
});

it("哪一层都不许多字段、不许缺字段", async () => {
  const paths = objectPaths(FULL);
  expect(paths.length).toBeGreaterThan(20);
  const extra = paths.map((path) => [`${path.join(".")} 多一个字段`, changed([...path, "extraField"], 1)] as const);
  const missing = paths.flatMap((path) => {
    const node = path.reduce<unknown>((inner, key) => readRecordProperty(inner, String(key)), FULL);
    return Object.keys(z.record(z.string(), z.unknown()).parse(node)).map((key) => [`${[...path, key].join(".")} 没了`, changed([...path, key], REMOVED)] as const);
  });
  expect(await mismatches([...extra, ...missing], false)).toEqual([]);
});

const WAITING: Path = ["waiting", "items", 0];
const DOING: Path = ["inProgress", "items", 0];
const GAP: Path = ["waiting", "gaps", 0];

it("查不到的写 null：那句话、单子、AI 的名字、点开去哪、项目名、单名、时间、PR 号", async () => {
  const nullable: readonly Path[] = [
    [...WAITING, "question"], [...WAITING, "issue"], [...WAITING, "agentName"], [...WAITING, "target"], [...WAITING, "since"],
    [...WAITING, "issue", "projectName"], [...WAITING, "issue", "title"], [...DOING, "progress", "since"],
    ["justMerged", "items", 0, "prNumber"], ["justMerged", "items", 0, "mergedAt"], [...GAP, "projectId"],
  ];
  expect(await mismatches(nullable.map((path) => [path.join("."), changed(path, null)] as const), true)).toEqual([]);
});

it("取值照口径：口径里有的都收，没有的都拒", async () => {
  const vocabularies: readonly (readonly [Path, readonly string[]])[] = [
    [[...WAITING, "kind"], ["answer", "approval", "login", "act", "review"]],
    [[...DOING, "progress", "stage"], JOURNAL_STAGES],
    [[...DOING, "progress", "precision"], JournalPrecisionSchema.options],
    [[...GAP, "source"], ["github", "journal", "inbox", "terminals"]],
    [[...GAP, "githubReason"], GITHUB_UNAVAILABLE_REASONS],
  ];
  // 别的来源没有 GitHub 的原因，换来源时一起写成 null。
  const withValue = (path: Path, value: string): unknown =>
    path.at(-1) === "source" && value !== "github" ? changed(GAP, { source: value, projectId: null, githubReason: null }) : changed(path, value);

  expect(await mismatches(vocabularies.flatMap(([path, values]) =>
    values.map((value) => [`${path.join(".")}=${value}`, withValue(path, value)] as const)), true)).toEqual([]);
  expect(await mismatches([
    ...vocabularies.map(([path]) => [`${path.join(".")} 乱写`, changed(path, "made_up")] as const),
    ["在等什么：没有这一种", changed(["queued", "items", 0, "waitingFor"], { type: "made_up" })],
    ["点开去哪：没有这一种", changed([...WAITING, "target"], { type: "project", projectId: PROJECT })],
    ["项目编号写成了本机路径", changed([...WAITING, "issue", "projectId"], "/srv/acme/widgets")],
    ["时间不是 ISO 8601", changed([...WAITING, "since"], "昨天下午")],
    ["没记上的笔数是负的", changed(["inProgress", "unrecordedCount"], -1)],
  ], false)).toEqual([]);
});

it("补充五第 9 条：等你定的 id 只收三种写法，带机器名的混不进来", async () => {
  const withId = (id: string) => [id, changed([...WAITING, "id"], id)] as const;
  expect(await mismatches([
    "agent/m1:t_9", "report/wg-101-abc123_3", `review/${PROJECT}#102`, "review/local:m2:0123456789abcdef#7",
  ].map(withId), true)).toEqual([]);
  expect(await mismatches([
    "agent/box2/t_9", "agent/t_9", "agent/", "report/box2/t5#1", "report/m1:t_9", "report/", "review/102", "review/box2#102", `review/${PROJECT}#0`, `review/${PROJECT}`,
    "other/m1:t_9", "m1:t_9", " agent/m1:t_9", `review/${PROJECT}#102 box2`,
  ].map(withId), false)).toEqual([]);
});
