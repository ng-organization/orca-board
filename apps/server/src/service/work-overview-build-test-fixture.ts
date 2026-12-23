// #1347 验收测试共用的造数函数：手摆 buildWorkOverview(input) 的各个来源，字段照 #1347、#1351 留言里的口径。
// 被测模块在运行时读取：没写时测试跑不过，但能过类型检查与 lint。单名由各测试自己传。
import { z } from "zod";

const BUILD_MODULE = "./work-overview-build.ts";
export const PROJECT = "repo:0123456789abcdef";
export const OTHER_PROJECT = "repo:fedcba9876543210";
const PROJECT_NAMES: Readonly<Record<string, string>> = { [PROJECT]: "acme-widgets", [OTHER_PROJECT]: "acme-gadgets" };
export const LIAISON = "m1:t_liaison";

/** 第几分钟 → ISO 时间。 */
export const at = (minute: number): string => new Date(Date.UTC(2026, 11, 20, 8, minute)).toISOString();

export type Fields = Readonly<Record<string, unknown>>;
export type SourceName =
  | "waitingAgents" | "openReports" | "reviewIssues" | "openIssues" | "mergedEntries" | "groupQueues" | "issueInfo" | "projects";
export type Sources = Readonly<Partial<Record<SourceName | "now", unknown>>>;

/** 查到了；`gaps` 是缺的那一部分，空数组就是齐的。 */
export const ok = (value: unknown, gaps: readonly Fields[] = []): Fields => ({ ok: true, value, gaps });
export const gapOf = (source: string, projectId: string | null = null, githubReason: string | null = null): Fields =>
  ({ source, projectId, githubReason });
export const down = (...gaps: readonly Fields[]): Fields => ({ ok: false, gaps });

export const reviewsOf = (issues: readonly Fields[], gaps: readonly Fields[] = []): Fields => ok(issues, gaps);
export const openOf = (issues: readonly Fields[], unrecordedCount = 0): Fields => ok({ issues, unrecordedCount });
export const mergedOf = (entries: readonly Fields[], unrecordedCount = 0): Fields => ok({ entries, unrecordedCount });
export const queueOf = (currentIssue: number | null, queuedIssues: readonly number[], projectId = PROJECT): Fields =>
  ({ projectId, currentIssue, queuedIssues });

/** 一步：哪一步、第几分钟进的（查不到写 null）、时间准不准。 */
type Step = readonly [stage: string, minute: number | null, precision?: string];
export const progressOf = ([stage, minute, precision = "exact"]: Step): Fields =>
  ({ stage, since: minute === null ? null : at(minute), precision });

/** `journal.listOpen` 的一条。 */
export function openIssue(issue: number, steps: readonly Step[], projectId = PROJECT): Fields {
  return {
    projectId, repo: "acme/widgets", issue, groupId: "wg-101-abc123",
    progress: {
      done: steps.length === 0, startedAt: at(0), mergedAt: null, rejections: { review: 0, judge: 0 }, atLeast: false, fixesAfterMerge: [],
      steps: steps.map((step) => ({ ...progressOf(step), terminalId: "m1:t_w", endedAt: null })),
    },
  };
}

/** `journal.listByTime` 的一笔合入。 */
export function mergedEntry(issue: number, minute: number | null, prNumber: number | null, projectId = PROJECT): Fields {
  return {
    kind: "merged", id: `${projectId}/${String(issue)}/${String(prNumber)}/${String(minute)}`, occurredAt: minute === null ? null : at(minute),
    precision: minute === null ? "unknown" : "exact", recordedAt: at(minute ?? 0), source: "live", projectId, repo: "acme/widgets",
    groupId: "wg-101-abc123", issue, role: null, step: null, terminalId: null, agent: null, model: null, prNumber, commit: null, note: null,
    reportKind: null, isLead: null,
  };
}

export const info = (number: number, title: string, fields: Fields = {}): Fields =>
  ({ projectId: PROJECT, number, title, parentNumber: null, childNumbers: [], closed: false, ...fields });

/** 不止一层的单：每张大单带哪几张。`missing` 里的只有别人提到它，自己查不到。 */
export function tree(
  parents: Readonly<Record<number, readonly number[]>>,
  { closed = [], missing = [] }: { readonly closed?: readonly number[]; readonly missing?: readonly number[] } = {},
  titleOf: (number: number) => string = (number) => `issue ${String(number)}`,
): Fields {
  const links = Object.entries(parents).map(([parent, children]) => ({ parent: Number(parent), children }));
  const numbers = new Set([...links.flatMap(({ parent, children }) => [parent, ...children]), ...closed]);
  return ok([...numbers].filter((number) => !missing.includes(number)).map((number) => info(number, titleOf(number), {
    parentNumber: links.find(({ children }) => children.includes(number))?.parent ?? null,
    childNumbers: links.find(({ parent }) => parent === number)?.children ?? [],
    closed: closed.includes(number),
  })));
}

export const issueRef = (number: number, title: string | null, projectId = PROJECT): Fields =>
  ({ projectId, projectName: PROJECT_NAMES[projectId] ?? null, number, title });

export const PROJECTS = ok([
  { projectId: PROJECT, projectName: PROJECT_NAMES[PROJECT], liaisonAgentId: LIAISON },
  { projectId: OTHER_PROJECT, projectName: PROJECT_NAMES[OTHER_PROJECT], liaisonAgentId: null },
]);
const NOTHING: Readonly<Record<SourceName | "now", unknown>> = {
  now: at(600),
  waitingAgents: ok([]), openReports: ok([]), reviewIssues: reviewsOf([]), openIssues: openOf([]), mergedEntries: mergedOf([]),
  groupQueues: ok([]), issueInfo: ok([]),
  projects: PROJECTS,
};

const BlockSchema = z.looseObject({ status: z.string(), gaps: z.array(z.unknown()), items: z.array(z.looseObject({})).optional() });
const OverviewSchema = z.looseObject({
  generatedAt: z.string(), waiting: BlockSchema, inProgress: BlockSchema, queued: BlockSchema, justMerged: BlockSchema,
});
export type Overview = z.infer<typeof OverviewSchema>;

/** 没摆的来源都是「查到了、什么都没有」。 */
export async function buildOverview(sources: Sources): Promise<Overview> {
  const loaded: unknown = await import(BUILD_MODULE);
  const build: unknown = Reflect.get(Object(loaded), "buildWorkOverview");
  if (typeof build !== "function") throw new Error(`${BUILD_MODULE} has no buildWorkOverview export`);
  return OverviewSchema.parse(Reflect.apply(build, undefined, [{ ...NOTHING, ...sources }]));
}

export const okBlock = (items: readonly unknown[], gaps: readonly Fields[] = [], unrecordedCount = 0): Fields =>
  ({ status: "ok", items, gaps, unrecordedCount });

/** 一块里各条的单号，照返回的顺序。 */
export const numbersOf = (block: Overview["waiting"]): unknown[] =>
  z.array(z.looseObject({ issue: z.looseObject({ number: z.number() }) })).parse(block.items).map((item) => item.issue.number);
