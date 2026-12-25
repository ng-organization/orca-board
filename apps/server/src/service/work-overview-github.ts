import { ISSUES_LIST_MAX_ITEMS, IsoTimestampSchema, type GithubUnavailableReason } from "@orca-board/contract";
import { z } from "zod";
import type { GithubReadResult } from "../adapters/github-cli-rules.ts";
import { scrubHomePaths } from "../adapters/path-scrubber.ts";
import type { ServicePartDeps } from "./service-parts.ts";
import type { IssueInfo, ProjectId } from "./work-overview-types.ts";

// Every work group shares one GitHub account, so issues are asked for as lists. Single issues are only
// asked for when another source names them, and never more than a few per round.

const REVIEW_LABEL = "ready-for-human";
const JSON_FIELDS = "number,title,url,state,labels,updatedAt,parent,subIssues";
const MAX_VIEWS_PER_ROUND = 20;
const MAX_LABEL_READS_PER_ROUND = 20;
const PARALLEL_REQUESTS = 5;
const EVENTS_PER_PAGE = 100;
const MAX_EVENT_PAGES = 10;
const HOUR_MS = 60 * 60 * 1_000;
/** GitHub closes the issue a little after the merge, and answers may be served from a short cache. */
const CLOSING_DELAY_MS = 60 * 1_000;

type GithubCli = NonNullable<ServicePartDeps["githubCli"]>;
type Reason = GithubUnavailableReason;

const LinkSchema = z.object({ number: z.number().int().min(1), title: z.string(), state: z.enum(["OPEN", "CLOSED"]), url: z.url() });
const IssueSchema = z.object({
  number: z.number().int().min(1),
  title: z.string(),
  url: z.url(),
  state: z.enum(["OPEN", "CLOSED"]),
  labels: z.array(z.object({ name: z.string() })),
  updatedAt: IsoTimestampSchema,
  parent: LinkSchema.nullable(),
  subIssues: z.object({ nodes: z.array(LinkSchema), totalCount: z.number().int().nonnegative() }),
});
const EventsSchema = z.array(z.object({
  event: z.string().optional(),
  created_at: IsoTimestampSchema.nullish(),
  label: z.object({ name: z.string() }).nullish(),
}));

interface KnownIssue {
  readonly number: number;
  readonly title: string;
  readonly closed: boolean;
  readonly needsReview: boolean;
  readonly updatedAt: string;
  readonly parentNumber: number | null;
  readonly children: readonly { readonly number: number; readonly title: string; readonly closed: boolean }[];
  /** GitHub counts more sub-issues than it listed. */
  readonly childrenCut: boolean;
  readonly askedAtMs: number;
}
type IssueMap = ReadonlyMap<number, KnownIssue>;

interface Lists {
  readonly askedAtMs: number;
  readonly issues: IssueMap;
  readonly openFailure: Reason | null;
  readonly closedFailure: Reason | null;
}

/** What was asked for since `startedMs`; the allowances are shared by every query of the round. */
interface Round {
  readonly startedMs: number;
  viewsLeft: number;
  labelReadsLeft: number;
  readonly viewed: Map<number, KnownIssue>;
  readonly absent: Map<number, Reason>;
}

export interface ProjectRequest {
  /** `null`: the repository could not be looked up. */
  readonly remote: string | null;
  /** Issues that other sources name, the most important ones first. */
  readonly mentioned: readonly number[];
  /** Issues named only for their titles (e.g. from the inbox): looked up after `mentioned` with whatever allowance is left, without affecting `infoFailures`. */
  readonly titleOnly?: readonly number[];
  /** Set to `false` when the project is only named for titles, so review timelines are not read. */
  readonly includeReviews?: boolean;
  /** When each issue was last merged, as far as the journal knows. */
  readonly mergedAtMs: ReadonlyMap<number, number>;
  readonly nowMs: number;
}

export interface ProjectIssuesResult {
  readonly infos: readonly IssueInfo[];
  readonly infoFailures: readonly Reason[];
  readonly reviews: readonly { readonly projectId: ProjectId; readonly number: number; readonly labeledAt: string | null }[];
  readonly reviewFailures: readonly Reason[];
}

