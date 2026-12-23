// 内存里的假 gh：按后台真会发的参数回答（--state、--search、--limit、--json 都照算），记下每次调用。
// 返回的形状照 gh 2.103 的真输出：`parent` 是一张单或 null，`subIssues` 是 `{ nodes, totalCount }`。
// 参数先过后台现成的检查（buildReadJsonArgv、buildReadApiArgv）：真 gh 那层会拒的，这里也拒。
import type { GithubUnavailableReason } from "@orca-board/contract";
import { buildReadApiArgv, buildReadJsonArgv, parseGithubRemote, type GithubReadResult } from "../adapters/github-cli-rules.ts";

export const REMOTE = "github.com/acme/widgets";
const DEFAULT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 100;

interface LabelEvent {
  readonly event: string;
  readonly label?: string;
  readonly at: string;
}

export interface FakeIssue {
  readonly number: number;
  readonly title: string;
  readonly state?: "OPEN" | "CLOSED";
  readonly closedAt?: string;
  readonly labels?: readonly string[];
  readonly updatedAt?: string;
  /** 单号，或别的仓库的整条地址。 */
  readonly parent?: number | string;
  readonly children?: readonly (number | string)[];
  /** GitHub 说的小单总数；不写就是给出来的这几张。 */
  readonly childrenTotal?: number;
  /** 时间线，从早到晚。 */
  readonly timeline?: readonly LabelEvent[];
}

export interface GhCall {
  readonly remote: string;
  /** `list open`、`list closed`、`view 12`、`timeline 12`，别的照原样。 */
  readonly what: string;
  readonly args: readonly string[];
}

export function flagOf(args: readonly string[], name: string): string | undefined {
  const joined = args.find((arg) => arg.startsWith(`${name}=`));
  const index = args.indexOf(name);
  return joined?.slice(name.length + 1) ?? (index === -1 ? undefined : args[index + 1]);
}

function describeJsonCall(args: readonly string[]): string {
  const [topic, action, subject] = args;
  if (topic === "issue" && action === "list") return `list ${flagOf(args, "--state") ?? "open"}`;
  return topic === "issue" && action === "view" ? `view ${subject ?? ""}` : args.join(" ");
}

function matchesSearch(issue: FakeIssue, search: string): boolean {
  return [...search.matchAll(/\b(closed|updated):(>=?)(\S+)/gu)].every(([, field, operator, raw]) => {
    const at = field === "closed" ? issue.closedAt : issue.updatedAt ?? issue.closedAt;
    if (at === undefined || raw === undefined) return false;
    const [left, right] = [Date.parse(at), Date.parse(raw)];
    return operator === ">" ? left > right : left >= right;
  });
}

export class FakeGithub {
  readonly calls: GhCall[] = [];
  /** 说了原因的那次调用就失败。 */
  failWhen: (call: GhCall) => GithubUnavailableReason | undefined = () => undefined;
  /** 说了内容的那次调用照这个回，不看单子。 */
  answerWith: (call: GhCall) => unknown = () => undefined;
  /** 每次回答前先等它。 */
  gate: Promise<void> = Promise.resolve();
  /** 改过名的仓库，旧名对新名：照旧名问得到，回来的 `url` 都是新名。 */
  readonly renamed = new Map<string, string>();
  private readonly repos = new Map<string, readonly FakeIssue[]>();

  setIssues(issues: readonly FakeIssue[], remote = REMOTE): void {
    this.repos.set(remote, issues);
  }

  /** 问过几次；`prefix` 是 `list`、`view 12` 这样的开头。 */
  count(prefix: string, remote?: string): number {
    return this.calls.filter((call) => call.what.startsWith(prefix) && (remote === undefined || call.remote === remote)).length;
  }

