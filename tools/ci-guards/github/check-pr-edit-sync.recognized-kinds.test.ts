// #1606 打回的测试：改了 PR 正文以后重不重跑，看的是「最新一遍 ci 开跑时认的」跟现在的正文认出来的一不一样。
import { expect, it } from "vitest";
import { syncPrEditToCi } from "./check-pr-edit-sync.ts";
import { LABEL_AT_MS, PR, iso } from "./fake-github-actions-test-fixture.ts";
import { CI_RUN_ID, prEditCiState, recognize, type PrEditCiState } from "./pr-edit-ci-state-test-fixture.ts";

/** 处理一次正文编辑。直接抛错也算没重跑成，留没留言由各条测试看假 GitHub。 */
async function handleEdit(state: PrEditCiState, previousBody: string): Promise<void> {
  const { client, github } = state;
  await Promise.allSettled([
    syncPrEditToCi({
      client,
      prNumber: PR,
      editedAt: iso(LABEL_AT_MS),
      hasBodyChange: true,
      previousBody,
      waitOptions: { now: github.now, sleep: github.sleep },
    }),
  ]);
}

function wasRerun({ github }: PrEditCiState): boolean {
  return github.requests.some(({ action, runId }) => action === "rerun" && runId === CI_RUN_ID);
}

const EDITS: readonly {
  readonly name: string;
  readonly bodyWhenCiRan: string;
  /** 不写就跟 ci 开跑时一样；不一样说明中间还改过一次。 */
  readonly previousBody?: string;
  readonly bodyNow: string;
}[] = [
  { name: "漏写关联工单，补上普通单", bodyWhenCiRan: "只有说明", bodyNow: "只有说明\nCloses #10" },
  { name: "工单号写错，改成真有的普通单", bodyWhenCiRan: "Closes #99", bodyNow: "Closes #10" },
  { name: "检查调整单混了普通单，去掉普通单", bodyWhenCiRan: "Closes #13\nCloses #11", bodyNow: "Closes #13" },
  { name: "已关掉的 bug 单，换成开着的 bug 单", bodyWhenCiRan: "Closes #5", bodyNow: "Closes #12" },
  {
    name: "换成 bug 单那次没处理成（排队时被挤掉，或那次跑挂了），接着又改了错别字",
    bodyWhenCiRan: "Closes #10",
    previousBody: "**说明。**有错字\nCloses #12",
    bodyNow: "**说明。**没错字\nCloses #12",
  },
  { name: "只改错别字", bodyWhenCiRan: "**说明。**有错字\nCloses #10", bodyNow: "**说明。**没错字\nCloses #10" },
  { name: "普通单换成另一张普通单", bodyWhenCiRan: "Closes #10", bodyNow: "Closes #11" },
];

it.each(EDITS)("跟开跑时认的不一样才重跑，一样就不重跑：$name", async (edit) => {
  const state = prEditCiState(edit);
  await handleEdit(state, edit.previousBody ?? edit.bodyWhenCiRan);
  const differs = JSON.stringify(recognize(edit.bodyWhenCiRan)) !== JSON.stringify(recognize(edit.bodyNow));
  expect(wasRerun(state)).toBe(differs);
});

it.each([
  { what: "PR 本身", unreadable: `/pulls/${String(PR)}` },
  { what: "这个提交有哪些检查", unreadable: "/actions/runs" },
  { what: "关联工单的标签", unreadable: "/issues/12" },
])("一直读不到 $what 时，要么照样重跑，要么在 PR 上留言，不静悄悄留着旧结果", async ({ unreadable }) => {
  const state = prEditCiState({ bodyWhenCiRan: "Closes #10", bodyNow: "Closes #12", unreadable });
  await handleEdit(state, "Closes #10");
  const told = state.github.comments.some(({ target, body }) => target === PR && body.includes("gh run"));
  expect(wasRerun(state) || told).toBe(true);
});