export interface ProjectIssuesOptions {
  readonly githubCli: GithubCli;
  readonly refreshSeconds: number;
  readonly mergedHours: number;
  readonly onFailure: (projectId: ProjectId, reason: Reason) => void;
}

const isPresent = <Value>(value: Value | null): value is Value => value !== null;

/** The repository an issue is in, from the address of the issue. */
function repoOf(url: string): string {
  const { host, pathname } = new URL(url);
  return [host, ...pathname.split("/").slice(1, 3)].join("/").toLowerCase();
}

function toKnownIssue(raw: z.infer<typeof IssueSchema>, askedAtMs: number): KnownIssue {
  const { number, title, url: ownUrl, state, labels, updatedAt, parent, subIssues } = raw;
  // Not compared with the address the project is registered under: that may be from before a rename.
  const isSameRepo = ({ url }: { readonly url: string }): boolean => repoOf(url) === repoOf(ownUrl);
  return {
    number, title, updatedAt, askedAtMs,
    closed: state === "CLOSED",
    needsReview: labels.some(({ name }) => name === REVIEW_LABEL),
    parentNumber: parent !== null && isSameRepo(parent) ? parent.number : null,
    children: subIssues.nodes.filter(isSameRepo)
      .map((child) => ({ number: child.number, title: child.title, closed: child.state === "CLOSED" })),
    childrenCut: subIssues.totalCount > subIssues.nodes.length,
  };
}

/** The issues of one project, kept between queries. */
export class ProjectIssues {
  private readonly projectId: ProjectId;
  private readonly options: ProjectIssuesOptions;
  private lists: Lists | null = null;
  private round: Round | null = null;
  /** Closed issues that were asked for once; the lists win if one is opened again. */
  private readonly closedIssues = new Map<number, KnownIssue>();
  /** `null` when it could not be told, which stays so until the issue changes. */
  private readonly labelTimes = new Map<number, { readonly updatedAt: string; readonly labeledAt: string | null }>();
  /** Issues whose label time was asked for, the one asked longest ago first. */
  private readonly labelReads = new Set<number>();

  constructor(projectId: ProjectId, options: ProjectIssuesOptions) {
    this.projectId = projectId;
    this.options = options;
  }

  async load(request: ProjectRequest): Promise<ProjectIssuesResult> {
    const { remote, nowMs, titleOnly = [], includeReviews = true } = request;
    const lists = await this.readLists(remote, nowMs);
    const round = this.currentRound(nowMs);
    // When even the lists failed, asking for single issues would only fail as well.
    const reachable = lists.openFailure === null && lists.closedFailure === null ? remote : null;
    const viewFailure = await this.viewBatches(reachable, (known) => this.inspectFamilies(request.mentioned, known).missing, lists, round);
    const { missing, incomplete } = this.inspectFamilies(request.mentioned, this.knownIssues(lists, round));
    // Title-only issues use whatever allowance `mentioned` left, without walking their families or affecting `infoFailures`.
    if (viewFailure === null && titleOnly.length > 0) {
      const unique = [...new Set(titleOnly)];
      await this.viewBatches(reachable, (known) => unique.filter((number) => !known.has(number)), lists, round);
    }
    const known = this.knownIssues(lists, round);
    const listFailures = [lists.openFailure, lists.closedFailure].filter(isPresent);
    const missingFailures = missing.map((number) => round.absent.get(number) ?? viewFailure ?? listFailures[0] ?? "failed");
    const isCut = [...lists.issues.values()].filter((issue) => !issue.closed).length >= ISSUES_LIST_MAX_ITEMS;
    const cutFailures: readonly Reason[] = isCut ? ["failed"] : [];
    const reviews = includeReviews ? await this.readReviews(reachable, lists, round) : { items: [], failures: [] };
    return {
      infos: this.toInfos(known, request),
      infoFailures: [...listFailures, ...cutFailures, ...missingFailures, ...(incomplete ? ["failed" as const] : [])],
      reviews: reviews.items,
      reviewFailures: includeReviews ? [...(reachable === null ? listFailures : reviews.failures), ...cutFailures] : [],
    };
  }

  private fail(reason: Reason): Reason {
    this.options.onFailure(this.projectId, reason);
    return reason;
  }

