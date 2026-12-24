// #1139 验收夹具：假 GitHub。一张 PR 表（来自真 git 夹具），经后台已有的三条 GitHub 读路径给出同一份事实，
// 「已合入 PR 的头提交」从哪条读都一样，实现任选其一（测试不绑定）：
// - StartServerOptions.githubMergeAdapter：inspectPullRequestMergeState({ pr }) 回该 PR 的 state / headRefOid；
// - StartServerOptions.createGithubCliAdapter：readJson(remote, ["pr", "list", "--head", <分支>, "--state", "merged", ...])
//   回 [{ number, url, state, headRefName, headRefOid, ... }]，`pr view <号|分支>` 回单个 PR；
// - 在目标机器上经 machine.exec 跑 `gh pr list ...` / `gh pr view ...`：stdout 是同样的 JSON（不处理 --jq）。
// 另外 orca-merges 文档里预置了本组每个已合入 PR 的 merged 任务（headCommit = PR 头提交，已回报过，后台不会重发）。
// 项目远端：projectResolver.lookupRemoteRepo(PROJECT_ID) = github.com/acme/widgets。
import { deriveLocalProjectId } from "@orca-board/contract";
import type { GithubCliAdapter } from "../adapters/github-cli.ts";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import { MERGE_REMOTE, MERGE_REPO_SLUG } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { StartServerOptions } from "../index.ts";
import type { FakePr } from "./work-groups-reap-git-test-fixture.ts";
import { PROJECT_ID } from "./work-groups-805-test-fixture.ts";

const MERGED_AT = "2026-12-21T08:00:00Z";

interface GhAnswer {
  readonly stdout: string;
  readonly code: number;
}

export interface FakeGithub {
  readonly prs: readonly FakePr[];
  prUrl(pr: FakePr): string;
  prOf(branch: string): FakePr;
  /** 机器上跑 `gh <args>` 时的回包。 */
  answerGh(args: readonly string[]): GhAnswer;
  /** orca-merges 文档：本组每个已合入 PR 一条已回报的 merged 任务。 */
  mergesDoc(groupId: string): unknown;
  /** 起后台时要带上的注入项。 */
  readonly serverOptions: Pick<StartServerOptions, "githubMergeAdapter" | "createGithubCliAdapter" | "projectResolver" | "mergePollIntervalMs">;
}

function flagValue(args: readonly string[], ...flags: readonly string[]): string | undefined {
  for (const flag of flags) {
    const at = args.indexOf(flag);
    if (at !== -1) return args[at + 1];
    const inline = args.find((arg) => arg.startsWith(`${flag}=`));
    if (inline !== undefined) return inline.slice(flag.length + 1);
  }
  return undefined;
}

function matchesState(pr: FakePr, state: string): boolean {
  if (state === "all") return true;
  if (state === "merged" || state === "closed") return pr.state === "MERGED";
  return pr.state === "OPEN";
}

export function createFakeGithub(prs: readonly FakePr[]): FakeGithub {
  const prUrl = (pr: FakePr): string => `https://github.com/${MERGE_REPO_SLUG}/pull/${String(pr.number)}`;
  const prJson = (pr: FakePr): Readonly<Record<string, unknown>> => ({
    number: pr.number, url: prUrl(pr), state: pr.state, headRefName: pr.branch, headRefOid: pr.headRefOid,
    baseRefName: "main", isCrossRepository: false, mergedAt: pr.state === "MERGED" ? MERGED_AT : null,
  });
  const prList = (args: readonly string[]): readonly unknown[] => {
    const head = flagValue(args, "--head", "-H");
    const state = flagValue(args, "--state", "-s") ?? "open";
    return prs.filter((pr) => (head === undefined || pr.branch === head) && matchesState(pr, state)).map(prJson);
  };
  const prView = (args: readonly string[]): FakePr | undefined => {
    const target = args[2] ?? "";
    return prs.find((pr) => String(pr.number) === target || pr.branch === target || prUrl(pr) === target);
  };
  const readData = (args: readonly string[]): unknown => {
    if (args[0] !== "pr") return [];
    if (args[1] === "list") return prList(args);
    const found = args[1] === "view" ? prView(args) : undefined;
    return found !== undefined ? prJson(found) : null;
  };
  return {
    prs, prUrl,
    prOf: (branch) => {
      const found = prs.find((pr) => pr.branch === branch);
      if (found === undefined) throw new Error(`fake GitHub has no PR for ${branch}`);
      return found;
    },
    answerGh: (args) => {
      const out = readData(args);
      return out === null ? { stdout: "", code: 1 } : { stdout: `${JSON.stringify(out)}\n`, code: 0 };
    },
    mergesDoc: (groupId) => ({ tasks: prs.filter((pr) => pr.state === "MERGED").map((pr) => mergedTask(groupId, pr, prUrl(pr))) }),
    serverOptions: {
      githubMergeAdapter: mergeAdapter(prs, prUrl),
      createGithubCliAdapter: (): GithubCliAdapter => ({
        readJson: (...call) => {
          const out = readData(call[1]);
          return Promise.resolve(out === null ? { ok: false, reason: "failed", notFound: true } : { ok: true, data: out });
        },
        readApi: () => Promise.resolve({ ok: false, reason: "failed" }),
        dispose: () => undefined,
      }),
      projectResolver: {
        resolveProject: (input) => Promise.resolve({
          kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "work",
        }),
        lookupRemoteRepo: (projectId) => Promise.resolve(projectId === PROJECT_ID ? MERGE_REMOTE : null),
        clearCache: () => undefined,
      },
      mergePollIntervalMs: 25,
    },
  };
}

function mergedTask(groupId: string, pr: FakePr, url: string): Readonly<Record<string, unknown>> {
  return {
    id: `merge:${groupId}#${String(pr.number)}:f1139000`, groupId, projectId: PROJECT_ID, remote: MERGE_REMOTE, repoSlug: MERGE_REPO_SLUG,
    prNumber: pr.number, prUrl: url, headCommit: pr.headRefOid, method: "merge_queue",
    enqueuedAt: "2026-12-21T07:00:00.000Z", deadlineAt: "2026-12-21T09:00:00.000Z", status: "merged", failedChecks: [],
    inboxSeq: 1, reportedAt: "2026-12-21T08:00:01.000Z",
  };
}

function mergeAdapter(prs: readonly FakePr[], prUrl: (pr: FakePr) => string): GithubMergeAdapter {
  return {
    inspectPullRequestMergeState: (params) => {
      const wanted = params.pr ?? params.prNumber;
      const pr = prs.find((item) => item.number === wanted);
      if (pr === undefined) return Promise.resolve({ ok: false, kind: "not_found", attempts: 1, message: `fake GitHub has no PR #${String(wanted)}` });
      return Promise.resolve({
        ok: true, remote: MERGE_REMOTE, repoSlug: MERGE_REPO_SLUG, prNumber: pr.number, url: prUrl(pr), state: pr.state,
        headRefOid: pr.headRefOid, baseRefName: "main", requiresMergeQueue: true, isInMergeQueue: false, mergeQueueEntry: null,
        autoMergeRequest: null, repoAllowedMethods: { allowRebaseMerge: true, allowSquashMerge: true, allowMergeCommit: true },
        autoMergeAllowed: true, rollupState: "SUCCESS", rollupMissing: false, failedChecks: [],
        mergeable: "MERGEABLE", checkResults: [], checksTruncated: false, queueMergeMethod: null, hasMergeCommit: false,
      });
    },
    executePullRequestMerge: () => Promise.resolve({ ok: false, outcome: "failed", message: "fake GitHub never merges in #1139 tests" }),
  };
}
