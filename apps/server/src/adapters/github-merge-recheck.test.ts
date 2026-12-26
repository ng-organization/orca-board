// 动 GitHub 前的那道复核：提交号没变、要挪的那张还在目标前面、还没开跑。
import { expect, it } from "vitest";
import { recheckBeforeChange, type MergeQueueMember, type PullRequestMergeStateSnapshot } from "./github-merge-rules.ts";

const HEAD = "a".repeat(40);

function member(prNumber: number, state = "QUEUED"): MergeQueueMember {
  return { prId: `PR_${String(prNumber)}`, prNumber, position: null, state };
}

function read(over: Partial<PullRequestMergeStateSnapshot> = {}): PullRequestMergeStateSnapshot {
  return {
    remote: "github.com/acme/widgets", repoSlug: "acme/widgets", prNumber: 42, url: "https://github.com/acme/widgets/pull/42", state: "OPEN",
    headRefOid: HEAD, baseRefName: "main", requiresMergeQueue: true, isInMergeQueue: true, mergeQueueEntry: { state: "QUEUED", position: 2 },
    mergeQueueEntries: [member(12), member(42), member(13)], autoMergeRequest: null,
    repoAllowedMethods: { allowRebaseMerge: true, allowSquashMerge: true, allowMergeCommit: true }, autoMergeAllowed: true,
    rollupState: "SUCCESS", rollupMissing: false, failedChecks: [], mergeable: "MERGEABLE", checkResults: [], checksTruncated: false,
    queueMergeMethod: "SQUASH", hasMergeCommit: false, ...over,
  };
}

it("提交号只看是不是同一个，大小写不算；换了就停", () => {
  expect(recheckBeforeChange(read(), HEAD.toUpperCase())).toEqual({ ok: true });
  expect(recheckBeforeChange(read(), undefined)).toEqual({ ok: true });
  expect(recheckBeforeChange(read(), "b".repeat(40))).toEqual({ ok: false, why: "head_changed" });
});

it("挪别人之前：目标还在队里，那张还在它前面、还没开跑", () => {
  expect(recheckBeforeChange(read(), HEAD, 12)).toEqual({ ok: true, candidate: member(12) });
  expect(recheckBeforeChange(read({ isInMergeQueue: false }), HEAD, 12)).toEqual({ ok: false, why: "left_queue" });
  expect(recheckBeforeChange(read({ headRefOid: "b".repeat(40) }), HEAD, 12)).toEqual({ ok: false, why: "head_changed" });
  for (const entries of [[member(42), member(12)], [member(12, "AWAITING_CHECKS"), member(42)], [member(42)]]) {
    expect(recheckBeforeChange(read({ mergeQueueEntries: entries }), HEAD, 12), JSON.stringify(entries)).toEqual({ ok: false, why: "candidate_not_waiting" });
  }
});
