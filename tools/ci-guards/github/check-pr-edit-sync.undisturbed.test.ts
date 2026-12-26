// #1606 第二次打回的测试：关联工单没变，不管 ci 走到哪一步、是不是草稿，都不重跑，也不取消正在跑的。
import { expect, it } from "vitest";
import { LABEL_AT_MS, PR } from "./fake-github-actions-test-fixture.ts";
import { handleBodyEdit, prEditCiState, type CiStage } from "./pr-edit-ci-state-test-fixture.ts";

const STAGES: readonly CiStage[] = ["judging", "testing", "ended"];
const KINDS = [
  { kind: "普通单", closes: "Closes #10" },
  { kind: "bug 单", closes: "Closes #12" },
  { kind: "检查调整单", closes: "Closes #13" },
] as const;
const SAMPLES = KINDS.flatMap(({ kind, closes }) =>
  [false, true].flatMap((draft) => STAGES.map((stage) => ({ kind, closes, draft, stage }))),
);

it.each(SAMPLES)("$kind 只改错别字，草稿=$draft、ci 在 $stage，不碰 ci", async ({ closes, draft, stage }) => {
  const before = `**说明。**有错字\n${closes}`;
  const state = prEditCiState({ bodyWhenCiRan: before, bodyNow: `**说明。**没错字\n${closes}`, draft, stage });
  await handleBodyEdit(state, before);
  expect(state.github.requests).toEqual([]);
});

it("普通单改了受保护文件、本来就被 pr-guard 判红，只改错别字，不碰 ci", async () => {
  const state = prEditCiState({
    bodyWhenCiRan: "有错字\nCloses #10",
    bodyNow: "没错字\nCloses #10",
    changedFile: ".github/workflows/ci.yml",
  });
  await handleBodyEdit(state, "有错字\nCloses #10");
  expect(state.github.requests).toEqual([]);
});

it.each(STAGES)("普通单换成 bug 单，ci 在 %s，照样重跑", async (stage) => {
  const state = prEditCiState({ bodyWhenCiRan: "Closes #10", bodyNow: "Closes #12", stage });
  await handleBodyEdit(state, "Closes #10");
  expect(state.github.requests.map(({ action }) => action)).toContain("rerun");
});

it("开跑时是普通单、static 没走到认工单那步就挂了，换成检查调整单，照样重跑", async () => {
  const state = prEditCiState({ bodyWhenCiRan: "Closes #10", bodyNow: "Closes #13", staticBrokeEarly: true });
  await handleBodyEdit(state, "Closes #10");
  expect(state.github.requests.map(({ action }) => action)).toContain("rerun");
});

it("先后两次编辑都读不到 PR，两次都留言，不因为留过一次就不吭声", async () => {
  const state = prEditCiState({
    bodyWhenCiRan: "Closes #10",
    bodyNow: "Closes #12",
    unreadable: `/pulls/${String(PR)}`,
  });
  await handleBodyEdit(state, "Closes #10");
  await handleBodyEdit(state, "Closes #11", LABEL_AT_MS + 3_600_000);
  expect(state.github.comments).toHaveLength(2);
});
