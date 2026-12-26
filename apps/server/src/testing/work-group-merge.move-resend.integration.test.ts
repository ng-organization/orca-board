// 送进队的那张一直要有人等：重送途中旧的那次等待正好被判成离队、挪完以后备注写不进账，都不能变成进了队却没人管。
import { afterEach, expect, it, vi } from "vitest";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import { HEAD_SHA, MERGE_PR, MERGE_REMOTE, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { adapterFor, createQueueFakeGithub, runMergeCleanups, wrapGh } from "./work-group-merge-fake-github-test-fixture.ts";
import { MERGES_DOC, bootMerge, entriesOfKind, mergeOutput, mergeRequest, mergeTasks } from "./work-group-merge-test-fixture.ts";
import { SETTLE, createHarness, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await runMergeCleanups();
  await runCleanups();
});

function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open: () => { open(); } };
}

it("重送的时候，盯合并的正好把旧的判成离队：送进去的这次照样有人等，合入了要报", async () => {
  const h = await createHarness();
  const github = createQueueFakeGithub({ entries: [{ prNumber: 10, state: "AWAITING_CHECKS" }] });
  const real = adapterFor(github);
  const poll = gate();
  let step: "sent" | "hold_poll" | "resend" | "merged" = "sent";
  let held = 0;
  let looks = 0;
  let judgedLeft = false;
  let groupId = "";
  const adapter: GithubMergeAdapter = {
    inspectPullRequestMergeState: async (params) => {
      looks += 1;
      if (step === "hold_poll") {
        // 盯合并的这一眼停住；停住以后再来看的，就是重送自己。
        step = "resend";
        held += 1;
        await poll.opened;
      }
      const seen = await real.inspectPullRequestMergeState(params);
      return seen.ok && step === "merged" ? { ...seen, state: "MERGED", isInMergeQueue: false } : seen;
    },
    executePullRequestMerge: async (params) => {
      if (step === "resend") {
        poll.open();
        // 等到盯合并的判了离队；它又看过好几眼都不判，也算做对。
        const before = looks;
        await vi.waitFor(() => {
          judgedLeft = mergeTasks(h, groupId).some((task) => task["status"] === "ejected");
          if (!judgedLeft && looks < before + 5) throw new Error("the watcher has not judged yet");
        }, SETTLE);
      }
      return real.executePullRequestMerge(params);
    },
  };
  const server = await bootMerge(h, { adapter });
  ({ groupId } = await startGroup(server));
  mergeOutput(await mergeRequest(server, groupId, { wait: false }), "first send");
  github.mutateEntries((list) => list.filter((entry) => entry.prNumber === 10));
  step = "hold_poll";
  await vi.waitFor(() => { expect(held).toBe(1); }, SETTLE);
  const again = mergeOutput(await mergeRequest(server, groupId, { wait: false }), "send again");
  expect(github.entries().map((entry) => entry.prNumber), "重送要真的进队").toHaveLength(2);
  expect(again.status).toBe("waiting");
  expect(
    mergeTasks(h, groupId).map((task) => task["status"]),
    `PR 已在队里，得有人等着（重送途中判过离队：${String(judgedLeft)}）`,
  ).toEqual(["waiting"]);
  step = "merged";
  await vi.waitFor(() => { expect(entriesOfKind(h, groupId, "done"), "合入了要报给负责人").toHaveLength(1); }, SETTLE);
});

