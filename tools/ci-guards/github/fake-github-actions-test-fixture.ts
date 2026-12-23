import { parseJson } from "@orca-board/contract";
import { z } from "zod";

export const ISSUE = 48;
export const PR = 91;
const HEAD = "aaaaaaa1";
export const LABEL_AT_MS = Date.parse("2026-12-23T00:00:00Z");
export const RERUN_REFUSED = "Unable to re-run this workflow run";
export const COMMENT_REFUSED = "Unable to create comment because issue is locked";
export const WORKFLOWS = ["ci.yml", "pr-policy-guard.yml"] as const;
const CommentRequestSchema = z.object({ body: z.string() });

type Workflow = (typeof WORKFLOWS)[number];
type Action = "cancel" | "force-cancel" | "rerun";

export interface FakeRun {
  readonly id: number;
  readonly workflow: Workflow;
  readonly sha: string;
  /** 收到取消、强制取消以后过多久结束；null 表示一直不结束。 */
  readonly endsAfterMs: { readonly cancel: number | null; readonly force: number | null };
  startedAtMs: number | null;
  status: "in_progress" | "completed";
  conclusion: string | null;
  attempt: number;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

export function makeRun(
  overrides: Partial<FakeRun> & Pick<FakeRun, "id" | "workflow">,
): FakeRun {
  const status = overrides.status ?? "in_progress";
  return {
    sha: HEAD,
    endsAfterMs: { cancel: 3_000, force: 3_000 },
    startedAtMs: LABEL_AT_MS - 60_000,
    conclusion: status === "completed" ? "failure" : null,
    attempt: 1,
    ...overrides,
    status,
  };
}

function reply(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status });
}

/** 一个 PR 的假 GitHub：取消、强制取消、重跑、留言、推新提交都会改它的状态。 */
export class FakeGitHub {
  nowMs = LABEL_AT_MS + 20_000;
  headSha = HEAD;
  refuseRerun = false;
  refuseComment = false;
  /** 收到某种请求、还没处理时，外面同时发生的事。 */
  onRequest: Partial<Record<Action, () => void>> = {};
  readonly comments: { readonly target: number; readonly body: string }[] = [];
  readonly requests: { readonly action: Action; readonly runId: number }[] = [];
  readonly runs: FakeRun[];
  private events: { readonly atMs: number; readonly fire: () => void }[] = [];
  private sleeps = 0;

  constructor(...runs: readonly FakeRun[]) {
    this.runs = [...runs];
  }

  readonly now = (): number => this.nowMs;

  readonly sleep = (ms: number): Promise<void> => {
    this.sleeps += 1;
    if (this.sleeps > 5_000) throw new Error("等了 5000 次还不停手");
    const until = this.nowMs + ms;
    for (;;) {
      const next = this.events
        .filter((event) => event.atMs <= until)
        .sort((a, b) => a.atMs - b.atMs)[0];
      if (next === undefined) break;
      this.events = this.events.filter((event) => event !== next);
      this.nowMs = Math.max(this.nowMs, next.atMs);
      next.fire();
    }
    this.nowMs = until;
    return Promise.resolve();
  };

  after(ms: number, fire: () => void): void {
    this.events.push({ atMs: this.nowMs + ms, fire });
  }

  push(sha: string): void {
    this.headSha = sha;
    WORKFLOWS.forEach((workflow, index) => {
      this.runs.push(makeRun({ id: 9001 + index, workflow, sha, startedAtMs: this.nowMs }));
    });
  }

  /** 重新跑起来；ci.yml 同一个 PR 只留一遍，别的在跑的会被挤掉。 */
  restart(run: FakeRun): void {
    if (run.workflow === "ci.yml") {
      for (const other of this.runs) {
        if (other !== run && other.workflow === run.workflow) this.end(other);
      }
    }
    Object.assign(run, { status: "in_progress", conclusion: null, startedAtMs: this.nowMs });
    run.attempt += 1;
  }

  actionsOn(run: FakeRun): readonly Action[] {
    return this.requests.filter((req) => req.runId === run.id).map((req) => req.action);
  }

  readonly fetchImpl = (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
    return Promise.resolve(
      init?.method === "POST" ? this.post(path, init.body) : this.get(path, url.searchParams),
    );
  };

  private end(run: FakeRun): void {
    if (run.status === "completed") return;
    Object.assign(run, { status: "completed", conclusion: "cancelled" });
  }

  private get(path: string, query: URLSearchParams): Response {
    const pr = {
      number: PR,
      body: `Closes #${String(ISSUE)}`,
      state: "open",
      base: { sha: "0000000", ref: "main" },
      head: { sha: this.headSha, ref: "feat/x" },
    };
    if (path === "/pulls") return reply(200, [pr]);
    if (path === `/pulls/${String(PR)}`) return reply(200, pr);
    const shown = this.runs.map((run) => ({
      id: run.id,
      name: run.workflow.replace(".yml", ""),
      path: `.github/workflows/${run.workflow}`,
      event: run.workflow === "ci.yml" ? "pull_request" : "pull_request_target",
      status: run.status,
      conclusion: run.conclusion,
      head_sha: run.sha,
      head_branch: "feat/x",
      run_attempt: run.attempt,
      html_url: `https://github.com/o/r/actions/runs/${String(run.id)}`,
      ...(run.startedAtMs === null ? {} : { run_started_at: iso(run.startedAtMs) }),
    }));
    if (path === "/actions/runs") {
      const wanted = (key: string, value: string): boolean =>
        (query.get(key) ?? value) === value;
      const hits = shown.filter(
        (run) =>
          wanted("head_sha", run.head_sha) &&
          wanted("branch", run.head_branch) &&
          wanted("event", run.event) &&
          wanted("status", run.status),
      );
      return reply(200, { total_count: hits.length, workflow_runs: hits });
    }
    const one = shown.find((run) => path === `/actions/runs/${String(run.id)}`);
    return one === undefined ? reply(404, { message: `假 GitHub 没有 ${path}` }) : reply(200, one);
  }

  private post(path: string, body: unknown): Response {
    const comment = /^\/issues\/(\d+)\/comments$/u.exec(path);
    if (comment !== null) {
      if (this.refuseComment) return reply(403, { message: COMMENT_REFUSED });
      const parsed = parseJson(z.string().parse(body), CommentRequestSchema);
      this.comments.push({ target: Number(comment[1]), body: parsed.body });
      return reply(201, { id: this.comments.length });
    }
    const match = /^\/actions\/runs\/(\d+)\/(cancel|force-cancel|rerun)$/u.exec(path);
    const run = this.runs.find((item) => item.id === Number(match?.[1]));
    if (match === null || run === undefined) return reply(404, { message: `假 GitHub 没有 ${path}` });
    const action = z.enum(["cancel", "force-cancel", "rerun"]).parse(match[2]);
    this.requests.push({ action, runId: run.id });
    this.onRequest[action]?.();
    if (action === "rerun") {
      if (this.refuseRerun || run.status !== "completed") return reply(403, { message: RERUN_REFUSED });
      this.restart(run);
      return reply(201);
    }
    if (run.status === "completed") return reply(409, { message: "Cannot cancel a completed run" });
    const delay = action === "cancel" ? run.endsAfterMs.cancel : run.endsAfterMs.force;
    const { attempt } = run;
    if (delay !== null) {
      this.after(delay, () => {
        if (run.attempt === attempt) this.end(run);
      });
    }
    return reply(202);
  }
}
