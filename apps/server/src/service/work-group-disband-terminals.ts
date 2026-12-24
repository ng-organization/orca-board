import { LOCAL_MACHINE_CODE, ORCA_BASE_ROLE_LABEL, ORCA_BASE_TERMINAL_NAME, type WorkGroupRosterDoc } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { MemberBusy } from "./work-group-member-activity.ts";
import { resolveTerminalRef, sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

/**
 * 这个组自己起的负责人终端；借来的返回 null，解散时不关。
 * 借来的负责人也可能带着本组的 `group` 标签，所以还要看是不是 orca 起的。
 */
export function findOwnLead(
  roster: Pick<WorkGroupRosterDoc, "groupId" | "leadTerminalId">, terminals: readonly HerdrTerminal[], machineCtx: MachineLookupContext,
): HerdrTerminal | null {
  const lead = terminals.find((item) => item.state === "live" && sameTerminalRef(item.address, roster.leadTerminalId, machineCtx));
  return lead?.labels["group"] === roster.groupId && lead.labels["orca.managed"] === "1" ? lead : null;
}

/**
 * 主控机上可以收的底座：别的组一个都不剩，下面也没有活终端。否则返回 null。
 * 别的组还在就算在用：它的负责人重新起的时候要挂在底座下。
 */
export function findUnusedBase(
  input: { readonly otherRosters: readonly Pick<WorkGroupRosterDoc, "leadTerminalId">[]; readonly terminals: readonly HerdrTerminal[]; readonly machineCtx: MachineLookupContext },
): HerdrTerminal | null {
  const { otherRosters, terminals, machineCtx } = input;
  if (otherRosters.length > 0) return null;
  const base = terminals.find((item) => item.state === "live" && item.name === ORCA_BASE_TERMINAL_NAME && item.labels["orca.role"] === ORCA_BASE_ROLE_LABEL
    && resolveTerminalRef(item.address, machineCtx).terminalId.startsWith(`${LOCAL_MACHINE_CODE}:`));
  return base !== undefined && findChildHold(base, terminals, machineCtx) === null ? base : null;
}

/** 正在起、还没送到任务的人和他的上级（父终端一关子终端跟着结束）都不能关；返回「这个引用要不要留下」。 */
export function findSpared(starting: ReadonlySet<string>, terminals: readonly HerdrTerminal[], machineCtx: MachineLookupContext): (ref: string) => boolean {
  const spared: string[] = [];
  const has = (ref: string): boolean => spared.some((other) => sameTerminalRef(other, ref, machineCtx));
  for (const id of starting) {
    let next: string | null = id;
    while (next !== null && !has(next)) {
      const ref: string = next;
      spared.push(ref);
      next = terminals.find((item) => item.state === "live" && sameTerminalRef(item.address, ref, machineCtx))?.parent ?? null;
    }
  }
  return has;
}

interface HoldInput {
  readonly groupId: string; readonly terminal: Pick<HerdrTerminal, "address">;
  readonly rosters: readonly Pick<WorkGroupRosterDoc, "groupId" | "leadTerminalId">[]; readonly terminals: readonly HerdrTerminal[]; readonly machineCtx: MachineLookupContext;
}

/** 关了他会连累别人的两样：他是别组的负责人；他名下还有活着的子终端（父终端一关，子终端默认跟着结束）。 */
export function findTerminalHold({ groupId, terminal, rosters, terminals, machineCtx }: HoldInput): MemberBusy | null {
  const led = rosters.find((other) => other.groupId !== groupId && sameTerminalRef(other.leadTerminalId, terminal.address, machineCtx));
  if (led !== undefined) return { kind: "leads_other_group", text: `it is the lead of work group ${led.groupId}` };
  return findChildHold(terminal, terminals, machineCtx);
}

/** 他名下还有活着的子终端；只看终端名单，动手前最后一眼也用它。 */
export function findChildHold(terminal: Pick<HerdrTerminal, "address">, terminals: readonly HerdrTerminal[], machineCtx: MachineLookupContext): MemberBusy | null {
  const children = terminals.filter((item) => item.state === "live" && item.parent !== null && sameTerminalRef(item.parent, terminal.address, machineCtx));
  if (children.length === 0) return null;
  return { kind: "child_terminals", text: `it still has live child terminals: ${children.map((item) => item.address).join(", ")}` };
}
