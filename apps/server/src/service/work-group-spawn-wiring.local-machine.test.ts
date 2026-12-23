// 本机的 herdr-core 设备编号还没收到时（hcMachineId、localCoreId 都是 null），派到 m1 的角色照样挑得到号、包得上账号。
import type { RoleEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import { AGY, LIAISON, bound } from "../testing/work-group-account-test-fixture.ts";
import { applyAccountBindingToCommand, resolveSelectionMachineId, validateRoleAccountBinding } from "./work-group-spawn-wiring.ts";

const BINDING = bound("agy-pool", "5", "agy_swap");
const WORKER: RoleEntry = { ...LIAISON, id: "worker", aiProgram: "agy", model: "gemini-4-neon-high", accountAlias: "agy-pool", canSpawnChildren: false, machine: undefined };
const COMMAND = ["agy", "--model", "gemini-4-neon-high"];
const WRAPPED = ["agy-swap", "run", "5", "--no-failover", "--", "--model", "gemini-4-neon-high"];

it.each([
  { name: "本机、编号没到：用 m1", target: { isLocal: true, hcMachineId: null }, id: "m1" },
  { name: "本机、编号到了：用编号", target: { isLocal: true, hcMachineId: "core-1" }, id: "core-1" },
  { name: "远端、没有编号：不挑", target: { isLocal: false, hcMachineId: null }, id: null },
])("挑号用的设备编号：$name", ({ target, id }) => {
  expect(resolveSelectionMachineId(target)).toBe(id);
});

it("本机编号没到时，绑定校验通过", () => {
  const target = { isLocal: true, machineCode: "m1" as const, hcMachineName: "m1", hcMachineId: null };
  expect(validateRoleAccountBinding({ role: WORKER, program: AGY, target, accountBindings: [BINDING], localCoreId: null })).toEqual({ ok: true, binding: BINDING });
});

it.each([
  { name: "按 m1 传编号：包上账号", coreId: "m1", machine: "m1", argv: WRAPPED },
  { name: "本机编号传 null：照样包上账号", coreId: null, machine: "m1", argv: WRAPPED },
  { name: "远端没有编号：命令原样不动", coreId: null, machine: "box2", argv: COMMAND },
])("起终端的命令：$name", ({ coreId, machine, argv }) => {
  expect(applyAccountBindingToCommand({
    command: COMMAND, role: WORKER, targetMachineCoreId: coreId, targetMachineName: machine, accountBindings: [BINDING], localCoreId: null,
  })).toEqual(argv);
});
