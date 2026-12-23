// 「最近出错」里报谁：不是产品起的不报，几个没换成的怎么合成一条。
import { WORK_GROUPS_INDEX_DOC_NAME, workGroupRosterDocName } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Bench, GROUP, HOUR_MS, START, lost } from "../testing/work-group-role-cli-refresh-bench-test-fixture.ts";
import { REMOTE } from "../testing/work-group-core-test-fixture.ts";

let bench: Bench;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  bench = new Bench();
});

afterEach(() => {
  bench.service.close();
  vi.useRealTimers();
});

/** 别的工具起的终端：标签照产品的写法贴，产品没给过它角色目录，也没记过它。 */
async function strangers(): Promise<void> {
  await bench.role("t1", { group: GROUP, "orca.role": "worker", "orca.name": "theirs-worker" }, ["codex"]);
  await bench.role("t2", { "orca.managed": "1", "orca.role": "dispatcher", "orca.dispatch": "d1", "orca.name": "theirs-dispatcher" }, ["codex"]);
  await bench.role(`${REMOTE}/t5`, { group: GROUP, "orca.role": "worker", "orca.name": "theirs-far" }, ["codex"]);
}

it.each([{ when: "认不出目录", processAnswer: null }, { when: "设备不应答", processAnswer: lost }])("不是产品起的终端$when：不进「最近出错」", async ({ processAnswer }) => {
  await strangers();
  const { terminals } = await bench.core.client.listTerminals(true);
  for (const terminal of terminals) Object.assign(terminal, { pid: 4242 });
  bench.processAnswer = processAnswer;
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  await bench.turn("unreachable");
  await bench.turn("connected");
  expect(bench.reports()).toEqual([]);
  expect(bench.writes).toEqual([]);
});

it("产品起的、目录找不到：凭证或花名册里记着负责人，任一样都照旧报，几个合成一条", async () => {
  // 调度只在凭证里记着；换过号的负责人只在花名册里记着。
  await bench.role("t1", { "orca.role": "dispatcher", "orca.dispatch": "d1", "orca.name": "ours-dispatcher" }, ["codex"]);
  bench.credentials.add("m1:t1");
  await bench.role("t2", { group: GROUP, "orca.role": "lead", "orca.name": "ours-lead" }, ["codex"]);
  bench.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP] });
  bench.core.writeDocDirect(workGroupRosterDocName(GROUP), {
    groupId: GROUP, projectId: "local:m1:0123456789abcdef", issueNumber: 7, leadTerminalId: "m1:t2", configVersion: "a".repeat(64), createdAt: START.toISOString(), members: [],
  });
  await bench.role("t3", { group: GROUP, "orca.role": "worker", "orca.name": "theirs-worker" }, ["codex"]);
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x ours-dispatcher \(m1:t1\), ours-lead \(m1:t2\) may still have .*could not be identified/u)]);
});

it("花名册读不到、分不清是不是产品起的：先报记录读不到；读到了确认不是，不再报别的", async () => {
  await bench.role("t1", { group: GROUP, "orca.role": "worker", "orca.name": "unsure" }, ["codex"]);
  bench.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP] });
  bench.core.writeDocDirect(workGroupRosterDocName(GROUP), { broken: true });
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.reports()).toEqual([expect.stringMatching(/^1x unsure \(m1:t1\) .*records could not be read/u)]);
  bench.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [] });
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(bench.reports()).toHaveLength(1);
});

it.each([
  { how: "名字放不下就只列编号", count: 6, expected: /m1:t101, m1:t102, m1:t103, m1:t104, m1:t105, m1:t106 may still have/u },
  { how: "编号也放不下就写还有几个，全部记进日志", count: 30, expected: /^1x m1:t101, m1:t102, .*, \+\d+ may still have/u },
])("一次好几个没换成、超过 200 个字符：$how", async ({ count, expected }) => {
  const ids = Array.from(Array.from({ length: count }).keys(), (i) => `t${String(101 + i)}`);
  for (const id of ids) {
    bench.credentials.add(`m1:${id}`);
    await bench.role(id, { group: GROUP, "orca.role": "worker", "orca.name": `a-rather-long-role-name-${id}` }, ["codex"]);
  }
  await bench.begin();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  const [line = "", ...others] = bench.reports();
  expect(others).toEqual([]);
  expect(line).toMatch(expected);
  expect(line, "怎么办没被截掉").toMatch(/Restart this role\.$/u);
  const listed = line.match(/m1:t\d+/gu) ?? [];
  expect(listed.length + Number(/\+(\d+) may/u.exec(line)?.[1] ?? 0)).toBe(count);
  for (const id of ids) expect(bench.warnings.join("\n")).toContain(`m1:${id}`);
});