  /** A failure is never kept: the next query asks again, and until then the last good lists are used. */
  private async readLists(remote: string | null, nowMs: number): Promise<Lists> {
    const last = this.lists;
    if (remote === null) {
      return { askedAtMs: nowMs, issues: last?.issues ?? new Map(), openFailure: "failed", closedFailure: "failed" };
    }
    if (last !== null && nowMs - last.askedAtMs < this.options.refreshSeconds * 1_000) return last;
    // A whole hour, so that the request stays the same for a while and can be answered from the cache of `gh`.
    const closedSince = new Date((Math.floor(nowMs / HOUR_MS) - this.options.mergedHours - 1) * HOUR_MS).toISOString();
    const [open, closed] = await Promise.all([
      this.readList(remote, ["--state", "open"], nowMs),
      this.readList(remote, ["--state", "closed", "--search", `closed:>=${closedSince}`], nowMs),
    ]);
    const failures = { openFailure: open.failure, closedFailure: closed.failure };
    const isComplete = open.failure === null && closed.failure === null;
    if (!isComplete && last !== null) return { ...last, ...failures };
    // Open wins: an issue closed while the lists were read is found closed next time.
    const issues = new Map([...closed.issues, ...open.issues].map((issue) => [issue.number, issue]));
    const lists = { askedAtMs: nowMs, issues, ...failures };
    if (isComplete) this.lists = lists;
    return lists;
  }

  private async readList(remote: string, filter: readonly string[], nowMs: number): Promise<{ readonly issues: readonly KnownIssue[]; readonly failure: Reason | null }> {
    const args = ["issue", "list", ...filter, "--limit", String(ISSUES_LIST_MAX_ITEMS), "--json", JSON_FIELDS];
    const result = await this.options.githubCli.readJson(remote, args);
    const parsed = this.parse(result, z.array(IssueSchema));
    if (!parsed.ok) return { issues: [], failure: this.fail(parsed.reason) };
    return { issues: parsed.data.map((issue) => toKnownIssue(issue, nowMs)), failure: null };
  }