  readonly readJson = async (remote: string, args: readonly string[]): Promise<GithubReadResult> => {
    const call = { remote, what: describeJsonCall(args), args };
    return this.answer(call, () => {
      const target = parseGithubRemote(remote);
      if (target === null || buildReadJsonArgv(args, target.slug) === null) return { ok: false, reason: "failed" };
      if (call.what.startsWith("list ")) return { ok: true, data: this.list(call) };
      const found = this.issuesOf(remote).find((issue) => call.what === `view ${String(issue.number)}`);
      return found === undefined ? { ok: false, reason: "failed", notFound: true } : { ok: true, data: this.toJson(remote, found, args) };
    });
  };

  readonly readApi = async (remote: string, path: string): Promise<GithubReadResult> => {
    const target = parseGithubRemote(remote);
    const resolved = target === null ? undefined : buildReadApiArgv(path, target)?.[3];
    const [, number, query = ""] = /\/issues\/(\d+)\/(?:timeline|events)(?:\?(.*))?$/u.exec(resolved ?? "") ?? [];
    return this.answer({ remote, what: `timeline ${number ?? path}`, args: [path] }, () => {
      const found = this.issuesOf(remote).find((issue) => String(issue.number) === number);
      if (found === undefined) return { ok: false, reason: "no_access" };
      const params = new URLSearchParams(query);
      const size = Math.min(Number(params.get("per_page") ?? DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE);
      const start = (Number(params.get("page") ?? 1) - 1) * size;
      const events = (found.timeline ?? []).slice(start, start + size);
      return { ok: true, data: events.map(({ event, label, at }) => ({ event, created_at: at, ...(label === undefined ? {} : { label: { name: label } }) })) };
    });
  };

  private async answer(call: GhCall, compute: () => GithubReadResult): Promise<GithubReadResult> {
    this.calls.push(call);
    // 先记下这次怎么答，再等：等的时候测试改了别的，不影响已经发出去的这次。
    const reason = this.failWhen(call);
    const canned = this.answerWith(call);
    const result: GithubReadResult = reason !== undefined ? { ok: false, reason } : canned !== undefined ? { ok: true, data: canned } : compute();
    await this.gate;
    return result;
  }

  private issuesOf(remote: string): readonly FakeIssue[] {
    return this.repos.get(remote) ?? [];
  }

  private list({ remote, args }: GhCall): unknown[] {
    const state = (flagOf(args, "--state") ?? "open").toUpperCase();
    return this.issuesOf(remote)
      .filter((issue) => state === "ALL" || (issue.state ?? "OPEN") === state)
      .filter((issue) => matchesSearch(issue, flagOf(args, "--search") ?? ""))
      .slice(0, Number(flagOf(args, "--limit") ?? DEFAULT_PAGE_SIZE))
      .map((issue) => this.toJson(remote, issue, args));
  }

  private link(remote: string, ref: number | string): Record<string, unknown> {
    const url = typeof ref === "string" ? ref : `https://${this.renamed.get(remote) ?? remote}/issues/${String(ref)}`;
    const number = Number(url.split("/").at(-1));
    const known = typeof ref === "number" ? this.issuesOf(remote).find((issue) => issue.number === ref) : undefined;
    return { id: `I_${String(number)}`, number, state: known?.state ?? "OPEN", title: known?.title ?? "Somewhere else", url };
  }

  /** 跟真 gh 一样，只给 `--json` 点名要的字段。 */
  private toJson(remote: string, issue: FakeIssue, args: readonly string[]): Record<string, unknown> {
    const children = issue.children ?? [];
    const all: Record<string, unknown> = {
      ...this.link(remote, issue.number), title: issue.title, state: issue.state ?? "OPEN", closed: issue.state === "CLOSED",
      closedAt: issue.closedAt ?? null, updatedAt: issue.updatedAt ?? issue.closedAt ?? "2026-12-20T00:00:00Z",
      labels: (issue.labels ?? []).map((name) => ({ id: `LA_${name}`, name, description: "", color: "ededed" })),
      parent: issue.parent === undefined ? null : this.link(remote, issue.parent),
      subIssues: { nodes: children.map((child) => this.link(remote, child)), totalCount: issue.childrenTotal ?? children.length },
    };
    return Object.fromEntries((flagOf(args, "--json") ?? "").split(",").map((field) => [field, all[field]]));
  }
}