it("送不回的那张重送进队，后来合入：话里不再叫人「再送一次」", async () => {
  const h = await createHarness();
  const github = createQueueFakeGithub({ entries: [] });
  const real = adapterFor(github);
  const poll = gate();
  let step: "free" | "hold_poll" | "looking" | "looked" | "merged" = "free";
  let looks = 0;
  const adapter: GithubMergeAdapter = {
    inspectPullRequestMergeState: async (params) => {
      looks += 1;
      if (step === "hold_poll") {
        step = "looking";
        github.mutateEntries(() => []);
        const outside = await real.inspectPullRequestMergeState(params);
        step = "looked";
        await poll.opened;
        return outside;
      }
      const seen = await real.inspectPullRequestMergeState(params);
      return seen.ok && step === "merged" ? { ...seen, state: "MERGED", isInMergeQueue: false } : seen;
    },
    executePullRequestMerge: (params) => real.executePullRequestMerge(params),
  };
  const server = await bootMerge(h, { adapter });
  const { groupId } = await startGroup(server);
  mergeOutput(await mergeRequest(server, groupId, { wait: false }), "first send");
  const note = "removed from the merge queue to move PR #7 forward and not sent back; send it again";
  h.core.writeDocDirect(MERGES_DOC, { tasks: mergeTasks(h, groupId).map((task) => ({ ...task, moveNote: note })) });
  // 再看过两眼，盯合并的手里那份就带着这句旧话；然后让它刚看到「不在队里」就停住。
  const before = looks;
  await vi.waitFor(() => { expect(looks).toBeGreaterThanOrEqual(before + 2); }, SETTLE);
  step = "hold_poll";
  await vi.waitFor(() => { expect(step).toBe("looked"); }, SETTLE);
  const again = mergeOutput(await mergeRequest(server, groupId, { wait: false }), "send again");
  expect(github.entries().map((entry) => entry.prNumber)).toEqual([MERGE_PR]);
  expect.soft(again["summary"]).not.toContain("send it again");
  const resent = looks;
  poll.open();
  await vi.waitFor(() => { expect(looks).toBeGreaterThanOrEqual(resent + 2); }, SETTLE);
  step = "merged";
  await vi.waitFor(() => { expect(entriesOfKind(h, groupId, "done")).toHaveLength(1); }, SETTLE);
  expect(entriesOfKind(h, groupId, "done")[0]?.["summary"]).not.toContain("send it again");
});

it("动手挪之前那一眼，自己已经换了提交：别人的一张都不挪", async () => {
  const github = createQueueFakeGithub({ entries: [{ prNumber: 10, state: "AWAITING_CHECKS" }, { prNumber: 12, state: "QUEUED" }, { prNumber: MERGE_PR, state: "QUEUED" }] });
  const command = wrapGh(github, [
    `const res = run();`,
    `if (args.some((arg) => arg.startsWith("query=query")) && seen("reads") > 0) res.stdout = res.stdout.replaceAll(${JSON.stringify(HEAD_SHA)}, ${JSON.stringify(STALE_SHA)});`,
    `answer(res);`,
  ]);
  const res = await adapterFor({ ...github, command }).executePullRequestMerge({
    remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1, expectedHeadCommit: HEAD_SHA, moveForward: true,
  });
  expect(github.dequeueCalls(), "验过的是旧提交，新提交没人验过").toEqual([]);
  expect(res.movedForward).not.toBe(true);
});

it("挪完以后备注写不进账：送进去的那张照样有人等，掉出队要报", async () => {
  const h = await createHarness();
  const github = createQueueFakeGithub({ entries: [{ prNumber: 10, state: "AWAITING_CHECKS" }, { prNumber: 12, state: "QUEUED" }] });
  const server = await bootMerge(h, { adapter: adapterFor(github) });
  const { groupId } = await startGroup(server);
  const write = h.core.dispatch.setDoc?.bind(h.core.dispatch);
  if (write === undefined) throw new Error("the fake core has no setDoc");
  let failed = 0;
  vi.spyOn(h.core.dispatch, "setDoc").mockImplementation(async (params) => {
    if (failed === 0 && params.name === MERGES_DOC && JSON.stringify(params.value).includes('"moveNote"')) {
      failed += 1;
      throw new Error("disk full");
    }
    return write(params);
  });
  await mergeRequest(server, groupId, { wait: false, moveForward: true });
  expect(failed, "写备注的那一次得真的失败过").toBe(1);
  expect(github.entries().map((entry) => entry.prNumber)).toEqual([10, MERGE_PR, 12]);
  github.mutateEntries((list) => list.filter((entry) => entry.prNumber !== MERGE_PR));
  await vi.waitFor(() => { expect(entriesOfKind(h, groupId, "stuck"), "掉出队要报给负责人").toHaveLength(1); }, SETTLE);
});

it("队列名单里夹着一个空项：不带新选项的照常送进队", async () => {
  const github = createQueueFakeGithub({ entries: [{ prNumber: 10, state: "AWAITING_CHECKS" }] });
  const command = wrapGh(github, [
    `const res = run();`,
    `res.stdout = res.stdout.replaceAll('"entries":{"nodes":[', '"entries":{"nodes":[null,');`,
    `answer(res);`,
  ]);
  const res = await adapterFor({ ...github, command }).executePullRequestMerge({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1 });
  expect(res, res.message).toMatchObject({ ok: true, outcome: "queued" });
  expect(github.entries().map((entry) => entry.prNumber)).toEqual([10, MERGE_PR]);
});