  private parse<Data>(result: GithubReadResult, schema: z.ZodType<Data>): { readonly ok: true; readonly data: Data } | { readonly ok: false; readonly reason: Reason } {
    if (!result.ok) return result;
    const parsed = schema.safeParse(result.data);
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, reason: "failed" };
  }

  private currentRound(nowMs: number): Round {
    if (this.round === null || nowMs - this.round.startedMs >= this.options.refreshSeconds * 1_000) {
      this.round = { startedMs: nowMs, viewsLeft: MAX_VIEWS_PER_ROUND, labelReadsLeft: MAX_LABEL_READS_PER_ROUND, viewed: new Map(), absent: new Map() };
    }
    return this.round;
  }

  private knownIssues(lists: Lists, round: Round): IssueMap {
    return new Map([...this.closedIssues, ...round.viewed, ...lists.issues]);
  }

  /** Follows parents and sub-issues of the mentioned issues, as far as they are known. */
  private inspectFamilies(mentioned: readonly number[], known: IssueMap): { readonly missing: readonly number[]; readonly incomplete: boolean } {
    const reached = new Set(mentioned);
    const missing: number[] = [];
    let incomplete = false;
    // A set also walks over what is added on the way, and never twice over the same issue.
    for (const number of reached) {
      const issue = known.get(number);
      if (issue === undefined) {
        missing.push(number);
        continue;
      }
      incomplete ||= issue.childrenCut;
      if (issue.parentNumber !== null) reached.add(issue.parentNumber);
      // What the parent says about a closed sub-issue is enough, see `toInfos`.
      for (const child of issue.children) if (!child.closed || known.has(child.number)) reached.add(child.number);
    }
    return { missing, incomplete };
  }

  /** Returns why it stopped early, if it did. */
  private async viewBatches(remote: string | null, pickMissing: (known: IssueMap) => readonly number[], lists: Lists, round: Round): Promise<Reason | null> {
    if (remote === null) return null;
    for (;;) {
      const batch = pickMissing(this.knownIssues(lists, round)).filter((number) => !round.absent.has(number))
        .slice(0, Math.min(PARALLEL_REQUESTS, round.viewsLeft));
      if (batch.length === 0) return null;
      round.viewsLeft -= batch.length;
      const failures = await Promise.all(batch.map((number) => this.viewIssue(remote, number, round)));
      const failure = failures.find(isPresent);
      if (failure !== undefined) return failure;
    }
  }

  private async viewIssue(remote: string, number: number, round: Round): Promise<Reason | null> {
    const result = await this.options.githubCli.readJson(remote, ["issue", "view", String(number), "--json", JSON_FIELDS]);
    if (!result.ok && result.notFound === true) {
      round.absent.set(number, result.reason);
      return null;
    }
    const parsed = this.parse(result, IssueSchema);
    if (!parsed.ok) return this.fail(parsed.reason);
    const issue = toKnownIssue(parsed.data, round.startedMs);
    // Kept under the number that was asked for, so that the same question is not asked again.
    (issue.closed ? this.closedIssues : round.viewed).set(number, issue);
    return null;
  }

  private toInfos(known: IssueMap, { mergedAtMs }: ProjectRequest): readonly IssueInfo[] {
    const { projectId } = this;
    const infos = [...known.values()].map((issue): IssueInfo => ({
      projectId, number: issue.number, title: scrubHomePaths(issue.title), parentNumber: issue.parentNumber,
      childNumbers: issue.children.map((child) => child.number),
      closed: issue.closed || (mergedAtMs.get(issue.number) ?? -Infinity) > issue.askedAtMs - CLOSING_DELAY_MS,
    }));
    const closedChildren = [...known.values()].flatMap((parent) => parent.children
      .filter((child) => child.closed && !known.has(child.number))
      .map((child): IssueInfo => ({
        projectId, number: child.number, title: scrubHomePaths(child.title), parentNumber: parent.number, childNumbers: [], closed: true,
      })));
    return [...infos, ...closedChildren];
  }

  private async readReviews(remote: string | null, lists: Lists, round: Round): Promise<{ readonly items: ProjectIssuesResult["reviews"]; readonly failures: readonly Reason[] }> {
    const issues = [...lists.issues.values()].filter((issue) => issue.needsReview && !issue.closed);
    const unread = issues.filter((issue) => this.labelTimes.get(issue.number)?.updatedAt !== issue.updatedAt);
    // Those never asked for come first, then the others in turn, so that a failing one cannot hold up the rest.
    const askedBefore = [...this.labelReads];
    const queue = unread.toSorted((left, right) => askedBefore.indexOf(left.number) - askedBefore.indexOf(right.number));
    const failures: Reason[] = [];
    while (remote !== null && failures.length === 0) {
      const batch = queue.splice(0, Math.min(PARALLEL_REQUESTS, round.labelReadsLeft));
      if (batch.length === 0) break;
      round.labelReadsLeft -= batch.length;
      failures.push(...(await Promise.all(batch.map((issue) => this.readLabelTime(remote, issue)))).filter(isPresent));
    }
    const items = issues.map(({ number, updatedAt }) => {
      const read = this.labelTimes.get(number);
      return { projectId: this.projectId, number, labeledAt: read?.updatedAt === updatedAt ? read.labeledAt : null };
    });
    const isUnknown = items.some(({ labeledAt }) => labeledAt === null);
    return { items, failures: failures.length === 0 && isUnknown ? ["failed"] : failures };
  }

  private async readLabelTime(remote: string, { number, updatedAt }: KnownIssue): Promise<Reason | null> {
    this.labelReads.delete(number);
    this.labelReads.add(number);
    let labeledAt: string | null = null;
    for (let page = 1; page <= MAX_EVENT_PAGES; page += 1) {
      const path = `repos/{owner}/{repo}/issues/${String(number)}/timeline?per_page=${String(EVENTS_PER_PAGE)}&page=${String(page)}`;
      const parsed = this.parse(await this.options.githubCli.readApi(remote, path), EventsSchema);
      if (!parsed.ok) return this.fail(parsed.reason);
      const labeled = parsed.data.findLast(({ event, label }) => event === "labeled" && label?.name === REVIEW_LABEL);
      labeledAt = labeled?.created_at ?? labeledAt;
      if (parsed.data.length < EVENTS_PER_PAGE) {
        this.labelTimes.set(number, { updatedAt, labeledAt });
        return null;
      }
    }
    // The latest label may be on a page that was not read, so an earlier one must not pass for it.
    this.labelTimes.set(number, { updatedAt, labeledAt: null });
    this.fail("failed");
    return null;
  }
}
