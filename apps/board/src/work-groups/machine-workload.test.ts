// #1257 验收测试（标准 5：按电脑归拢工作组和角色）。
// 被测代码工人动手前还不存在：新增 apps/board/src/work-groups/machine-workload.ts（纯函数）。
// 测试即约定，照此实现，测试一字不改应全绿：
//   interface MachineRoleCount { roleLabel: string | null; count: number }
//   interface MachineGroupWorkload { groupLabel: string; roles: readonly MachineRoleCount[] }
//   interface MachineWorkload { groups: readonly MachineGroupWorkload[]; ungroupedRoles: readonly MachineRoleCount[] }
//   collectMachineWorkload(projects: readonly ProjectGroup[], machineCode: MachineCode): MachineWorkload
// - 只数 project.agents，project.terminals 一概不算。看每个 AI 自己的 machineCode，不看项目的。
// - roleLabel 归一后再数：worker、worker.simple、worker.complex 都算 worker（用 terminals/tree/role-labels.ts 的 parseKnownTeamRole）；
//   不认识的角色原样留着，没有角色的是 null。
// - 角色先后固定：liaison、dispatcher、lead、worker、reviewer、verifier、researcher、side_reviewer、prototyper，再到不认识的，最后 null。
// - 组按 groupLabel 原文合并，同一台上跨项目的同名组并成一行。
// - 对接、调度、旁活角色不算工作组成员（跟左栏的团队树一致），带着 dispatch、side 这类 group 标签也归到不在工作组里。
// - 组的先后不限。
import { expect, it } from "vitest";
import { collectMachineWorkload } from "./machine-workload.ts";
import { REPO_A, REPO_B, agent, plainTerminal, repoProject } from "./machine-workload-test-fixture.ts";

const LONG_GROUP = "提醒推送测试瘦身（第二轮）：push reminder 与 service worker 合并回归";
const APPROVAL_GROUP = "密码审批卡";

function groupsByName(workload: ReturnType<typeof collectMachineWorkload>) {
  return Object.fromEntries(workload.groups.map((group) => [group.groupLabel, group.roles]));
}

it("[标准 5] 同一台上分组数人；几种工人合成一种，角色按固定先后排", () => {
  const project = repoProject(REPO_A, [
    agent({ role: "verifier", group: LONG_GROUP }),
    agent({ role: "worker.complex", group: LONG_GROUP }),
    agent({ role: "verifier", group: APPROVAL_GROUP }),
    agent({ role: "verifier", group: LONG_GROUP }),
    agent({ role: "lead", group: LONG_GROUP }),
    agent({ role: "worker.simple", group: LONG_GROUP }),
    agent({ role: "verifier", group: LONG_GROUP }),
  ]);
  const workload = collectMachineWorkload([project], "m1");
  expect(groupsByName(workload)).toEqual({
    [LONG_GROUP]: [{ roleLabel: "lead", count: 1 }, { roleLabel: "worker", count: 2 }, { roleLabel: "verifier", count: 3 }],
    [APPROVAL_GROUP]: [{ roleLabel: "verifier", count: 1 }],
  });
  expect(workload.ungroupedRoles).toEqual([]);
});

it("[标准 5] 同一组分在两台电脑上：各台只列自己那几个", () => {
  const projects = [repoProject(REPO_A, [
    agent({ role: "lead", group: LONG_GROUP }),
    agent({ role: "worker", group: LONG_GROUP, machine: "m2" }),
    agent({ role: "reviewer", group: LONG_GROUP, machine: "m2" }),
  ])];
  expect(groupsByName(collectMachineWorkload(projects, "m1"))).toEqual({ [LONG_GROUP]: [{ roleLabel: "lead", count: 1 }] });
  expect(groupsByName(collectMachineWorkload(projects, "m2"))).toEqual({
    [LONG_GROUP]: [{ roleLabel: "worker", count: 1 }, { roleLabel: "reviewer", count: 1 }],
  });
});

it("[标准 5] 同一组跨两个项目出现：同一台上并成一行，人数相加", () => {
  const projects = [
    repoProject(REPO_A, [agent({ role: "lead", group: "wg-1066-k3v9qa" }), agent({ role: "worker", group: "wg-1066-k3v9qa" })]),
    repoProject(REPO_B, [agent({ role: "worker", group: "wg-1066-k3v9qa", project: REPO_B })]),
  ];
  expect(collectMachineWorkload(projects, "m1").groups).toEqual([
    { groupLabel: "wg-1066-k3v9qa", roles: [{ roleLabel: "lead", count: 1 }, { roleLabel: "worker", count: 2 }] },
  ]);
});

it("[标准 5] 不在工作组里的 AI 单独归拢：对接、调度、旁活角色、自己起的角色和没有角色的", () => {
  const project = repoProject(REPO_A, [
    agent({ role: null }),
    agent({ role: "prototyper", group: "side" }),
    agent({ role: "文案顾问" }),
    agent({ role: "dispatcher", group: "dispatch" }),
    agent({ role: "prototyper", group: "side" }),
    agent({ role: "liaison" }),
    agent({ role: null }),
  ]);
  expect(collectMachineWorkload([project], "m1")).toEqual({
    groups: [],
    ungroupedRoles: [
      { roleLabel: "liaison", count: 1 }, { roleLabel: "dispatcher", count: 1 }, { roleLabel: "prototyper", count: 2 },
      { roleLabel: "文案顾问", count: 1 }, { roleLabel: null, count: 2 },
    ],
  });
});

it("[标准 5] 普通终端不算，带着组和角色标签也不算", () => {
  const project = repoProject(REPO_A, [agent({ role: "lead", group: LONG_GROUP })], [
    plainTerminal({ role: "worker", group: LONG_GROUP }), plainTerminal({ role: null }),
  ]);
  expect(collectMachineWorkload([project], "m1")).toEqual({
    groups: [{ groupLabel: LONG_GROUP, roles: [{ roleLabel: "lead", count: 1 }] }], ungroupedRoles: [],
  });
});

it("[标准 5] 断开的电脑：断开前派到上面的照样归拢", () => {
  const project = repoProject(REPO_A, [
    agent({ role: "lead", group: APPROVAL_GROUP, machine: "m3", reachable: false }),
    agent({ role: "liaison", machine: "m3", reachable: false }),
  ]);
  expect(collectMachineWorkload([project], "m3")).toEqual({
    groups: [{ groupLabel: APPROVAL_GROUP, roles: [{ roleLabel: "lead", count: 1 }] }],
    ungroupedRoles: [{ roleLabel: "liaison", count: 1 }],
  });
});

it("[标准 5] 一个 AI 都没有：两项都空，别的电脑上的不串过来", () => {
  const project = repoProject(REPO_A, [agent({ role: "lead", group: LONG_GROUP })], [plainTerminal({ role: null, machine: "m2" })]);
  expect(collectMachineWorkload([project], "m2")).toEqual({ groups: [], ungroupedRoles: [] });
  expect(collectMachineWorkload([], "m1")).toEqual({ groups: [], ungroupedRoles: [] });
});
