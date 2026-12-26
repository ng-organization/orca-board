import { MachineCodeSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { refuseAmbiguousAddress, restoreEntryIdInputs, sanitizeAiExitOutput } from "./ai-output-exit.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

/** 每台设备写成 [代号, 设备名]。 */
function lookup(...machines: readonly (readonly [string, string])[]): MachineLookupContext {
  const entries = machines.map(([code, name]) => ({
    machineCode: MachineCodeSchema.parse(code), hcMachineName: name, hcMachineId: `id-${code}`, state: "connected" as const,
  }));
  return {
    byCode: new Map(entries.map((entry) => [entry.machineCode, entry])),
    byName: new Map(entries.map((entry) => [entry.hcMachineName, entry])),
  };
}

const connected = { machineState: "connected", isOffline: false };
const unknown = { machineState: "unreachable", isOffline: true };

it("给 AI 的返回里机器名换成了代号，拿代号写的地址回来认得出，地址还原成真机器名", () => {
  expect(resolveTerminalRef("m2/t101", lookup(["m2", "box2"]))).toEqual({ terminalId: "m2:t101", address: "box2/t101", ...connected });
});

it("m1 开头的地址是本机", () => {
  expect(resolveTerminalRef("m1/t1", lookup(["m2", "box2"]))).toEqual({ terminalId: "m1:t1", address: "t1", ...connected });
});

it("内部解析认名字优先、从不抛错：真叫 m2 或 m1 的设备不按代号认", () => {
  const ctx = lookup(["m2", "box2"], ["m3", "m2"], ["m4", "m1"]);
  expect(resolveTerminalRef("m2/t5", ctx)).toEqual({ terminalId: "m3:t5", address: "m2/t5", ...connected });
  expect(resolveTerminalRef("m1/t5", ctx)).toEqual({ terminalId: "m4:t5", address: "m1/t5", ...connected });
});

it("名字和代号都查不到的地址原样留着，算离线", () => {
  for (const ref of ["m9/t1", "ghost/t1"]) {
    expect(resolveTerminalRef(ref, lookup(["m2", "box2"]))).toEqual({ terminalId: ref, address: ref, ...unknown });
  }
});

/** 给清洗表用：每台远端设备写成 [代号, 设备名]。 */
function loggerWith(...machines: readonly (readonly [string, string])[]) {
  const remoteMachines = machines.map(([machineCode, name]) => ({ machineCode, name, host: "", target: "" }));
  return { getSanitizerContext: () => ({ homeDir: "/srv/people/alice", hostName: "secret-workstation", remoteMachines }) };
}

it("代号写法只出现在本来就洗的文字和地址里，terminalId、machineCode、queueEntryId 原样", () => {
  const ids = { terminalId: "box2:t101", machineCode: "box2", queueEntryId: "box2:7" };
  const washed = sanitizeAiExitOutput({ ...ids, address: "box2/t101", summary: "ask box2/t101" }, loggerWith(["m2", "box2"]));
  expect(washed).toEqual({ ...ids, address: "m2/t101", summary: "ask m2/t101" });
});

it.each(["from", "holder", "leadTerminalId", "baseTerminalId"])("入参 %s 的地址按名字和按代号认出两台设备时拒绝，说清撞了哪两种认法", (field) => {
  for (const [logger, prefix, code] of [[loggerWith(["m2", "box2"], ["m3", "m2"]), "m2", "m3"], [loggerWith(["m4", "m1"]), "m1", "m4"]] as const) {
    expect(() => { refuseAmbiguousAddress({ [field]: `${prefix}/t5` }, logger); }).toThrow(expect.objectContaining({
      code: "INVALID_INPUT", status: 400,
      message: `This address is ambiguous in the part before "/". It is unclear which device is meant: "${prefix}" is the name of one device (machine code ${code}) and also the machine code of another device. Nothing was done. Rename that device on the controller: \`hc machine rename ${prefix} ${prefix}-device\`. Or use the terminalId from an earlier response instead, in the form <machine code>:<terminal>.`,
      data: { params: { field }, retryable: false, aiHint: "fix_input" },
    }));
  }
});

it("撞上的设备名三个字以上时只写代号，不写名字也不给整条命令（出口清洗会换掉名字）", () => {
  const logger = loggerWith(["m3", "m10"], ["m10", "spare"]);
  expect(() => { refuseAmbiguousAddress({ machine: "m10" }, logger); }).toThrow(expect.objectContaining({
    message: "It is unclear which device is meant: the name of the device with machine code m3 is also the machine code of another device. Nothing was done. Rename that device on the controller with the rename subcommand of hc machine.",
  }));
});

it("只有一种认法、或两种认到同一台时放行", () => {
  const logger = loggerWith(["m2", "box2"], ["m3", "m3"], ["m4", "m9"]);
  for (const from of ["box2/t5", "m2/t5", "m3/t5", "m9/t5", "m1/t5", "ghost/t5", "m2:t5", "t5"]) {
    expect(() => { refuseAmbiguousAddress({ from, summary: "m9/t5" }, logger); }, from).not.toThrow();
  }
});

it("收件箱编号里的代号换回设备名：设备名优先，m1 是本机，认不出的和看板传的真编号原样", () => {
  const logger = loggerWith(["m2", "box2"], ["m3", "m4"], ["m4", "spare"]);
  for (const [given, expected] of [
    ["m2/t41#1", "box2/t41#1"], ["m4/t5#1", "m4/t5#1"], ["m1/t5#1", "t5#1"],
    ["box2/t41#1", "box2/t41#1"], ["m9/t1#1", "m9/t1#1"], ["t5#1", "t5#1"],
  ] as const) {
    expect(restoreEntryIdInputs({ entryId: given, report: { replaces: given } }, logger), given)
      .toEqual({ entryId: expected, report: { replaces: expected } });
  }
});

it("1 开头的两位以上远端代号冒号地址（m10、m19、m100）认成对应的远端设备，不当成主控机", () => {
  const ctx = lookup(["m10", "box10"], ["m19", "box19"], ["m100", "box100"]);
  for (const [ref, address] of [
    ["m10:t1", "box10/t1"],
    ["m19:t1", "box19/t1"],
    ["m100:t1", "box100/t1"],
  ] as const) {
    expect(resolveTerminalRef(ref, ctx), ref).toEqual({ terminalId: ref, address, ...connected });
  }
});

it("查不到的 m10、m100 冒号地址按连不上处理，不当成主控机", () => {
  const ctx = lookup(["m2", "box2"]);
  for (const ref of ["m10:t1", "m100:t1"]) {
    expect(resolveTerminalRef(ref, ctx), ref).toEqual({ terminalId: ref, address: ref, ...unknown });
  }
});

it("m1 冒号地址仍认成主控机，查不到的远端代号仍按连不上处理", () => {
  const ctx = lookup(["m2", "box2"]);
  expect(resolveTerminalRef("m1:t1", ctx)).toEqual({ terminalId: "m1:t1", address: "t1", ...connected });
  expect(resolveTerminalRef("m9:t1", ctx)).toEqual({ terminalId: "m9:t1", address: "m9:t1", ...unknown });
});

it("不像设备代号的前缀（m0:、m01:）保持当前行为", () => {
  const ctx = lookup(["m2", "box2"]);
  for (const ref of ["m0:t1", "m01:t1"]) {
    expect(resolveTerminalRef(ref, ctx), ref).toEqual({ terminalId: `m1:${ref}`, address: ref, ...connected });
  }
});
