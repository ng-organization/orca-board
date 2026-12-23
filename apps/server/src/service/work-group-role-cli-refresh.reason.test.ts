// #1648：没换上新 orca 命令时，「最近出错」那条带什么原因码和参数。什么时候换、什么时候报见 work-group-role-cli-refresh.test.ts。
import { MachineCodeSchema, WORK_GROUPS_INDEX_DOC_NAME, workGroupRosterDocName, type RecentErrorEntry } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { createRecentErrorsService } from "./recent-errors-service.ts";
import { RoleCliRefresh } from "./work-group-role-cli-refresh.part.ts";

const GROUP = "wg-7-abcdef";

/** 设备对某个角色目录里那次替换的回答。 */
type Answer = "silent" | { readonly code: number; readonly stderr?: string };

let fake = new FakeWorkGroupCore("/srv/work");
let errors = createRecentErrorsService();
let answers = new Map<string, Answer>();
let credentials = new Set<string>();
let service: RoleCliRefresh | null = null;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-23T12:00:00Z") });
  fake = new FakeWorkGroupCore("/srv/work");
  errors = createRecentErrorsService();
  answers = new Map();
  credentials = new Set();
});

afterEach(() => {
  service?.close();
  vi.useRealTimers();
});

/** 起一个负责人；`answer` 为 null 时启动参数里认不出角色目录。 */
async function role(id: string, name: string, answer: Answer | null): Promise<void> {
  const dir = `/tmp/orca-role.Role${id.slice(1).padStart(6, "0")}`;
  credentials.add(`m1:${id}`);
  await fake.addTerminal(id, { group: GROUP, "orca.role": "lead", "orca.name": name });
  const { terminals } = await fake.client.listTerminals(true);
  Object.assign(terminals.find((t) => t.address === id) ?? {}, { argv: answer === null ? ["codex"] : ["agy", "--add-dir", dir] });
  if (answer !== null) answers.set(dir, answer);
}

async function refresh(): Promise<readonly RecentErrorEntry[]> {
  service = new RoleCliRefresh({
    herdrClient: {
      ...fake.client,
      execOnMachine: ({ argv }) => {
        const target = argv[4] ?? "";
        // 启动参数里没有目录时会去进程里找一次，这里一律找不到。
        if (!target.startsWith("/")) return Promise.resolve(fakeHcExecResult());
        const answer = answers.get(target) ?? "silent";
        if (answer === "silent") return Promise.reject(new Error("no answer"));
        return Promise.resolve(fakeHcExecResult(answer));
      },
    },
    boardService: { listMachineStates: () => [], onAgentLifecycleChange: () => () => undefined },
    store: {
      ensureMachineCode: () => MachineCodeSchema.parse("m9"),
      hasValidCredentialForAgent: (agentId) => credentials.has(agentId),
    },
    logger: { warn: () => undefined, debug: () => undefined },
    now: () => new Date(),
    recentErrorsService: errors,
  });
  await vi.advanceTimersByTimeAsync(1_000);
  service.start();
  await vi.advanceTimersByTimeAsync(0);
  return errors.listRecentErrors().items;
}

/** 只该有一条；返回它的原因，名字排好序方便比。 */
function onlyReason(items: readonly RecentErrorEntry[]) {
  expect(items.map((item) => item.step)).toEqual(["workGroups.refreshRoleCli"]);
  const reason = items[0]?.reason;
  return { code: reason?.code, count: reason?.count, names: [...(reason?.names ?? [])].sort() };
}

const named = (...names: readonly string[]) => names.map((name): unknown => expect.stringContaining(name));

it("设备不应答：role_cli_unreachable", async () => {
  await role("t1", "前端工人", "silent");
  expect(onlyReason(await refresh())).toEqual({ code: "role_cli_unreachable", count: 1, names: named("前端工人") });
});

it("编排记录读不出、目录认不出：role_cli_records_unreadable", async () => {
  await role("t1", "lead-a", null);
  fake.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP] });
  fake.writeDocDirect(workGroupRosterDocName(GROUP), { broken: true });
  expect(onlyReason(await refresh())).toEqual({ code: "role_cli_records_unreadable", count: 1, names: named("lead-a") });
});

it("目录没了、不是产品的目录、认不出目录：同一个原因合成一条 role_cli_launch_files_missing", async () => {
  await role("t1", "lead-a", { code: 10 });
  await role("t2", "lead-b", { code: 11 });
  await role("t3", "lead-c", null);
  expect(onlyReason(await refresh())).toEqual({ code: "role_cli_launch_files_missing", count: 3, names: named("lead-a", "lead-b", "lead-c") });
});

it("没有权限、写不进：同一个原因合成一条 role_cli_write_failed", async () => {
  await role("t1", "lead-a", { code: 1, stderr: "mktemp: Permission denied" });
  await role("t2", "lead-b", { code: 1, stderr: "cp: input/output error" });
  expect(onlyReason(await refresh())).toEqual({ code: "role_cli_write_failed", count: 2, names: named("lead-a", "lead-b") });
});

it("磁盘满：怎么办不一样，单独的 role_cli_disk_full", async () => {
  await role("t1", "lead-a", { code: 1, stderr: "cp: No space left on device" });
  expect(onlyReason(await refresh())).toEqual({ code: "role_cli_disk_full", count: 1, names: named("lead-a") });
});

it("多到一句话放不下：总数照实给，给出的仍是名字", async () => {
  for (let i = 101; i <= 130; i += 1) await role(`t${String(i)}`, `a-rather-long-role-name-${String(i)}`, { code: 10 });
  const reason = onlyReason(await refresh());
  expect(reason.count).toBe(30);
  expect(reason.names.length).toBeGreaterThan(0);
  expect(reason.names.length).toBeLessThanOrEqual(30);
  for (const name of reason.names) expect(name).toContain("a-rather-long-role-name-");
});
